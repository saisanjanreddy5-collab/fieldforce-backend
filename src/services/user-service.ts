import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import { assertLevelAssignable, getLevelSecurityTier } from "./level-service";
import { Role, ROLES } from "../utils/roles";
import { queueEmployeeHelpdeskSync } from "./frappe-helpdesk-service";
import { clearPermissionCache } from "./permission-service";
import { SUBTREE_CTE } from "../utils/subtree";
import { resolveTerritories, saveTerritories, TERRITORIES_JOIN, TerritoryDetail, TerritoryInput } from "./user-territory-service";

// EMP-001, EMP-002, ... - picks up from whatever the highest real numeric
// code already is, same MAX()+1 convention lead_number/claim_number already
// use elsewhere. Only ever consulted when nobody supplied their own code -
// a manually-entered one on create or edit still goes through its own
// uniqueness check.
export async function getNextEmployeeCode(): Promise<string> {
  const result = await pool.query<{ max_num: number | null }>(
    `SELECT MAX((regexp_match(employee_code, '^EMP-(\\d+)$'))[1]::int) AS max_num
     FROM users WHERE employee_code ~ '^EMP-\\d+$'`
  );
  const next = (result.rows[0]?.max_num ?? 0) + 1;
  return `EMP-${String(next).padStart(3, "0")}`;
}

// A mobile as its last 10 digits, so "+91 98xxx xxxxx", "98xxx-xxxxx" and
// "98xxxxxxxx" all compare equal. null when there aren't 10 digits.
export function mobileKey(mobile: string | null | undefined): string | null {
  const digits = (mobile ?? "").replace(/\D/g, "").slice(-10);
  return digits.length === 10 ? digits : null;
}

export interface AccountConflicts {
  email?: { userId: string; name: string };
  mobile?: { userId: string; name: string };
}

