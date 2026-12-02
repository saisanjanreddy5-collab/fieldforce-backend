import { pool } from "../config/db";
import { ROLES } from "../utils/roles";
import { notify, resolveNotifications } from "./notification-service";

// Leave and expense alerts: the approver is told when something is waiting
// for them, and the person who asked is told the outcome. The approver is
// whoever the request names - when that person can't act (left, deactivated,
// or their role can't approve), every other active Admin instead: the same
// people the Approvals inbox offers it to (leave-service / expense-service).

type ApprovePermission = "leave_requests.approve" | "expense_claims.approve";

async function whoCanDecide(approverId: string | null, requesterId: string, permission: ApprovePermission): Promise<string[]> {
  if (approverId) {
    const ok = await pool.query(
      `SELECT 1 FROM users u WHERE u.id = $1 AND u.is_active = true
         AND EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role = u.role AND rp.permission = $2)`,
      [approverId, permission]
    );
    if ((ok.rowCount ?? 0) > 0) return [approverId];
  }
  const admins = await pool.query<{ id: string }>("SELECT id FROM users WHERE role = $1 AND is_active = true AND id <> $2", [
    ROLES.ADMIN,
    requesterId,
  ]);
  return admins.rows.map((r) => r.id);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "2026-12-03" -> "3 Dec" (dates arrive as plain YYYY-MM-DD strings).
function shortDate(value: string): string {
  const [, m, d] = value.slice(0, 10).split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}
function dateRange(start: string, end: string): string {
  return start.slice(0, 10) === end.slice(0, 10) ? shortDate(start) : `${shortDate(start)} - ${shortDate(end)}`;
}

const LEAVE_LABELS: Record<string, string> = {
  casual: "Casual leave",
  sick: "Sick leave",
  earned: "Earned leave",
  comp_off: "Comp-off",
  half_day: "Half day",
  wfh: "Work from home",
};
const leaveLabel = (kind: string) => LEAVE_LABELS[kind] ?? kind.replace(/_/g, " ");

const money = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;

// ---------------- Leave ----------------

interface LeaveLike {
  id: string;
  userId: string;
  userName: string | null;
  kind: string;
  startDate: string;
  endDate: string;
  daysCount: number;
  reason: string | null;
  status: string;
  approverId: string | null;
  approverDecision: string | null;
  secondApproverId: string | null;
}

async function askLeaveApprover(request: LeaveLike, approverId: string | null): Promise<void> {
  const days = request.daysCount === 1 ? "1 day" : `${request.daysCount} days`;
  await notify({
    type: "leave_approval_requested",
    recipientIds: await whoCanDecide(approverId, request.userId, "leave_requests.approve"),
    title: `${request.userName ?? "Someone"} applied for ${leaveLabel(request.kind).toLowerCase()}`,
    body: [`${dateRange(request.startDate, request.endDate)} (${days})`, request.reason?.trim()].filter(Boolean).join(" · "),
    entityType: "leave_request",
    entityId: request.id,
    link: "/approvals",
    actorId: request.userId,
  });
}

export async function notifyLeaveSubmitted(request: LeaveLike): Promise<void> {
  try {
    if (request.status !== "pending") return; // auto-approved - nobody to ask
    await askLeaveApprover(request, request.approverId);
  } catch (err) {
    console.error("notifyLeaveSubmitted failed:", err);
  }
}

export async function notifyLeaveDecided(request: LeaveLike, deciderId: string): Promise<void> {
  try {
    await resolveNotifications("leave_approval_requested", request.id);
    await resolveNotifications("approval_overdue", request.id);
    if (request.status === "pending") {
      // First sign-off done; now it's the second approver's turn.
      await askLeaveApprover(request, request.secondApproverId);
      return;
    }
    const approved = request.status === "approved";
    const decider = (await pool.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [deciderId])).rows[0]?.name ?? "Your manager";
    await notify({
      type: "leave_request_decided",
      recipientIds: [request.userId],
      title: `Your ${leaveLabel(request.kind).toLowerCase()} was ${approved ? "approved" : "rejected"}`,
      body: `${dateRange(request.startDate, request.endDate)} · ${approved ? "Approved" : "Rejected"} by ${decider}`,
      entityType: "leave_request",
      entityId: request.id,
      link: "/leave",
      actorId: deciderId,
      data: { decision: approved ? "approved" : "rejected" },
    });
  } catch (err) {
    console.error("notifyLeaveDecided failed:", err);
  }
}

