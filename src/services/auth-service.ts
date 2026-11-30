import bcrypt from "bcryptjs";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { pool } from "../config/db";
import { env } from "../config/env";
import { queueEmployeeHelpdeskSync } from "./frappe-helpdesk-service";
import { ApiError } from "../utils/api-error";
import { getEffectivePermissions } from "./permission-service";
import { assertLevelAssignable, getLevelSecurityTier } from "./level-service";
import { assertActorIsRealAdmin, findAccountConflicts, getNextEmployeeCode } from "./user-service";
import { listUserTerritories, resolveTerritories, saveTerritories, TerritoryInput } from "./user-territory-service";
import { recordAuditEvent } from "./audit-log-service";
import { Role, ROLES } from "../utils/roles";

interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: Role;
  designation: string | null;
  manager_id: string | null;
  dotted_line_manager_id: string | null;
  zone_id: string | null;
  state_id: string | null;
  district_id: string | null;
  area_id: string | null;
  smartflo_agent_number: string | null;
  mobile: string | null;
  territory: string | null;
  employee_code: string | null;
  date_of_joining: string | null;
  status: string;
  level_id: string | null;
  office_id: string | null;
  division_channel_id: string | null;
  customer_category_id: string | null;
  is_active: boolean;
  created_at: string;
  // Only present on the joined query getUserById runs (for /auth/me, which
  // login also delegates to - see loginUser's own comment on why) - every
  // other caller here (register/refresh) selects plain `users` rows, so
  // these come back undefined for them and toPublicUser reports null/[],
  // which is accurate: those call sites never looked it up.
  manager_name?: string | null;
  // A Call Center Executive can now be staffed on more than one team at
  // once (user_sales_teams) - always an array when present, never the old
  // single sales_team_id column's name.
  sales_team_names?: string[] | null;
}

export interface RegisterInput {
  name: string;
  email: string;
  password: string;
  // Optional - a Level's security_tier wins when levelId is given (see the
  // role derivation below); this is only used as a fallback for accounts
  // with no Level. The validator's refine() guarantees at least one of the
  // two is present by the time this runs.
  role?: Role;
  managerId?: string;
  salesTeamIds?: string[];
  districtId?: string;
  areaId?: string;
  smartfloAgentNumber?: string;
  mobile?: string;
  territory?: string;
  employeeCode?: string;
  status?: string;
  levelId?: string;
  pincodes?: string[];
  territories?: TerritoryInput[];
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
    salesTeamNames: row.sales_team_names ?? [],
    zoneId: row.zone_id,
    stateId: row.state_id,
    districtId: row.district_id,
    areaId: row.area_id,
    smartfloAgentNumber: row.smartflo_agent_number,
    mobile: row.mobile,
    territory: row.territory,
    employeeCode: row.employee_code,
    dateOfJoining: row.date_of_joining,
    status: row.status,
    levelId: row.level_id,
    officeId: row.office_id,
    divisionChannelId: row.division_channel_id,
    customerCategoryId: row.customer_category_id,
    isActive: row.is_active,
    managerName: row.manager_name ?? null,
  };
}

// Session-facing responses (login, /auth/me) additionally carry the user's
// effective permissions (role + their own overrides) - the frontend uses
// them to show or hide actions; the backend enforces the same set.
async function toPublicUserWithPermissions(row: UserRow) {
  const { permissions } = await getEffectivePermissions(row.id);
  return { ...toPublicUser(row), permissions };
}

function signAccessToken(user: UserRow): string {
  return jwt.sign({ id: user.id, role: user.role, managerId: user.manager_id }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN,
  } as jwt.SignOptions);
}

// The token's `jti` doubles as its row id in refresh_tokens - the one
// piece of server-side state a stateless JWT needs to become revocable.
// Generated here (not left to Postgres's default) so it's known before the
// token is signed, and the real DB row and the JWT's embedded claim always
// agree without a second round-trip to patch one from the other.
async function signRefreshToken(user: UserRow): Promise<string> {
  const tokenId = crypto.randomUUID();
  const token = jwt.sign({ id: user.id, jti: tokenId }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
  } as jwt.SignOptions);
  const { exp } = jwt.decode(token) as { exp: number };
  await pool.query("INSERT INTO refresh_tokens (id, user_id, expires_at) VALUES ($1, $2, $3)", [
    tokenId,
    user.id,
    new Date(exp * 1000).toISOString(),
  ]);
  return token;
}

