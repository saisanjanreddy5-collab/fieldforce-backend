import { pool } from "../config/db";
import { notify, resolveNotifications } from "./notification-service";
import { peopleWhoCanAssign } from "./lead-call-center-service";
import { remindOverdueApprovals } from "./approval-notification-service";

// Follow-up alerts for things that are stuck, checked once a minute:
//  - a lead still waiting for a field person after 2 hours, and after a day;
//  - a call / meeting / visit still not done an hour after its time;
//  - a leave request or expense claim waiting 2 days (4 days: the
//    approver's manager too) - see approval-notification-service.ts;
//  - the 9 AM morning summary (Monday-Saturday).
// Each one goes out once: it is claimed in alert_reminders_sent before
// sending. Every check has an upper age limit so a first deploy (or a
// server that was down) doesn't fire a backlog of stale reminders.

const HOUR = 60 * 60 * 1000;

/** True for the first caller only - this reminder hasn't gone out yet. */
export async function claimReminder(entityId: string, kind: string, stage: number, referenceAt: Date | string): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO alert_reminders_sent (entity_id, kind, stage, reference_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING 1`,
    [entityId, kind, stage, referenceAt]
  );
  return (result.rowCount ?? 0) > 0;
}

// ---------------- Leads still waiting for a field person ----------------

const WAITING_STAGES = [
  { stage: 1, after: 2 * HOUR, until: 24 * HOUR, text: "2 hours" },
  { stage: 2, after: 24 * HOUR, until: 7 * 24 * HOUR, text: "a day" },
];

export async function remindWaitingLeads(): Promise<number> {
  let sent = 0;
  const rows = await pool.query<{ id: string; full_name: string; field_queue_since: Date; field_queue_reason: string | null; owner_id: string | null; city: string | null }>(
    `SELECT l.id, l.full_name, l.field_queue_since, l.field_queue_reason, l.owner_id,
       (SELECT name FROM districts WHERE id = l.district_id) AS city
     FROM leads l LEFT JOIN users o ON o.id = l.owner_id
     WHERE l.field_queue_since IS NOT NULL AND l.is_deleted = false AND COALESCE(o.role, '') <> 'agent'
       AND l.field_queue_since < now() - interval '2 hours' AND l.field_queue_since > now() - interval '7 days'`
  );
  for (const row of rows.rows) {
    const age = Date.now() - new Date(row.field_queue_since).getTime();
    const step = WAITING_STAGES.find((s) => age >= s.after && age < s.until);
    if (!step || !(await claimReminder(row.id, "lead_waiting", step.stage, row.field_queue_since))) continue;
    // The newer reminder replaces the earlier waiting alert on the bell.
    await resolveNotifications("lead_waiting_for_field", row.id);
    await notify({
      type: "lead_waiting_for_field",
      recipientIds: await peopleWhoCanAssign(row.id, row.owner_id ?? "00000000-0000-0000-0000-000000000000"),
      title: `Still waiting after ${step.text}: ${row.full_name}${row.city ? ` · ${row.city}` : ""}`,
      body: row.field_queue_reason ? `${row.field_queue_reason} - assign a field person` : "Assign a field person",
      entityType: "lead",
      entityId: row.id,
      link: `/leads?leadId=${row.id}`,
      data: { reminder: step.stage },
    });
    sent++;
  }
  return sent;
}

// ---------------- Overdue calls / meetings / visits ----------------

const TYPE_TEXT: Record<string, string> = { call: "call", teams_meeting: "Teams meeting with", site_visit: "site visit to" };

export async function remindOverdueActivities(): Promise<number> {
  let sent = 0;
  const rows = await pool.query<{ id: string; type: string; subject: string | null; due_date: Date; assigned_to: string; lead_id: string; full_name: string }>(
    `SELECT a.id, a.type, a.subject, a.due_date, a.assigned_to, l.id AS lead_id, l.full_name
     FROM activities a LEFT JOIN opportunities o ON o.id = a.opportunity_id
     JOIN leads l ON l.id = COALESCE(a.lead_id, o.lead_id)
     WHERE a.type IN ('call', 'teams_meeting', 'site_visit') AND a.is_deleted = false
       AND a.status NOT IN ('completed', 'cancelled') AND a.assigned_to IS NOT NULL AND l.is_deleted = false
       AND a.due_date <= now() - interval '1 hour' AND a.due_date > now() - interval '24 hours'`
  );
  for (const row of rows.rows) {
    if (!(await claimReminder(row.id, "activity_overdue", 1, row.due_date))) continue;
    const at = new Date(row.due_date).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });
    await notify({
      type: "activity_overdue",
      recipientIds: [row.assigned_to],
      title: `Overdue: ${TYPE_TEXT[row.type] ?? "activity with"} ${row.full_name}`,
      body: [`Was due at ${at}`, row.subject?.trim(), "Mark it done or reschedule it"].filter(Boolean).join(" · "),
      entityType: "activity",
      entityId: row.id,
      link: `/leads?leadId=${row.lead_id}`,
      data: { leadId: row.lead_id, activityType: row.type, dueAt: new Date(row.due_date).toISOString() },
    });
    sent++;
  }
  return sent;
}

// ---------------- 9 AM morning summary ----------------

const SUMMARY_HOUR = 9;
const SUMMARY_LAST_HOUR = 12; // a server that was down until after noon skips the day
let summaryDoneFor: string | null = null;

function istNow(now = new Date()): { day: string; hour: number; weekday: string; label: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short" })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const label = now.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), weekday: parts.weekday, label };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Sends today's summaries (once per person per day). `force` skips the 9-12 / Sunday window (tests). */
export async function sendMorningSummaries(force = false): Promise<number> {
  const now = istNow();
  if (!force) {
    if (summaryDoneFor === now.day) return 0;
    if (now.weekday === "Sun" || now.hour < SUMMARY_HOUR || now.hour >= SUMMARY_LAST_HOUR) return 0;
  }
  const referenceAt = `${now.day}T00:00:00+05:30`;
  // Session time zone is India (config/db.ts), so CURRENT_DATE is today in IST.
  const rows = await pool.query<{ id: string; calls: string; meetings: string; visits: string; overdue: string; approvals: string }>(
    `WITH acts AS (
       SELECT a.assigned_to AS uid,
         count(*) FILTER (WHERE a.type = 'call' AND a.due_date >= CURRENT_DATE AND a.due_date < CURRENT_DATE + 1) AS calls,
         count(*) FILTER (WHERE a.type = 'teams_meeting' AND a.due_date >= CURRENT_DATE AND a.due_date < CURRENT_DATE + 1) AS meetings,
         count(*) FILTER (WHERE a.type = 'site_visit' AND a.due_date >= CURRENT_DATE AND a.due_date < CURRENT_DATE + 1) AS visits,
         count(*) FILTER (WHERE a.due_date < CURRENT_DATE) AS overdue
       FROM activities a
       WHERE a.is_deleted = false AND a.status NOT IN ('completed', 'cancelled') AND a.assigned_to IS NOT NULL
         AND a.type IN ('call', 'teams_meeting', 'site_visit')
         AND a.due_date >= CURRENT_DATE - 30 AND a.due_date < CURRENT_DATE + 1
       GROUP BY a.assigned_to
     ),
     appr AS (
       SELECT approver AS uid, count(*) AS approvals FROM (
         SELECT CASE WHEN approver_decision IS NULL THEN approver_id ELSE second_approver_id END AS approver FROM leave_requests WHERE status = 'pending'
         UNION ALL
         SELECT CASE WHEN approver_decision IS NULL THEN approver_id ELSE second_approver_id END FROM expense_claims WHERE status = 'pending'
       ) p WHERE approver IS NOT NULL GROUP BY approver
     )
     SELECT u.id, COALESCE(acts.calls, 0) AS calls, COALESCE(acts.meetings, 0) AS meetings, COALESCE(acts.visits, 0) AS visits,
       COALESCE(acts.overdue, 0) AS overdue, COALESCE(appr.approvals, 0) AS approvals
     FROM users u LEFT JOIN acts ON acts.uid = u.id LEFT JOIN appr ON appr.uid = u.id
     WHERE u.is_active = true AND (acts.uid IS NOT NULL OR appr.uid IS NOT NULL)`
  );
  let sent = 0;
  for (const row of rows.rows) {
    const [calls, meetings, visits, overdue, approvals] = [row.calls, row.meetings, row.visits, row.overdue, row.approvals].map(Number);
    const parts = [
      calls ? plural(calls, "call", "calls") : null,
      meetings ? plural(meetings, "meeting", "meetings") : null,
      visits ? plural(visits, "site visit", "site visits") : null,
      overdue ? `${overdue} overdue` : null,
      approvals ? plural(approvals, "approval waiting", "approvals waiting") : null,
    ].filter(Boolean);
    if (parts.length === 0) continue;
    if (!(await claimReminder(row.id, "daily_summary", 1, referenceAt))) continue;
    const today = calls + meetings + visits;
    await notify({
      type: "daily_summary",
      recipientIds: [row.id],
      title: today > 0 ? `Your day: ${plural(today, "thing", "things")} planned · ${now.label}` : `Good morning · ${now.label}`,
      body: parts.join(" · "),
      link: "/",
      data: { calls, meetings, visits, overdue, approvals, day: now.day },
    });
    sent++;
  }
  if (!force) summaryDoneFor = now.day;
  return sent;
}

// ---------------- The job ----------------

const INTERVAL_MS = 60 * 1000;
let running = false;
let lastCleanup = 0;

async function runPass(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await remindWaitingLeads();
    await remindOverdueActivities();
    await remindOverdueApprovals(claimReminder);
    await sendMorningSummaries();
    if (Date.now() - lastCleanup > 6 * HOUR) {
      lastCleanup = Date.now();
      await pool.query("DELETE FROM alert_reminders_sent WHERE sent_at < now() - interval '120 days'");
    }
  } catch (err) {
    console.error("Alert follow-up pass failed:", err);
  } finally {
    running = false;
  }
}

export function startAlertEscalationScheduler(): void {
  void runPass();
  setInterval(() => void runPass(), INTERVAL_MS).unref();
}
