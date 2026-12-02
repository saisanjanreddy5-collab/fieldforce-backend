import fs from "fs";
import path from "path";
import crypto from "crypto";
import multer from "multer";
import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import { recordAuditEvent } from "./audit-log-service";
import { ROLES } from "../utils/roles";
import { SUBTREE_CTE } from "../utils/subtree";
import { notifyExpenseDecided, notifyExpensePaid, notifyExpenseSubmitted } from "./approval-notification-service";

const EXPENSE_TYPE_KEYS = [
  "travel",
  "fuel",
  "lodging",
  "meals",
  "client_entertainment",
  "telecom",
  "marketing_collateral",
] as const;
export type ExpenseTypeKey = (typeof EXPENSE_TYPE_KEYS)[number];

// travel/client_entertainment/telecom/marketing_collateral are a flat cap
// per claim - fuel/lodging/meals scale with the "distance / nights / count"
// quantity field instead (₹/km, ₹/night, ₹/day).
const PER_UNIT_KINDS: readonly string[] = ["fuel", "lodging", "meals"];

interface ExpenseTypeRow {
  id: string;
  key: ExpenseTypeKey;
  label: string;
  color: string;
  limit_amount: string;
  limit_unit: string;
  metro_limit_amount: string | null;
  receipt_required: boolean;
  requires_linked_opportunity: boolean;
  policy_note: string;
  sort_order: number;
}

interface ExpenseClaimRow {
  id: string;
  claim_number: number;
  user_id: string;
  expense_type_key: ExpenseTypeKey;
  title: string;
  expense_date: string;
  amount: string;
  quantity: string | null;
  linked_lead_id: string | null;
  linked_opportunity_id: string | null;
  receipt_file_path: string | null;
  receipt_original_filename: string | null;
  is_policy_breach: boolean;
  policy_limit_at_submission: string | null;
  status: "pending" | "approved" | "rejected" | "paid";
  approver_id: string | null;
  approver_decision: "approved" | "rejected" | null;
  approver_decided_at: string | null;
  second_approver_id: string | null;
  second_approver_decision: "approved" | "rejected" | null;
  second_approver_decided_at: string | null;
  decision_note: string | null;
  paid_by: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  user_name?: string;
  approver_name?: string | null;
  second_approver_name?: string | null;
  lead_full_name?: string | null;
  lead_number?: number | null;
  opportunity_name?: string | null;
}

export interface CreateExpenseClaimInput {
  expenseTypeKey: ExpenseTypeKey;
  title: string;
  expenseDate: string;
  amount: number;
  quantity?: number;
  linkedLeadId?: string;
  linkedOpportunityId?: string;
}

function toPublicExpenseType(row: ExpenseTypeRow) {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    color: row.color,
    limitAmount: Number(row.limit_amount),
    limitUnit: row.limit_unit,
    metroLimitAmount: row.metro_limit_amount === null ? null : Number(row.metro_limit_amount),
    receiptRequired: row.receipt_required,
    requiresLinkedOpportunity: row.requires_linked_opportunity,
    policyNote: row.policy_note,
  };
}

function toPublicExpenseClaim(row: ExpenseClaimRow) {
  return {
    id: row.id,
    claimNumber: row.claim_number,
    userId: row.user_id,
    userName: row.user_name ?? null,
    expenseTypeKey: row.expense_type_key,
    title: row.title,
    expenseDate: row.expense_date,
    amount: Number(row.amount),
    quantity: row.quantity === null ? null : Number(row.quantity),
    linkedLeadId: row.linked_lead_id,
    linkedLeadLabel: row.lead_number ? `LEAD-${row.lead_number} ${row.lead_full_name ?? ""}`.trim() : null,
    linkedOpportunityId: row.linked_opportunity_id,
    linkedOpportunityLabel: row.opportunity_name ?? null,
    hasReceipt: row.receipt_file_path !== null,
    // Needed so the frontend's download trigger can save the file under its
    // real name+extension instead of inventing one - an extension-less
    // synthetic name made the OS/Notepad render the binary as garbage text.
    receiptOriginalFilename: row.receipt_original_filename,
    isPolicyBreach: row.is_policy_breach,
    policyLimitAtSubmission: row.policy_limit_at_submission === null ? null : Number(row.policy_limit_at_submission),
    status: row.status,
    approverId: row.approver_id,
    approverName: row.approver_name ?? null,
    approverDecision: row.approver_decision,
    approverDecidedAt: row.approver_decided_at,
    secondApproverId: row.second_approver_id,
    secondApproverName: row.second_approver_name ?? null,
    secondApproverDecision: row.second_approver_decision,
    secondApproverDecidedAt: row.second_approver_decided_at,
    decisionNote: row.decision_note,
    paidBy: row.paid_by,
    paidAt: row.paid_at,
    createdAt: row.created_at,
  };
}