export async function registerUser(input: RegisterInput, actorId?: string) {
  // Emails are one account each whatever their upper/lower case, and a
  // mobile belongs to one person (the Call button rings it).
  const conflicts = await findAccountConflicts({ email: input.email, mobile: input.mobile });
  if (conflicts.email) {
    throw new ApiError(409, `This email is already used by ${conflicts.email.name}'s account`, { field: "email" });
  }
  if (conflicts.mobile) {
    throw new ApiError(409, `This mobile number is already used by ${conflicts.mobile.name}`, { field: "mobile" });
  }

  if (input.territory) {
    const territoryTaken = await pool.query<{ id: string }>("SELECT id FROM users WHERE territory = $1", [
      input.territory,
    ]);
    if (territoryTaken.rows.length > 0) {
      throw new ApiError(409, "This territory is already assigned to another salesperson");
    }
  }

  if (input.employeeCode) {
    const codeTaken = await pool.query<{ id: string }>("SELECT id FROM users WHERE employee_code = $1", [
      input.employeeCode,
    ]);
    if (codeTaken.rows.length > 0) {
      throw new ApiError(409, "This employee code is already in use");
    }
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const employeeCode = input.employeeCode || (await getNextEmployeeCode());

  // Picking a Level is what actually determines real backend access, not
  // just a display label - a level's security_tier wins over any role the
  // caller passed directly, so the wizard's Level picker can't drift out of
  // sync with what the account can actually do. Callers with no level
  // (seedAdmin.ts, and anyone marked Administrator/Finance with no ladder
  // position) still pass role directly.
  if (input.levelId) await assertLevelAssignable(input.levelId);
  const role = input.levelId ? await getLevelSecurityTier(input.levelId) : input.role;
  if (role === ROLES.ADMIN && actorId) {
    await assertActorIsRealAdmin(actorId, "create an Admin account");
  }

  // A field employee with no pincode can never be matched to a lead by the
  // Call Center -> Field Sales engine (lead-call-center-service.ts) - this
  // mirrors the frontend's own required-field rule as a defense-in-depth
  // check, since this service is reachable directly via the API too.
  // Locations picked -> their pincodes are added to any typed ones.
  const resolved = input.territories ? await resolveTerritories(input.territories) : undefined;
  const pincodes = [...new Set([...(resolved?.pincodes ?? []), ...(input.pincodes ?? [])])];
  if (role === ROLES.AGENT && pincodes.length === 0) {
    throw new ApiError(422, "Pick at least one location or pincode for a field employee");
  }

  // The user and their pincodes/teams are saved together or not at all.
  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    result = await client.query<UserRow>(
      `INSERT INTO users (
         name, email, password_hash, role, manager_id, district_id, area_id,
         smartflo_agent_number, mobile, territory, employee_code, status, level_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($12, 'active'), $13)
       RETURNING *`,
      [
        input.name,
        input.email,
        passwordHash,
        role,
        // Admins sit at the top of the org - they never report to anyone.
        role === ROLES.ADMIN ? null : input.managerId || null,
        input.districtId || null,
        input.areaId || null,
        input.smartfloAgentNumber || null,
        input.mobile || null,
        input.territory || null,
        employeeCode,
        input.status || null,
        input.levelId || null,
      ]
    );

    if (pincodes.length > 0) {
      await client.query(
        `INSERT INTO employee_pincodes (user_id, pincode)
         SELECT $1, * FROM unnest($2::varchar[])
         ON CONFLICT (user_id, pincode) DO NOTHING`,
        [result.rows[0].id, pincodes]
      );
    }
    if (resolved) {
      await saveTerritories(client, result.rows[0].id, resolved.territories);
    }

    if (input.salesTeamIds && input.salesTeamIds.length > 0) {
      await client.query(
        `INSERT INTO user_sales_teams (user_id, sales_team_id)
         SELECT $1, * FROM unnest($2::uuid[])
         ON CONFLICT (user_id, sales_team_id) DO NOTHING`,
        [result.rows[0].id, input.salesTeamIds]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  // Admin / Field Sales get their Helpdesk agent account straight away.
  queueEmployeeHelpdeskSync(result.rows[0].id);
  const [saved] = await listUserTerritories(result.rows[0].id);
  return { ...toPublicUser(result.rows[0]), pincodes, territories: saved?.territories ?? [] };
}

export async function loginUser(email: string, password: string) {
  // Whatever case they type it in (new accounts are stored in lowercase;
  // older ones may not be).
  const result = await pool.query<UserRow>("SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [email.trim()]);
  const user = result.rows[0];

  if (!user || !user.is_active) {
    throw new ApiError(401, "Invalid email or password");
  }

  const passwordMatches = await bcrypt.compare(password, user.password_hash);
  if (!passwordMatches) {
    throw new ApiError(401, "Invalid email or password");
  }

  return {
    // getUserById (not toPublicUserWithPermissions(user) directly) because
    // this plain `SELECT *` row has no manager_name/sales_team_name - those
    // only exist on the LEFT JOIN'd query getUserById already does for
    // GET /auth/me - the login response must carry the same fields, or the
    // Call Center page picks the wrong tier queue until the next refresh.
    user: await getUserById(user.id),
    accessToken: signAccessToken(user),
    refreshToken: await signRefreshToken(user),
  };
}

export async function refreshAccessToken(refreshToken: string) {
  let payload: { id: string; jti?: string; purpose?: string };
  try {
    payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as { id: string; jti?: string; purpose?: string };
  } catch {
    throw new ApiError(401, "Invalid or expired refresh token");
  }
  // The SSO session cookie (sso-service.ts) is signed with this same secret
  // but is not a refresh token - it can't be revoked by logout, so it must
  // never be accepted here as one.
  if (payload.purpose !== undefined) {
    throw new ApiError(401, "Invalid or expired refresh token");
  }
  // Every refresh token carries a jti (its row in refresh_tokens), so logout
  // can revoke it. Tokens without one are an old format that logout can't
  // revoke (and, with equal secrets, could be an access token in disguise) -
  // they have long since expired, so they are refused outright.
  if (!payload.jti) {
    throw new ApiError(401, "Invalid or expired refresh token");
  }
  const tokenRow = await pool.query<{ revoked_at: string | null }>(
    "SELECT revoked_at FROM refresh_tokens WHERE id = $1",
    [payload.jti]
  );
  if (tokenRow.rows.length === 0 || tokenRow.rows[0].revoked_at !== null) {
    throw new ApiError(401, "Invalid or expired refresh token");
  }

  const result = await pool.query<UserRow>("SELECT * FROM users WHERE id = $1", [payload.id]);
  const user = result.rows[0];

  if (!user || !user.is_active) {
    throw new ApiError(401, "Invalid or expired refresh token");
  }

  return { accessToken: signAccessToken(user) };
}

// Forgiving by design - an already-expired/invalid/pre-migration token has
// nothing to revoke, and the client's goal (end up logged out) is already
// achieved by discarding its local tokens regardless of what this does.
export async function logoutUser(refreshToken: string): Promise<void> {
  let payload: { jti?: string };
  try {
    payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as { jti?: string };
  } catch {
    return;
  }
  if (payload.jti) {
    await pool.query("UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [payload.jti]);
  }
}

// Self-service: proves identity via the CURRENT password (being logged in
// alone isn't enough - this is the same bar every "change my password" flow
// in any real app uses), then revokes every refresh token this user
// currently holds - the same revocation logoutUser already does for one
// token, just for all of them. That includes the very session making this
// request: the simpler, more conservative of the two real-world patterns
// (some tools keep the calling session alive and only kill the others) -
// one clear rule, nothing to special-case. The frontend is expected to
// treat a successful call here as an immediate logout.
export async function changeOwnPassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
  const result = await pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [userId]);
  const user = result.rows[0];
  if (!user) {
    throw new ApiError(404, "User not found");
  }

  const matches = await bcrypt.compare(currentPassword, user.password_hash);
  if (!matches) {
    throw new ApiError(401, "Current password is incorrect");
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [passwordHash, userId]);
  await pool.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
}

// Admin-initiated - no currentPassword proof from the target user (the
// admin's own session/permission is the proof here instead). Unlike
// changeOwnPassword there's no "calling session" to weigh keeping alive -
// the admin and the target are two different people - so every one of the
// target's sessions is unconditionally revoked. Audited (who reset whose
// password, when) since this is a sensitive, other-person-affecting action;
// the password itself is never logged anywhere.
export async function adminResetPassword(
  targetUserId: string,
  newPassword: string,
  actorId: string,
  ipAddress?: string | null
): Promise<void> {
  const target = await pool.query<{ name: string; role: string }>("SELECT name, role FROM users WHERE id = $1", [targetUserId]);
  if (target.rows.length === 0) {
    throw new ApiError(404, "User not found");
  }
  if (target.rows[0].role === ROLES.ADMIN) {
    await assertActorIsRealAdmin(actorId, "reset an Admin's password");
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [passwordHash, targetUserId]);
  await pool.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [targetUserId]);

  await recordAuditEvent({
    entityType: "user",
    entityId: targetUserId,
    entityLabel: target.rows[0].name,
    action: "password_reset",
    summary: `Password reset by admin - ${target.rows[0].name}`,
    oldValue: null,
    newValue: null,
    actorId,
    ipAddress,
  });
}

export async function getUserById(id: string) {
  const result = await pool.query<UserRow>(
    `SELECT u.*, m.name AS manager_name, st.sales_team_names
     FROM users u
     LEFT JOIN users m ON m.id = u.manager_id
     LEFT JOIN LATERAL (
       SELECT array_agg(t.name ORDER BY t.name) AS sales_team_names
       FROM user_sales_teams ust
       JOIN sales_teams t ON t.id = ust.sales_team_id
       WHERE ust.user_id = u.id
     ) st ON true
     WHERE u.id = $1`,
    [id]
  );
  const user = result.rows[0];
  if (!user) {
    throw new ApiError(404, "User not found");
  }
  return toPublicUserWithPermissions(user);
}
