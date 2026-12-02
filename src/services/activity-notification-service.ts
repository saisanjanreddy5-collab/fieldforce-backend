import { pool } from "../config/db";
import { notify, resolveNotifications } from "./notification-service";

// Activity alerts sent at the moment something changes (the timed ones -
// 15-minute reminder, overdue, morning summary - are in
// activity-reminder-service.ts and alert-escalation-service.ts).

const SCHEDULED_TYPES = new Set(["call", "teams_meeting", "site_visit"]);
const TYPE_LABEL: Record<string, string> = { call: "Call", teams_meeting: "Teams meeting", site_visit: "Site visit" };

function whenText(due: Date | string): string {
  return new Date(due).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * Someone scheduled (or handed over) a call, Teams meeting or site visit for
 * another person - that person is told. Your own bookings alert nobody.
 * Never throws.
 */
export async function notifyActivityAssigned(activityId: string, actorId: string): Promise<void> {
  try {
    const row = (
      await pool.query<{ type: string; subject: string | null; due_date: Date | null; assigned_to: string | null; status: string; lead_id: string; full_name: string; actor: string | null }>(
        `SELECT a.type, a.subject, a.due_date, a.assigned_to, a.status, l.id AS lead_id, l.full_name,
           (SELECT name FROM users WHERE id = $2) AS actor
         FROM activities a LEFT JOIN opportunities o ON o.id = a.opportunity_id
         JOIN leads l ON l.id = COALESCE(a.lead_id, o.lead_id)
         WHERE a.id = $1 AND a.is_deleted = false`,
        [activityId, actorId]
      )
    ).rows[0];
    if (!row || !row.assigned_to || row.assigned_to === actorId) return;
    if (!SCHEDULED_TYPES.has(row.type) || ["completed", "cancelled"].includes(row.status)) return;
    const label = TYPE_LABEL[row.type];
    await notify({
      type: "activity_assigned",
      recipientIds: [row.assigned_to],
      title: `${label} scheduled for you: ${row.full_name}`,
      body: [`By ${row.actor ?? "someone"}`, row.due_date ? whenText(row.due_date) : null, row.subject?.trim()].filter(Boolean).join(" · "),
      entityType: "activity",
      entityId: activityId,
      link: `/leads?leadId=${row.lead_id}`,
      actorId,
      data: { leadId: row.lead_id, activityType: row.type, dueAt: row.due_date ? new Date(row.due_date).toISOString() : null },
    });
  } catch (err) {
    console.error("notifyActivityAssigned failed:", err);
  }
}

/** Done, cancelled or deleted: its reminder / overdue alerts are no longer to-dos. */
export async function resolveActivityAlerts(activityId: string): Promise<void> {
  await resolveNotifications("activity_reminder", activityId);
  await resolveNotifications("activity_overdue", activityId);
}