// A cancelled request is no longer a to-do for the approver.
export async function notifyLeaveCancelled(requestId: string): Promise<void> {
  await resolveNotifications("leave_approval_requested", requestId);
  await resolveNotifications("approval_overdue", requestId);
}

// ---------------- Expenses ----------------

interface ExpenseLike {
  id: string;
  claimNumber: number | null;
  userId: string;
  userName: string | null;
  title: string;
  amount: number;
  isPolicyBreach: boolean;
  status: string;
  approverId: string | null;
  secondApproverId: string | null;
  decisionNote: string | null;
}

const claimRef = (claim: ExpenseLike) => (claim.claimNumber ? `EXP-${claim.claimNumber}` : "Expense claim");

async function askExpenseApprover(claim: ExpenseLike, approverId: string | null): Promise<void> {
  await notify({
    type: "expense_approval_requested",
    recipientIds: await whoCanDecide(approverId, claim.userId, "expense_claims.approve"),
    title: `${claim.userName ?? "Someone"} claimed ${money(claim.amount)}`,
    body: [claim.title, claimRef(claim), claim.isPolicyBreach ? "Over the policy limit" : null].filter(Boolean).join(" · "),
    entityType: "expense_claim",
    entityId: claim.id,
    link: "/approvals",
    actorId: claim.userId,
  });
}

export async function notifyExpenseSubmitted(claim: ExpenseLike): Promise<void> {
  try {
    if (claim.status !== "pending") return;
    await askExpenseApprover(claim, claim.approverId);
  } catch (err) {
    console.error("notifyExpenseSubmitted failed:", err);
  }
}

export async function notifyExpenseDecided(claim: ExpenseLike, deciderId: string): Promise<void> {
  try {
    await resolveNotifications("expense_approval_requested", claim.id);
    await resolveNotifications("approval_overdue", claim.id);
    if (claim.status === "pending") {
      await askExpenseApprover(claim, claim.secondApproverId);
      return;
    }
    const approved = claim.status === "approved";
    const decider = (await pool.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [deciderId])).rows[0]?.name ?? "Your manager";
    await notify({
      type: "expense_claim_decided",
      recipientIds: [claim.userId],
      title: `Your ${money(claim.amount)} claim was ${approved ? "approved" : "rejected"}`,
      body: [`${claim.title} · ${approved ? "Approved" : "Rejected"} by ${decider}`, claim.decisionNote?.trim()].filter(Boolean).join(" · "),
      entityType: "expense_claim",
      entityId: claim.id,
      link: "/expenses",
      actorId: deciderId,
      data: { decision: approved ? "approved" : "rejected" },
    });
  } catch (err) {
    console.error("notifyExpenseDecided failed:", err);
  }
}

export async function notifyExpensePaid(claim: ExpenseLike, payerId: string): Promise<void> {
  await notify({
    type: "expense_claim_paid",
    recipientIds: [claim.userId],
    title: `Your ${money(claim.amount)} claim was paid`,
    body: `${claim.title} · ${claimRef(claim)}`,
    entityType: "expense_claim",
    entityId: claim.id,
    link: "/expenses",
    actorId: payerId,
  });
}

// ---------------- Approvals waiting too long ----------------
// Run by alert-escalation-service.ts every minute. A request waiting at the
// same step for 2 days reminds whoever must decide it; at 4 days the
// approver's own manager is told as well. Counted from when it reached that
// step (a second sign-off counts from the first decision). Anything older
// than 14 days is left alone - a reminder is a nudge, not a backlog alarm.

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERDUE_STAGES = [
  { stage: 1, after: 2 * DAY_MS, until: 4 * DAY_MS },
  { stage: 2, after: 4 * DAY_MS, until: 14 * DAY_MS },
];