export interface ListExpenseTypesFilters {
  page: number;
  limit: number;
}

export async function listExpenseTypes(filters: ListExpenseTypesFilters) {
  const countResult = await pool.query<{ count: string }>("SELECT COUNT(*) FROM expense_types");

  const limit = filters.limit;
  const offset = (filters.page - 1) * filters.limit;

  const result = await pool.query<ExpenseTypeRow>(
    "SELECT * FROM expense_types ORDER BY sort_order ASC LIMIT $1 OFFSET $2",
    [limit, offset]
  );
  return { expenseTypes: result.rows.map(toPublicExpenseType), total: Number(countResult.rows[0].count) };
}

async function getExpenseTypeByKey(key: ExpenseTypeKey): Promise<ExpenseTypeRow> {
  const result = await pool.query<ExpenseTypeRow>("SELECT * FROM expense_types WHERE key = $1", [key]);
  if (result.rows.length === 0) {
    throw new ApiError(500, `Expense type '${key}' is not configured`);
  }
  return result.rows[0];
}


// An approver nobody can rely on: missing, deactivated, or whose role doesn't
// hold the approve permission (any user can be picked as someone's
// manager). Requests waiting on such a person go to every Admin instead of
// sitting pending forever.
function approverCannotActSql(column: string): string {
  return `(${column} IS NULL OR EXISTS (SELECT 1 FROM users au WHERE au.id = ${column} AND (au.is_active = false OR NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role = au.role AND rp.permission = 'expense_claims.approve'))))`;
}

async function approverCannotAct(approverId: string | null): Promise<boolean> {
  const result = await pool.query<{ gone: boolean }>(`SELECT ${approverCannotActSql("$1::uuid")} AS gone`, [approverId]);
  return result.rows[0].gone;
}

// Whether another active Admin exists who can decide (or pay) this
// person's own request.
async function anotherActiveAdminExists(userId: string): Promise<boolean> {
  const result = await pool.query("SELECT 1 FROM users WHERE role = $1 AND is_active = true AND id <> $2 LIMIT 1", [ROLES.ADMIN, userId]);
  return (result.rowCount ?? 0) > 0;
}

async function getDirectManagerId(userId: string): Promise<string | null> {
  const result = await pool.query<{ manager_id: string | null }>("SELECT manager_id FROM users WHERE id = $1", [userId]);
  return result.rows[0]?.manager_id ?? null;
}

async function isAdminUser(userId: string): Promise<boolean> {
  const result = await pool.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [userId]);
  return result.rows[0]?.role === ROLES.ADMIN;
}

// Walks the manager chain upward from startUserId looking for the first
// ancestor whose level is at least as senior as targetSortOrder (lower
// sort_order = more senior, same convention the org ladder/L1..L6 numbering
// uses everywhere else). Returns the most senior ancestor found even if
// none is senior enough, so escalation degrades to "whoever is highest up"
// rather than silently finding nobody in a shallow org.
async function findAncestorAtOrAboveLevel(startUserId: string, targetSortOrder: number): Promise<string | null> {
  let currentId = startUserId;
  let lastAncestor: string | null = null;
  for (let hops = 0; hops < 20; hops++) {
    const result = await pool.query<{ manager_id: string | null }>("SELECT manager_id FROM users WHERE id = $1", [currentId]);
    const managerId = result.rows[0]?.manager_id ?? null;
    if (!managerId) break;
    lastAncestor = managerId;
    const levelResult = await pool.query<{ sort_order: number | null }>(
      "SELECT l.sort_order FROM users u JOIN levels l ON l.id = u.level_id WHERE u.id = $1",
      [managerId]
    );
    const sortOrder = levelResult.rows[0]?.sort_order;
    if (sortOrder !== undefined && sortOrder !== null && sortOrder <= targetSortOrder) {
      return managerId;
    }
    currentId = managerId;
  }
  return lastAncestor;
}

