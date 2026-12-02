import { pool } from "../config/db";
import { notify, resolveNotifications } from "./notification-service";

// The lead alerts, in one place - called by lead-service.ts after a lead's
// owner changes (every path - Send to Field Sales, Reassign, escalation,
// assigning a waiting lead, the edit form - goes through updateLead) or a
// lead is created for someone else.

const leadLink = (leadId: string) => `/leads?leadId=${leadId}`;

async function userName(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const result = await pool.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [userId]);
  return result.rows[0]?.name ?? null;
}

export interface OwnerChange {
  leadId: string;
  leadName: string;
  cityName: string | null;
  oldOwnerId: string | null;
  newOwnerId: string | null;
  newOwnerName: string;
  newStatus: string | null;
  actorId: string;
  // What the History line says after the actor's name ("sent this lead to
  // Field Sales - Covers pincode 560048") - reused so the alert says why.
  reason?: string;
}

export async function notifyOwnerChange(change: OwnerChange): Promise<void> {
  try {
    const actor = (await userName(change.actorId)) ?? "Someone";
    const place = change.cityName ? ` · ${change.cityName}` : "";
    if (change.newOwnerId) {
      const why = change.reason
        ? `${actor} ${change.reason}`
        : change.newStatus
          ? `${actor} moved it to ${change.newStatus} and assigned it to you`
          : `${actor} assigned it to you`;
      await notify({
        type: "lead_assigned",
        recipientIds: [change.newOwnerId],
        title: `New lead: ${change.leadName}${place}`,
        body: why,
        entityType: "lead",
        entityId: change.leadId,
        link: leadLink(change.leadId),
        actorId: change.actorId,
      });
    }
    if (change.oldOwnerId) {
      await notify({
        type: "lead_reassigned_away",
        recipientIds: [change.oldOwnerId],
        title: `${change.leadName} moved to ${change.newOwnerName}`,
        body: `${actor} moved this lead from you to ${change.newOwnerName}`,
        entityType: "lead",
        entityId: change.leadId,
        link: leadLink(change.leadId),
        actorId: change.actorId,
      });
    }
    // Once it has a field person, the managers' "waiting" alert is done.
    await resolveNotifications("lead_waiting_for_field", change.leadId);
  } catch (err) {
    console.error("notifyOwnerChange failed:", err);
  }
}

// A single new lead that lands with someone other than the person who
// created it (round robin, a website/QR enquiry, an assignment rule).
export async function notifyNewLeadOwner(input: {
  leadId: string;
  leadName: string;
  ownerId: string | null;
  creatorId: string;
  captureChannel: string | null;
}): Promise<void> {
  try {
    if (!input.ownerId) return;
    const fromForm = input.captureChannel === "website" || input.captureChannel === "qr";
    const body = fromForm
      ? `New enquiry from ${input.captureChannel === "website" ? "the website form" : "a QR code"}`
      : `${(await userName(input.creatorId)) ?? "Someone"} created it and assigned it to you`;
    await notify({
      type: "lead_assigned",
      recipientIds: [input.ownerId],
      title: `New lead: ${input.leadName}`,
      body,
      entityType: "lead",
      entityId: input.leadId,
      link: leadLink(input.leadId),
      // A website/QR lead has no person behind it.
      actorId: fromForm ? null : input.creatorId,
    });
  } catch (err) {
    console.error("notifyNewLeadOwner failed:", err);
  }
}

// Many leads at once (bulk import, a scheduled transfer) - one alert per
// person with the count, not one per lead.
export async function notifyLeadsBulkAssigned(input: { countsByOwner: Map<string, number>; actorId: string | null; how: string }) {
  try {
    const actor = (await userName(input.actorId)) ?? "Someone";
    const roles = await pool.query<{ id: string; role: string }>("SELECT id, role FROM users WHERE id = ANY($1::uuid[])", [
      [...input.countsByOwner.keys()],
    ]);
    const roleById = new Map(roles.rows.map((r) => [r.id, r.role]));
    for (const [ownerId, count] of input.countsByOwner) {
      if (count <= 0) continue;
      await notify({
        type: "leads_bulk_assigned",
        recipientIds: [ownerId],
        title: `${count} new lead${count === 1 ? "" : "s"} assigned to you`,
        body: `${actor} - ${input.how}`,
        link: roleById.get(ownerId) === "call_center" ? "/call-center" : "/leads",
        actorId: input.actorId,
        data: { count },
      });
    }
  } catch (err) {
    console.error("notifyLeadsBulkAssigned failed:", err);
  }
}

const formatValue = (value: string | number | null): string | null => {
  const n = Number(value);
  if (!value || !Number.isFinite(n) || n <= 0) return null;
  return n >= 100000 ? `₹${(n / 100000).toFixed(n >= 1000000 ? 1 : 2).replace(/\.?0+$/, "")}L` : `₹${n.toLocaleString("en-IN")}`;
};

// A deal marked won or lost: the lead's owner (when someone else marked it)
// and the owner's manager hear about it. Never throws.
export async function notifyDealClosed(opportunityId: string, stage: "won" | "lost", actorId: string): Promise<void> {
  try {
    const row = (
      await pool.query<{ name: string | null; value: string | null; lead_id: string; full_name: string; owner_id: string | null; owner_name: string | null; manager_id: string | null }>(
        `SELECT o.name, o.value, l.id AS lead_id, l.full_name, l.owner_id, ow.name AS owner_name, ow.manager_id
         FROM opportunities o JOIN leads l ON l.id = o.lead_id LEFT JOIN users ow ON ow.id = l.owner_id
         WHERE o.id = $1`,
        [opportunityId]
      )
    ).rows[0];
    if (!row) return;
    const actor = (await userName(actorId)) ?? "Someone";
    const value = formatValue(row.value);
    const whose = row.owner_id === actorId ? "their" : row.owner_name ? `${row.owner_name}'s` : "the";
    await notify({
      type: stage === "won" ? "deal_won" : "deal_lost",
      recipientIds: [row.owner_id, row.manager_id],
      title: `Deal ${stage}: ${row.name ?? row.full_name}${value ? ` · ${value}` : ""}`,
      body: `${actor} marked ${whose} deal ${stage}${row.name ? ` · ${row.full_name}` : ""}`,
      entityType: "opportunity",
      entityId: opportunityId,
      link: `/opportunities?opportunityId=${opportunityId}`,
      actorId,
      data: { leadId: row.lead_id },
    });
  } catch (err) {
    console.error("notifyDealClosed failed:", err);
  }
}

// Someone shared one of their leads with you. Never throws.
export async function notifyLeadShared(leadId: string, leadLabel: string, targetUserId: string, sharedById: string): Promise<void> {
  try {
    const sharer = (await userName(sharedById)) ?? "Someone";
    await notify({
      type: "lead_shared",
      recipientIds: [targetUserId],
      title: `Lead shared with you: ${leadLabel}`,
      body: `${sharer} shared this lead with you - you can see it and log work on it`,
      entityType: "lead",
      entityId: leadId,
      link: leadLink(leadId),
      actorId: sharedById,
    });
  } catch (err) {
    console.error("notifyLeadShared failed:", err);
  }
}