// Who already has this email (any upper/lower case) or this mobile (same
// last 10 digits) - other than `excludeUserId`, the person being edited.
// One source of truth for create, edit and the form's live check.
export async function findAccountConflicts(input: { email?: string; mobile?: string; excludeUserId?: string }): Promise<AccountConflicts> {
  const conflicts: AccountConflicts = {};
  const email = input.email?.trim();
  if (email) {
    const r = await pool.query<{ id: string; name: string }>(
      "SELECT id, name FROM users WHERE LOWER(email) = LOWER($1) AND ($2::uuid IS NULL OR id <> $2) LIMIT 1",
      [email, input.excludeUserId ?? null]
    );
    if (r.rows[0]) conflicts.email = { userId: r.rows[0].id, name: r.rows[0].name };
  }
  const key = mobileKey(input.mobile);
  if (key) {
    const r = await pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM users
       WHERE right(regexp_replace(coalesce(mobile, ''), '\\D', '', 'g'), 10) = $1 AND ($2::uuid IS NULL OR id <> $2)
       LIMIT 1`,
      [key, input.excludeUserId ?? null]
    );
    if (r.rows[0]) conflicts.mobile = { userId: r.rows[0].id, name: r.rows[0].name };
  }
  return conflicts;
}

export interface UpdateUserInput {
  name?: string;
  managerId?: string;
  smartfloAgentNumber?: string;
  mobile?: string;
  territory?: string;
  salesTeamIds?: string[];
  employeeCode?: string;
  status?: string;
  levelId?: string;
  isActive?: boolean;
  pincodes?: string[];
  territories?: TerritoryInput[];
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  designation: string | null;
  manager_id: string | null;
  dotted_line_manager_id: string | null;
  smartflo_agent_number: string | null;
  mobile: string | null;
  territory: string | null;
  sales_team_ids: string[] | null;
  zone_id: string | null;
  state_id: string | null;
  employee_code: string | null;
  date_of_joining: string | null;
  status: string;
  level_id: string | null;
  office_id: string | null;
  division_channel_id: string | null;
  customer_category_id: string | null;
  pincodes: string[] | null;
  pincode_count?: number;
  territories: TerritoryDetail[] | null;
  is_active: boolean;
  created_at: string;
}

function toPublicUser(row: UserRow) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    designation: row.designation,
    managerId: row.manager_id,
    dottedLineManagerId: row.dotted_line_manager_id,
    smartfloAgentNumber: row.smartflo_agent_number,
    mobile: row.mobile,
    territory: row.territory,
    // A Call Center Executive can now be staffed on more than one team at
    // once (see user_sales_teams/SALES_TEAMS_JOIN) - always an array, 0/1/2
    // entries, never the single legacy sales_team_id column.
    salesTeamIds: row.sales_team_ids ?? [],
    zoneId: row.zone_id,
    stateId: row.state_id,
    employeeCode: row.employee_code,
    dateOfJoining: row.date_of_joining,
    status: row.status,
    levelId: row.level_id,
    officeId: row.office_id,
    divisionChannelId: row.division_channel_id,
    customerCategoryId: row.customer_category_id,
    // Only pincodes typed in by hand (people with no saved locations); how
    // many they cover in total is pincodeCount.
    pincodes: row.pincodes ?? [],
    pincodeCount: row.pincode_count ?? 0,
    // Each location with the names behind its ids (state/city/area/pincode).
    territories: row.territories ?? [],
    isActive: row.is_active,
    createdAt: row.created_at,
  };
}

// users.* alone has no pincodes column (employee_pincodes is a separate
// many-to-many table) - this aggregates them into the same row shape
// toPublicUser expects, same LATERAL-join pattern level-service.ts's own
// currentHeadcount uses for a different one-to-many rollup.
// pincodes is only listed for someone with no saved locations (pincodes typed
// in by hand - the person page shows those). Someone with locations can cover
// thousands (a whole state); sending all of them for every person made the
// People list ~1 MB. pincode_count is always there.
const PINCODES_JOIN = `
  LEFT JOIN LATERAL (
    SELECT CASE WHEN EXISTS (SELECT 1 FROM user_territories t WHERE t.user_id = u.id) THEN NULL
                ELSE array_agg(pincode ORDER BY pincode) END AS pincodes,
           count(*)::int AS pincode_count
    FROM employee_pincodes WHERE user_id = u.id
  ) ep ON true
`;

// Same shape, same reason, as PINCODES_JOIN above - a Call Center Executive
// can now be on more than one team (user_sales_teams), so this aggregates
// into the array toPublicUser expects instead of users.sales_team_id's old
// single value.
const SALES_TEAMS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT array_agg(sales_team_id) AS sales_team_ids FROM user_sales_teams WHERE user_id = u.id
  ) st ON true
`;

export interface ListUsersFilters {
  page: number;
  limit: number;
}

// An Admin manages the whole org; a Manager only needs to see their own
// reporting subtree when picking a manager or reviewing their team.
export async function listUsers(requestingUserId: string, requestingRole: Role, filters: ListUsersFilters) {
  const limit = filters.limit;
  const offset = (filters.page - 1) * filters.limit;

  if (requestingRole === ROLES.ADMIN) {
    // Not filtered to is_active = true like the manager branch below - an
    // Administrator is the only one who can disable an account at all, so
    // this has to be the one view where a disabled account doesn't just
    // disappear with no way back to re-enable it.
    const countResult = await pool.query<{ count: string }>("SELECT COUNT(*) FROM users");
    const result = await pool.query<UserRow>(
      `SELECT u.*, ep.pincodes, ep.pincode_count, st.sales_team_ids, terr.territories FROM users u ${PINCODES_JOIN} ${SALES_TEAMS_JOIN} ${TERRITORIES_JOIN} ORDER BY u.name ASC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return { users: result.rows.map(toPublicUser), total: Number(countResult.rows[0].count) };
  }

  const countResult = await pool.query<{ count: string }>(
    `${SUBTREE_CTE}
     SELECT COUNT(*) FROM users u
     INNER JOIN subtree s ON u.id = s.id
     WHERE u.is_active = true`,
    [requestingUserId]
  );

  const result = await pool.query<UserRow>(
    `${SUBTREE_CTE}
     SELECT u.*, ep.pincodes, ep.pincode_count, st.sales_team_ids, terr.territories FROM users u
     INNER JOIN subtree s ON u.id = s.id
     ${PINCODES_JOIN}
     ${SALES_TEAMS_JOIN}
     ${TERRITORIES_JOIN}
     WHERE u.is_active = true
     ORDER BY u.name ASC
     LIMIT $2 OFFSET $3`,
    [requestingUserId, limit, offset]
  );
  return { users: result.rows.map(toPublicUser), total: Number(countResult.rows[0].count) };
}

// Only the "Add user" flow set these fields before now - there was no way to
// go back and set/change a territory or sales team on someone already
// created (including whoever ran the seed script for the very first admin).
// Only someone who is a real Admin in the database can create or promote an
// Admin account or reset an Admin's password - holding the permission is not
// enough, because "Grant full Administrator access" can hand every
// permission to another tier temporarily, and anything done with it (a
// self-promotion, a new Admin, a taken-over Admin login) would survive the
// "Reset role to default" that ends the elevation.
export async function assertActorIsRealAdmin(actorId: string | undefined, action: string): Promise<void> {
  const actor = actorId ? await pool.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [actorId]) : null;
  if (actor?.rows[0]?.role !== ROLES.ADMIN) {
    throw new ApiError(403, `Only an Admin can ${action}`);
  }
}

export async function updateUser(id: string, updates: UpdateUserInput, changedBy: string) {
  // Admins sit at the top of the org and report to no one. Someone moved
  // INTO the Admin level loses their manager with that same save.
  const newRole = updates.levelId ? await getLevelSecurityTier(updates.levelId) : undefined;
  const currentRole = (await pool.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [id])).rows[0]?.role;
  if ((newRole ?? currentRole) === ROLES.ADMIN) {
    if (updates.managerId) {
      throw new ApiError(422, "Admins sit at the top of the org and don't report to anyone");
    }
    if (newRole === ROLES.ADMIN && currentRole !== ROLES.ADMIN) updates = { ...updates, managerId: "" };
  }

  const managerIdProvided = updates.managerId !== undefined;
  let previousManagerId: string | null = null;
  if (managerIdProvided) {
    const existing = await pool.query<{ manager_id: string | null }>("SELECT manager_id FROM users WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      throw new ApiError(404, "User not found");
    }
    previousManagerId = existing.rows[0].manager_id;

    // A reporting line must stay a tree. Picking yourself, or anyone who
    // already reports up to you, would create a loop - every visibility
    // query walks this tree, so a loop means nobody in it ever sees the
    // right records again.
    const newManagerId = updates.managerId;
    if (newManagerId) {
      if (newManagerId === id) {
        throw new ApiError(400, "A person cannot report to themselves");
      }
      const loop = await pool.query(
        `${SUBTREE_CTE}
         SELECT 1 FROM subtree WHERE id = $2 LIMIT 1`,
        [id, newManagerId]
      );
      if ((loop.rowCount ?? 0) > 0) {
        throw new ApiError(400, "The selected manager already reports to this person (directly or through someone else) - pick a manager outside this person's own team");
      }
    }
  }

  if (updates.territory) {
    const territoryTaken = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE territory = $1 AND id <> $2",
      [updates.territory, id]
    );
    if (territoryTaken.rows.length > 0) {
      throw new ApiError(409, "This territory is already assigned to another salesperson");
    }
  }

  if (updates.mobile) {
    const conflicts = await findAccountConflicts({ mobile: updates.mobile, excludeUserId: id });
    if (conflicts.mobile) {
      throw new ApiError(409, `This mobile number is already used by ${conflicts.mobile.name}`, { field: "mobile" });
    }
  }

  if (updates.employeeCode) {
    const codeTaken = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE employee_code = $1 AND id <> $2",
      [updates.employeeCode, id]
    );
    if (codeTaken.rows.length > 0) {
      throw new ApiError(409, "This employee code is already in use");
    }
  }

  // Disabling login access - two guardrails against locking everyone out
  // by accident, same reasoning a cloud IAM console applies to its own
  // "disable this user" action. Both checks only run when access is
  // actually being turned off (updates.isActive === false), never on a
  // re-enable or on an unrelated field edit.
  if (updates.isActive === false) {
    if (id === changedBy) {
      throw new ApiError(400, "You cannot disable your own account");
    }
    const target = await pool.query<{ role: Role; is_active: boolean }>(
      "SELECT role, is_active FROM users WHERE id = $1",
      [id]
    );
    if (target.rows.length === 0) {
      throw new ApiError(404, "User not found");
    }
    if (target.rows[0].role === ROLES.ADMIN && target.rows[0].is_active) {
      const activeAdmins = await pool.query<{ count: string }>(
        "SELECT COUNT(*) FROM users WHERE role = $1 AND is_active = true",
        [ROLES.ADMIN]
      );
      if (Number(activeAdmins.rows[0].count) <= 1) {
        throw new ApiError(400, "Cannot disable the only active Admin account");
      }
    }
  }

  // Same rule as registration: changing someone's Level actually changes
  // their real security tier, not just the label shown for them. Clearing
  // the level (levelId === "") leaves role untouched - there's no tier to
  // derive from "no level".
  const role = newRole;

  // Nobody changes their own level (a self-promotion would survive the end
  // of a temporary "Grant full Administrator access"), and only a real Admin
  // can move anyone INTO the admin tier.
  if (updates.levelId) {
    const current = await pool.query<{ level_id: string | null }>("SELECT level_id FROM users WHERE id = $1", [id]);
    await assertLevelAssignable(updates.levelId, current.rows[0]?.level_id);
    const levelChanges = current.rows[0]?.level_id !== updates.levelId;
    if (levelChanges && id === changedBy) {
      throw new ApiError(403, "You can't change your own level - ask another Admin");
    }
    if (levelChanges && role === ROLES.ADMIN) {
      await assertActorIsRealAdmin(changedBy, "move someone into the Admin level");
    }
  }

  // Same lock-out guardrails as disabling login above, applied to a Level
  // change that would take an Admin out of the admin tier.
  if (role !== undefined && role !== ROLES.ADMIN) {
    const target = await pool.query<{ role: Role; is_active: boolean }>("SELECT role, is_active FROM users WHERE id = $1", [id]);
    if (target.rows[0]?.role === ROLES.ADMIN) {
      if (id === changedBy) {
        throw new ApiError(400, "You cannot move your own account out of the Admin level");
      }
      if (target.rows[0].is_active) {
        const activeAdmins = await pool.query<{ count: string }>(
          "SELECT COUNT(*) FROM users WHERE role = $1 AND is_active = true",
          [ROLES.ADMIN]
        );
        if (Number(activeAdmins.rows[0].count) <= 1) {
          throw new ApiError(400, "Cannot move the only active Admin out of the Admin level");
        }
      }
    }
  }

  // Locations sent -> the pincode list is rebuilt from them (every pincode
  // in the picked areas / whole cities / whole states), plus any pincodes
  // sent alongside. Not sent -> pincodes behave exactly as before.
  const resolved = updates.territories !== undefined ? await resolveTerritories(updates.territories) : undefined;
  const pincodes = resolved ? [...new Set([...resolved.pincodes, ...(updates.pincodes ?? [])])] : updates.pincodes;

  // Same defense-in-depth check as registerUser - a field employee can never
  // be left with zero pincodes, whether that's this update's new role or
  // their existing one (levelId not being touched this time).
  if (pincodes !== undefined && pincodes.length === 0) {
    const effectiveRole =
      role ?? (await pool.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [id])).rows[0]?.role;
    if (effectiveRole === ROLES.AGENT) {
      throw new ApiError(422, "Pick at least one location or pincode for a field employee");
    }
  }

  const normalize = (value: string | undefined) => (value === "" ? null : value);
  const fieldMap: Record<string, unknown> = {
    name: updates.name,
    manager_id: normalize(updates.managerId),
    smartflo_agent_number: normalize(updates.smartfloAgentNumber),
    mobile: normalize(updates.mobile),
    territory: normalize(updates.territory),
    employee_code: normalize(updates.employeeCode),
    status: updates.status,
    level_id: normalize(updates.levelId),
    is_active: updates.isActive,
    role,
  };

  const setClauses: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of Object.entries(fieldMap)) {
    if (value !== undefined) {
      params.push(value);
      setClauses.push(`${column} = $${params.length}`);
    }
  }

  // Every write below happens together or not at all - a failure halfway
  // must not leave someone with their pincodes or teams already wiped.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Turning off login or moving someone out of the Admin level: one at a
    // time, then re-checked inside this transaction, so two Admins can't
    // disable each other at the same moment and leave nobody in charge.
    const touchesAdminAccess = updates.isActive === false || (role !== undefined && role !== ROLES.ADMIN);
    if (touchesAdminAccess) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('last-active-admin'))");
    }
    // A full replace, not a diff - pincodes isn't a users column (it's the
    // separate employee_pincodes table), so it's handled here regardless of
    // whether any other field changed, and submitting [] deliberately clears
    // every pincode this person covers.
    if (pincodes !== undefined) {
      await client.query("DELETE FROM employee_pincodes WHERE user_id = $1", [id]);
      if (pincodes.length > 0) {
        await client.query(
          `INSERT INTO employee_pincodes (user_id, pincode)
           SELECT $1, * FROM unnest($2::varchar[])
           ON CONFLICT (user_id, pincode) DO NOTHING`,
          [id, pincodes]
        );
      }
    }
    if (resolved) {
      await saveTerritories(client, id, resolved.territories);
    }

    // Same full-replace pattern as pincodes above - a full replace, not a
    // diff, and submitting [] deliberately clears every team this person is
    // staffed on.
    if (updates.salesTeamIds !== undefined) {
      await client.query("DELETE FROM user_sales_teams WHERE user_id = $1", [id]);
      if (updates.salesTeamIds.length > 0) {
        await client.query(
          `INSERT INTO user_sales_teams (user_id, sales_team_id)
           SELECT $1, * FROM unnest($2::uuid[])
           ON CONFLICT (user_id, sales_team_id) DO NOTHING`,
          [id, updates.salesTeamIds]
        );
      }
    }

    if (setClauses.length === 0) {
      const existing = await client.query<UserRow>(
        `SELECT u.*, ep.pincodes, ep.pincode_count, st.sales_team_ids, terr.territories FROM users u ${PINCODES_JOIN} ${SALES_TEAMS_JOIN} ${TERRITORIES_JOIN} WHERE u.id = $1`,
        [id]
      );
      if (existing.rows.length === 0) {
        throw new ApiError(404, "User not found");
      }
      await client.query("COMMIT");
      return toPublicUser(existing.rows[0]);
    }

    setClauses.push("updated_at = now()");
    params.push(id);

    const result = await client.query<UserRow>(
      `UPDATE users SET ${setClauses.join(", ")} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (result.rows.length === 0) {
      throw new ApiError(404, "User not found");
    }

    if (managerIdProvided) {
      const newManagerId = result.rows[0].manager_id;
      if (newManagerId !== previousManagerId) {
        await client.query(
          `INSERT INTO manager_change_log (user_id, old_manager_id, new_manager_id, changed_by) VALUES ($1, $2, $3, $4)`,
          [id, previousManagerId, newManagerId, changedBy]
        );
      }
    }


    if (touchesAdminAccess) {
      const remaining = await client.query<{ count: string }>("SELECT COUNT(*) FROM users WHERE role = $1 AND is_active = true", [ROLES.ADMIN]);
      if (Number(remaining.rows[0].count) < 1) {
        throw new ApiError(400, "At least one active Admin account must remain");
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  clearPermissionCache();

  const final = await pool.query<UserRow>(
    `SELECT u.*, ep.pincodes, ep.pincode_count, st.sales_team_ids, terr.territories FROM users u ${PINCODES_JOIN} ${SALES_TEAMS_JOIN} ${TERRITORIES_JOIN} WHERE u.id = $1`,
    [id]
  );
  // Level/role, name or active-state changes move their Helpdesk access too
  // (background - a Helpdesk hiccup never fails saving the user).
  if (updates.levelId !== undefined || updates.isActive !== undefined || updates.name !== undefined) {
    queueEmployeeHelpdeskSync(id);
  }
  return toPublicUser(final.rows[0]);
}
