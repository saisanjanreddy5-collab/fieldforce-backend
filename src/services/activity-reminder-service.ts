import { pool } from "../config/db";
import { notify } from "./notification-service";

// Reminds the person a scheduled call, Teams meeting or site visit is
// assigned to, 15 minutes before it starts - as an alert (bell on the web,
// push on the phone), so it reaches everyone, not only people who connected
// a Microsoft mailbox (the old email reminder this replaces).
// activities.reminder_sent_at marks it done, so each one is reminded once.
// Anything more than an hour overdue is skipped: a reminder is a timely
// nudge, not a backlog alarm.

const REMIND_BEFORE_MINUTES = 15;
const POLL_INTERVAL_MS = 60 * 1000;

interface DueActivityRow {
  id: string;
  type: "call" | "teams_meeting" | "site_visit";
  subject: string | null;
  due_date: Date;
  assigned_to: string;
  lead_id: string;
  lead_name: string;
  lead_phone: string | null;
}

function timeText(date: Date): string {
  return date.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });
}

function reminderText(row: DueActivityRow): { title: string; body: string } {
  const minutes = Math.round((new Date(row.due_date).getTime() - Date.now()) / 60_000);
  const when = minutes > 0 ? `in ${minutes} min` : "now";
  const title =
    row.type === "call"
      ? `Call ${row.lead_name} ${when}`
      : row.type === "teams_meeting"
        ? `Teams meeting with ${row.lead_name} ${when}`
        : `Site visit to ${row.lead_name} ${when}`;
  const parts = [row.subject?.trim(), `${minutes >= 0 ? "At" : "Was due at"} ${timeText(new Date(row.due_date))}`];
  if (row.type === "call" && row.lead_phone) parts.push(row.lead_phone);
  return { title, body: parts.filter(Boolean).join(" · ") };
}

async function sendDueReminders(): Promise<void> {
  // Claimed and marked in one statement, so a slow pass can never remind twice.
  const result = await pool.query<DueActivityRow>(
    `WITH due AS (
       UPDATE activities a SET reminder_sent_at = now()
       WHERE a.type IN ('call', 'teams_meeting', 'site_visit')
         AND a.is_deleted = false
         AND a.status <> 'completed'
         AND a.assigned_to IS NOT NULL
         AND a.reminder_sent_at IS NULL
         AND a.due_date IS NOT NULL
         AND a.due_date <= now() + make_interval(mins => $1)
         AND a.due_date > now() - interval '1 hour'
       RETURNING a.id, a.type, a.subject, a.due_date, a.assigned_to, a.lead_id, a.opportunity_id
     )
     SELECT d.id, d.type, d.subject, d.due_date, d.assigned_to, l.id AS lead_id, l.full_name AS lead_name, l.phone AS lead_phone
     FROM due d
     LEFT JOIN opportunities o ON o.id = d.opportunity_id
     JOIN leads l ON l.id = COALESCE(d.lead_id, o.lead_id)
     WHERE l.is_deleted = false`,
    [REMIND_BEFORE_MINUTES]
  );

  for (const row of result.rows) {
    const { title, body } = reminderText(row);
    await notify({
      type: "activity_reminder",
      recipientIds: [row.assigned_to],
      title,
      body,
      entityType: "activity",
      entityId: row.id,
      link: `/leads?leadId=${row.lead_id}`,
      data: { leadId: row.lead_id, activityType: row.type, dueAt: new Date(row.due_date).toISOString() },
    });
  }
}

// A pass that runs longer than the interval must not overlap the next one.
let passRunning = false;

async function runPass(): Promise<void> {
  if (passRunning) return;
  passRunning = true;
  try {
    await sendDueReminders();
  } catch (err) {
    console.error("Activity reminder pass failed:", err);
  } finally {
    passRunning = false;
  }
}

export function startActivityReminderScheduler(): void {
  void runPass();
  setInterval(() => void runPass(), POLL_INTERVAL_MS).unref();
}
