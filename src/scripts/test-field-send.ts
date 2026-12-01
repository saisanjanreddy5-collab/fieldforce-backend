import { pool } from "../config/db";
import { reassignLead, sendToField } from "../services/lead-call-center-service";

// For the test scripts: Send to Field Sales as `senderId` (assigned
// automatically, like the real button), then - when a test needs the lead
// with one particular field person - an admin places it with them, the way
// a manager would. Returns the lead as it ends up.
export async function sendToFieldForTest(leadId: string, senderId: string, fieldUserId?: string) {
  const { lead, assignment } = await sendToField(leadId, senderId, undefined);
  if (!fieldUserId || lead.ownerId === fieldUserId) return lead;
  const admin = await pool.query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1`
  );
  const adminId = admin.rows[0].id;
  return assignment.status === "waiting"
    ? (await sendToField(leadId, adminId, fieldUserId)).lead
    : reassignLead(leadId, fieldUserId, adminId);
}