// Reads the real, admin-configured escalation ladder (Sales Force
// Management's Approval bands screen, request_type='expense_claim') instead
// of a hardcoded rule - if nothing is configured there (the default, empty
// state), every claim just goes to the direct manager, exactly matching
// the reference's own examples. Only escalates beyond the direct manager
// when a matching band actually asks for someone more senior.
async function resolveSecondApprover(requesterId: string, directManagerId: string, amount: number): Promise<string | null> {
  const bandResult = await pool.query<{ approver_level_id: string | null; countersigned_by_level_id: string | null }>(
    `SELECT approver_level_id, countersigned_by_level_id FROM approval_bands
     WHERE request_type = 'expense_claim' AND is_deleted = false AND range_from <= $1 AND (range_to IS NULL OR range_to >= $1)
     ORDER BY sort_order ASC LIMIT 1`,
    [amount]
  );
  const band = bandResult.rows[0];
  if (!band) return null;

  const targetLevelId = band.countersigned_by_level_id ?? band.approver_level_id;
  if (!targetLevelId) return null;

  const targetLevelResult = await pool.query<{ sort_order: number }>("SELECT sort_order FROM levels WHERE id = $1", [targetLevelId]);
  const targetSortOrder = targetLevelResult.rows[0]?.sort_order;
  if (targetSortOrder === undefined) return null;

  const directManagerLevelResult = await pool.query<{ sort_order: number | null }>(
    "SELECT l.sort_order FROM users u JOIN levels l ON l.id = u.level_id WHERE u.id = $1",
    [directManagerId]
  );
  const directManagerSortOrder = directManagerLevelResult.rows[0]?.sort_order;
  // The band doesn't actually ask for anyone more senior than the direct
  // manager already is - no second approver needed.
  if (directManagerSortOrder !== null && directManagerSortOrder !== undefined && directManagerSortOrder <= targetSortOrder) {
    return null;
  }

  const resolved = await findAncestorAtOrAboveLevel(requesterId, targetSortOrder);
  return resolved !== directManagerId ? resolved : null;
}

// Lodging is the one type with a second, more generous cap
// (metro_limit_amount) - there's no city-tier field anywhere on a claim to
// key off automatically, so rather than always enforcing the stricter base
// rate (which would misflag legitimate metro-city stays as a breach), the
// more generous figure is used whenever one is configured.
function effectiveLimit(type: ExpenseTypeRow, quantity: number | undefined): number {
  const base = type.metro_limit_amount !== null ? Number(type.metro_limit_amount) : Number(type.limit_amount);
  if (!PER_UNIT_KINDS.includes(type.key)) return base;
  if (quantity === undefined || quantity <= 0) return base;
  return base * quantity;
}

const CLAIM_SELECT = `
  SELECT ec.*, u.name AS user_name, av.name AS approver_name, sav.name AS second_approver_name,
    l.full_name AS lead_full_name, l.lead_number AS lead_number, o.name AS opportunity_name
  FROM expense_claims ec
  JOIN users u ON u.id = ec.user_id
  LEFT JOIN users av ON av.id = ec.approver_id
  LEFT JOIN users sav ON sav.id = ec.second_approver_id
  LEFT JOIN leads l ON l.id = ec.linked_lead_id
  LEFT JOIN opportunities o ON o.id = ec.linked_opportunity_id
`;

export async function listMyClaims(userId: string) {
  const result = await pool.query<ExpenseClaimRow>(`${CLAIM_SELECT} WHERE ec.user_id = $1 ORDER BY ec.created_at DESC`, [userId]);
  return result.rows.map(toPublicExpenseClaim);
}

// Direct reports only, same "reporting manager" framing Leave uses - not
// the whole subtree. viewAll (expense_claims.view_all - Admins): every other
// person's claim in the company, to see - deciding still belongs to each
// claim's own approver.
export async function listTeamClaims(managerId: string, viewAll = false) {
  const result = await pool.query<ExpenseClaimRow>(
    `${CLAIM_SELECT} WHERE ${viewAll ? "ec.user_id <> $1" : "u.manager_id = $1"} ORDER BY ec.created_at DESC`,
    [managerId]
  );
  return result.rows.map(toPublicExpenseClaim);
}