interface PendingStepRow {
  kind: "leave" | "expense";
  id: string;
  user_id: string;
  requester: string;
  detail: string;
  amount: string | null;
  approver_id: string | null;
  approver_name: string | null;
  approver_manager_id: string | null;
  step_since: Date;
}

/** Returns how many reminders went out (for logs/tests). Never throws. */
export async function remindOverdueApprovals(claim: (entityId: string, kind: string, stage: number, referenceAt: Date) => Promise<boolean>): Promise<number> {
  let sent = 0;
  try {
    const rows = await pool.query<PendingStepRow>(
      `WITH steps AS (
         SELECT 'leave' AS kind, lr.id, lr.user_id, lr.kind AS detail, NULL::numeric AS amount,
           CASE WHEN lr.approver_decision IS NULL THEN lr.approver_id ELSE lr.second_approver_id END AS approver_id,
           CASE WHEN lr.approver_decision IS NULL THEN lr.created_at ELSE lr.approver_decided_at END AS step_since
         FROM leave_requests lr WHERE lr.status = 'pending'
         UNION ALL
         SELECT 'expense', ec.id, ec.user_id, ec.title, ec.amount,
           CASE WHEN ec.approver_decision IS NULL THEN ec.approver_id ELSE ec.second_approver_id END,
           CASE WHEN ec.approver_decision IS NULL THEN ec.created_at ELSE ec.approver_decided_at END
         FROM expense_claims ec WHERE ec.status = 'pending'
       )
       SELECT s.*, u.name AS requester, a.name AS approver_name, a.manager_id AS approver_manager_id
       FROM steps s JOIN users u ON u.id = s.user_id LEFT JOIN users a ON a.id = s.approver_id
       WHERE s.step_since < now() - interval '2 days' AND s.step_since > now() - interval '14 days'`
    );
    for (const row of rows.rows) {
      const age = Date.now() - new Date(row.step_since).getTime();
      const step = OVERDUE_STAGES.find((s) => age >= s.after && age < s.until);
      if (!step) continue;
      if (!(await claim(row.id, `approval_overdue_${row.kind}`, step.stage, row.step_since))) continue;
      // How long it has really been waiting (a request first reminded on day
      // 9 says 9 days, not the 2 / 4 day point that triggered it).
      const days = Math.floor(age / DAY_MS);
      const waited = `${days} day${days === 1 ? "" : "s"}`;
      const what = row.kind === "leave" ? `${row.requester}'s ${leaveLabel(row.detail).toLowerCase()}` : `${row.requester}'s ${money(Number(row.amount))} claim`;
      const entityType = row.kind === "leave" ? "leave_request" : "expense_claim";
      const permission: ApprovePermission = row.kind === "leave" ? "leave_requests.approve" : "expense_claims.approve";
      const deciders = await whoCanDecide(row.approver_id, row.user_id, permission);
      // A newer reminder replaces the older one on the bell.
      await resolveNotifications("approval_overdue", row.id);
      await notify({
        type: "approval_overdue",
        recipientIds: deciders,
        title: `Waiting ${waited} for you: ${what}`,
        body: row.kind === "leave" ? "Approve or reject it in Approvals" : `${row.detail} · Approve or reject it in Approvals`,
        entityType,
        entityId: row.id,
        link: "/approvals",
      });
      sent++;
      // 4 days: the approver's manager hears about it too.
      if (step.stage === 2 && row.approver_manager_id && row.approver_manager_id !== row.user_id && !deciders.includes(row.approver_manager_id)) {
        await notify({
          type: "approval_overdue",
          recipientIds: [row.approver_manager_id],
          title: `Waiting ${waited}: ${what}`,
          body: `Still waiting for ${row.approver_name ?? "the approver"} to decide`,
          entityType,
          entityId: row.id,
          link: "/approvals",
        });
        sent++;
      }
    }
  } catch (err) {
    console.error("Overdue approval reminders failed:", err);
  }
  return sent;
}