export interface SearchExpenseClaimsFilters {
  userId?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
}

// The full reporting chain beneath the requester (not just direct reports
// like listTeamClaims above), for any date range, optionally one person.
// viewAll (expense_claims.view_all - Admins): every claim in the company,
// not just the requester's reporting chain.
export async function searchExpenseClaims(requestingUserId: string, filters: SearchExpenseClaimsFilters, viewAll = false) {
  const conditions: string[] = [viewAll ? "true" : "u.id IN (SELECT id FROM subtree)"];
  const params: unknown[] = [requestingUserId];

  if (filters.userId) {
    params.push(filters.userId);
    conditions.push(`ec.user_id = $${params.length}`);
  }
  if (filters.from) {
    params.push(filters.from);
    conditions.push(`ec.expense_date >= $${params.length}`);
  }
  if (filters.to) {
    params.push(filters.to);
    conditions.push(`ec.expense_date <= $${params.length}`);
  }

  const whereClause = conditions.join(" AND ");

  const countResult = await pool.query<{ count: string }>(
    `${SUBTREE_CTE} SELECT COUNT(*) FROM expense_claims ec JOIN users u ON u.id = ec.user_id WHERE ${whereClause}`,
    params
  );

  const listParams = [...params, filters.limit, (filters.page - 1) * filters.limit];
  const result = await pool.query<ExpenseClaimRow>(
    `${SUBTREE_CTE}
     ${CLAIM_SELECT}
     WHERE ${whereClause}
     ORDER BY ec.expense_date DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  );

  return { claims: result.rows.map(toPublicExpenseClaim), total: Number(countResult.rows[0].count) };
}

export async function listPendingApprovals(userId: string) {
  // A claim filed by someone with no reporting manager has no named
  // approver - it sits in every Admin's queue, and whichever Admin acts
  // first becomes its approver (see decideExpenseClaim).
  const result = await pool.query<ExpenseClaimRow>(
    `${CLAIM_SELECT}
     WHERE ec.status = 'pending' AND (
       (ec.approver_id = $1 AND ec.approver_decision IS NULL)
       OR (ec.second_approver_id = $1 AND ec.approver_decision = 'approved' AND ec.second_approver_decision IS NULL)
       OR ($2::boolean AND ec.user_id <> $1 AND (
             (ec.approver_decision IS NULL AND ${approverCannotActSql("ec.approver_id")})
             OR (ec.approver_decision = 'approved' AND ec.second_approver_id IS NOT NULL AND ec.second_approver_decision IS NULL
                 AND ${approverCannotActSql("ec.second_approver_id")})
           ))
     )
     ORDER BY ec.created_at ASC`,
    [userId, await isAdminUser(userId)]
  );
  return result.rows.map(toPublicExpenseClaim);
}

// For the Approvals inbox's "approved this week" stat - see leave-service's
// For the Approvals History tab - full decision history, not just the last
// 7 days (see listDecidedThisWeek below, used only for the inbox's
// aggregate stat). Same reasoning/cap as leave-service's own
// listDecidedByUser - a generous safety ceiling, not a business cap, since
// every past decision must stay visible here.
export async function listDecidedByUser(userId: string) {
  const result = await pool.query<ExpenseClaimRow>(
    `${CLAIM_SELECT}
     WHERE (
       (ec.approver_id = $1 AND ec.approver_decision IS NOT NULL)
       OR (ec.second_approver_id = $1 AND ec.second_approver_decision IS NOT NULL)
     )
     ORDER BY COALESCE(ec.second_approver_decided_at, ec.approver_decided_at) DESC
     LIMIT 10000`,
    [userId]
  );
  return result.rows.map(toPublicExpenseClaim);
}

// listDecidedThisWeek, same shape.
export async function listDecidedThisWeek(userId: string) {
  const result = await pool.query<{ created_at: string; decided_at: string }>(
    `SELECT created_at, approver_decided_at AS decided_at FROM expense_claims
       WHERE approver_id = $1 AND approver_decided_at IS NOT NULL AND approver_decided_at > now() - interval '7 days'
     UNION ALL
     SELECT created_at, second_approver_decided_at AS decided_at FROM expense_claims
       WHERE second_approver_id = $1 AND second_approver_decided_at IS NOT NULL AND second_approver_decided_at > now() - interval '7 days'`,
    [userId]
  );
  return result.rows;
}

async function getClaimById(id: string): Promise<ExpenseClaimRow> {
  const result = await pool.query<ExpenseClaimRow>(`${CLAIM_SELECT} WHERE ec.id = $1`, [id]);
  if (result.rows.length === 0) {
    throw new ApiError(404, "Expense claim not found");
  }
  return result.rows[0];
}

export async function createExpenseClaim(userId: string, input: CreateExpenseClaimInput, receiptFile?: Express.Multer.File) {
  const type = await getExpenseTypeByKey(input.expenseTypeKey);

  if (type.receipt_required && !receiptFile) {
    throw new ApiError(422, `${type.label} requires a receipt`);
  }
  if (type.requires_linked_opportunity && !input.linkedOpportunityId) {
    throw new ApiError(422, `${type.label} needs a linked opportunity`);
  }

  const limit = effectiveLimit(type, input.quantity);
  const isPolicyBreach = input.amount > limit;

  // No reporting manager: an Admin at the top of the org is self-approved
  // (there's nobody above them); anyone else is left with no named
  // approver, so it lands in every Admin's queue instead of going through
  // unchecked.
  const managerId = await getDirectManagerId(userId);
  // Self-approval only for an Admin with nobody else able to decide - when
  // other Admins exist, an Admin's own request goes to them like anyone's.
  const autoApprove = managerId === null && (await isAdminUser(userId)) && !(await anotherActiveAdminExists(userId));
  const secondApproverId = managerId ? await resolveSecondApprover(userId, managerId, input.amount) : null;

  const result = await pool.query<{ id: string }>(
    `INSERT INTO expense_claims (
       user_id, expense_type_key, title, expense_date, amount, quantity, linked_lead_id, linked_opportunity_id,
       receipt_file_path, receipt_original_filename, is_policy_breach, policy_limit_at_submission,
       approver_id, second_approver_id, status, approver_decision, approver_decided_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING id`,
    [
      userId,
      input.expenseTypeKey,
      input.title,
      input.expenseDate,
      input.amount,
      input.quantity ?? null,
      input.linkedLeadId ?? null,
      input.linkedOpportunityId ?? null,
      receiptFile?.path ?? null,
      receiptFile?.originalname ?? null,
      isPolicyBreach,
      limit,
      managerId,
      secondApproverId,
      autoApprove ? "approved" : "pending",
      autoApprove ? "approved" : null,
      autoApprove ? new Date() : null,
    ]
  );
  const claim = toPublicExpenseClaim(await getClaimById(result.rows[0].id));
  await notifyExpenseSubmitted(claim);
  return claim;
}

export async function decideExpenseClaim(
  claimId: string,
  deciderId: string,
  decision: "approved" | "rejected",
  note?: string,
  ipAddress?: string | null
) {
  const claim = await getClaimById(claimId);
  if (claim.status !== "pending") {
    throw new ApiError(409, "This claim has already been decided");
  }

  // Admins pick up anything with no one able to act on it: no named
  // approver (no reporting manager), or a named approver who has since been
  // deactivated (e.g. left the company) - otherwise it's stuck forever.
  const adminStandIn = claim.user_id !== deciderId && (await isAdminUser(deciderId));
  const isFirstApprover =
    claim.approver_decision === null && (claim.approver_id === deciderId || (adminStandIn && (await approverCannotAct(claim.approver_id))));
  const isSecondApprover =
    !isFirstApprover &&
    claim.approver_decision === "approved" &&
    claim.second_approver_decision === null &&
    claim.second_approver_id !== null &&
    (claim.second_approver_id === deciderId || (adminStandIn && (await approverCannotAct(claim.second_approver_id))));

  if (!isFirstApprover && !isSecondApprover) {
    throw new ApiError(403, "You're not the approver for this claim");
  }

  // The guard on each UPDATE's WHERE clause (not just the pre-read above)
  // is what actually prevents a double-submit or two concurrent decisions
  // from both applying - the pre-read alone leaves a window where two
  // requests can both see the claim as still decidable.
  let decided;
  if (isFirstApprover) {
    const finalStatus = decision === "rejected" ? "rejected" : claim.second_approver_id ? "pending" : "approved";
    decided = await pool.query(
      `UPDATE expense_claims SET approver_id = $5, approver_decision = $1, approver_decided_at = now(), status = $2, decision_note = COALESCE($3, decision_note), updated_at = now()
       WHERE id = $4 AND approver_decision IS NULL AND status = 'pending'`,
      [decision, finalStatus, note ?? null, claimId, deciderId]
    );
  } else {
    decided = await pool.query(
      `UPDATE expense_claims SET second_approver_id = $5, second_approver_decision = $1, second_approver_decided_at = now(), status = $2, decision_note = COALESCE($3, decision_note), updated_at = now()
       WHERE id = $4 AND second_approver_decision IS NULL AND status = 'pending'`,
      [decision, decision, note ?? null, claimId, deciderId]
    );
  }
  if (decided.rowCount === 0) {
    throw new ApiError(409, "This claim has already been decided");
  }

  const label = `${claim.title} - ${claim.claim_number ? `EXP-${claim.claim_number}` : claimId}`;
  await recordAuditEvent({
    entityType: "expense_claim",
    entityId: claimId,
    entityLabel: label,
    action: "approval_decided",
    summary: `Approval ${decision} - ${label}`,
    oldValue: "Pending",
    newValue: decision === "approved" ? "Approved" : "Rejected",
    actorId: deciderId,
    ipAddress,
  });

  const updated = toPublicExpenseClaim(await getClaimById(claimId));
  await notifyExpenseDecided(updated, deciderId);
  return updated;
}

export async function markClaimPaid(claimId: string, payerId: string) {
  const claim = await getClaimById(claimId);
  if (claim.user_id === payerId && (await anotherActiveAdminExists(payerId))) {
    throw new ApiError(403, "Another Admin has to mark your own claim as paid");
  }
  if (claim.status !== "approved") {
    throw new ApiError(409, "Only an approved, unpaid claim can be marked paid");
  }
  const paid = await pool.query(
    `UPDATE expense_claims SET status = 'paid', paid_by = $1, paid_at = now(), updated_at = now() WHERE id = $2 AND status = 'approved'`,
    [payerId, claimId]
  );
  if (paid.rowCount === 0) {
    throw new ApiError(409, "Only an approved, unpaid claim can be marked paid");
  }
  const updated = toPublicExpenseClaim(await getClaimById(claimId));
  await notifyExpensePaid(updated, payerId);
  return updated;
}

export async function getClaimFile(claimId: string, requestingUserId: string): Promise<{ filePath: string; originalFilename: string }> {
  const claim = await getClaimById(claimId);
  // Same people who can see the claim itself: the person who filed it,
  // anyone it was routed to for a decision, anyone above them in the
  // reporting line, and Admins.
  const isInvolved =
    claim.user_id === requestingUserId || claim.approver_id === requestingUserId || claim.second_approver_id === requestingUserId;
  if (!isInvolved && !(await isAdminUser(requestingUserId))) {
    const inSubtree = await pool.query(`${SUBTREE_CTE} SELECT 1 FROM subtree WHERE id = $2`, [requestingUserId, claim.user_id]);
    if ((inSubtree.rowCount ?? 0) === 0) {
      throw new ApiError(403, "You do not have access to this receipt");
    }
  }
  if (!claim.receipt_file_path || !claim.receipt_original_filename) {
    throw new ApiError(404, "No receipt was uploaded for this claim");
  }
  return { filePath: claim.receipt_file_path, originalFilename: claim.receipt_original_filename };
}

// Real, on-disk storage, same pattern as lead-document-service.ts.
const UPLOAD_ROOT = path.join(__dirname, "..", "..", "uploads", "expense-receipts");
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_ROOT),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 20);
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

export const receiptUpload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      cb(new ApiError(422, "Only JPG, PNG, WEBP or PDF files are accepted"));
      return;
    }
    cb(null, true);
  },
});
