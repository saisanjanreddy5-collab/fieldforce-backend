import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import { recordAuditEvent } from "./audit-log-service";
import { getLeadById, isLeadInOwnerScope } from "./lead-service";
import { resolveAllNotificationsFor } from "./notification-service";

// Merge two duplicate leads into one (Salesforce/HubSpot-style): everything
// linked to the duplicate moves onto the kept lead, the kept lead's empty
// fields are filled from the duplicate, and the duplicate is archived (never
// deleted). One transaction - a failure part-way changes nothing.

// Filled on the kept lead only where it is empty. Status, owner, stage, FOFO
// push state and call counters are deliberately not here - the kept lead's own
// values always win for those.
const FILLABLE_COLUMNS = [
  "contact_name", "alt_phone", "email", "website", "preferred_language", "company_name",
  "profession", "category", "inquiry_category", "expected_value", "address_line1", "address_line2",
  "internal_notes", "start_date", "qualified_person", "financial_status",
  "store_name", "store_address", "store_pincode", "store_city", "store_state",
  "carpet_area_sqft", "frontage_ft", "ownership", "investment_capacity", "existing_business",
  "expected_opening", "gst_number", "pan_number", "drug_licence_number", "fssai_number",
  "entity_type", "aadhaar_number", "nearest_coco_store",
] as const;

// Location moves as one group, and only when the kept lead has none - so a
// lead never ends up with one lead's state and the other's city.
const LOCATION_COLUMNS = ["pincode", "area_id", "district_id", "state_id", "zone_id"] as const;

// Every table whose rows simply re-point to the kept lead.
const MOVED_TABLES: { table: string; column: string; label: string }[] = [
  { table: "opportunities", column: "lead_id", label: "opportunities" },
  { table: "quotes", column: "lead_id", label: "quotes" },
  { table: "activities", column: "lead_id", label: "activities" },
  { table: "consents", column: "lead_id", label: "consents" },
  { table: "whatsapp_messages", column: "lead_id", label: "WhatsApp messages" },
  { table: "support_tickets", column: "lead_id", label: "support tickets" },
  { table: "lead_document_archive", column: "lead_id", label: "archived documents" },
  { table: "expense_claims", column: "linked_lead_id", label: "expense claims" },
];

interface MergeLeadRow {
  id: string;
  full_name: string;
  lead_number: number | null;
  is_deleted: boolean;
  [column: string]: unknown;
}

function leadLabel(lead: MergeLeadRow): string {
  return lead.lead_number ? `Lead #${lead.lead_number} - ${lead.full_name}` : lead.full_name;
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

export async function mergeLeads(keptLeadId: string, duplicateLeadId: string, requestingUserId: string, ipAddress?: string | null) {
  if (keptLeadId === duplicateLeadId) {
    throw new ApiError(400, "Pick two different leads to merge");
  }

  const [keptInScope, duplicateInScope] = await Promise.all([
    isLeadInOwnerScope(keptLeadId, requestingUserId),
    isLeadInOwnerScope(duplicateLeadId, requestingUserId),
  ]);
  if (!keptInScope || !duplicateInScope) {
    throw new ApiError(403, "You do not have access to both of these leads");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Locked in id order so two people merging the same pair the opposite way
    // round take turns instead of deadlocking.
    const locked = await client.query<MergeLeadRow>(
      "SELECT * FROM leads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
      [[keptLeadId, duplicateLeadId]]
    );
    const kept = locked.rows.find((r) => r.id === keptLeadId);
    const duplicate = locked.rows.find((r) => r.id === duplicateLeadId);
    if (!kept || !duplicate || kept.is_deleted || duplicate.is_deleted) {
      throw new ApiError(404, "One of these leads no longer exists or is already archived");
    }

    // customers.lead_id is unique - a customer can't move onto a lead that
    // already has one, and the customer's lead is the one to keep.
    const customers = await client.query<{ lead_id: string }>(
      "SELECT lead_id FROM customers WHERE lead_id = ANY($1::uuid[])",
      [[keptLeadId, duplicateLeadId]]
    );
    const customerLeadIds = new Set(customers.rows.map((r) => r.lead_id));
    if (customerLeadIds.has(keptLeadId) && customerLeadIds.has(duplicateLeadId)) {
      throw new ApiError(409, "Both leads are already customers - they can't be merged automatically");
    }
    if (customerLeadIds.has(duplicateLeadId)) {
      throw new ApiError(409, `${leadLabel(duplicate)} is already a customer - keep that lead instead`);
    }

    // 1. Fill the kept lead's empty fields from the duplicate.
    const filled: Record<string, unknown> = {};
    for (const column of FILLABLE_COLUMNS) {
      if (isEmpty(kept[column]) && !isEmpty(duplicate[column])) filled[column] = duplicate[column];
    }
    const keptHasLocation = LOCATION_COLUMNS.some((c) => !isEmpty(kept[c]));
    const duplicateHasLocation = LOCATION_COLUMNS.some((c) => !isEmpty(duplicate[c]));
    if (!keptHasLocation && duplicateHasLocation) {
      for (const column of LOCATION_COLUMNS) filled[column] = duplicate[column];
    }
    const filledColumns = Object.keys(filled);
    if (filledColumns.length > 0) {
      const sets = filledColumns.map((c, i) => `${c} = $${i + 1}`);
      await client.query(
        `UPDATE leads SET ${sets.join(", ")}, updated_by = $${filledColumns.length + 1}, updated_at = now() WHERE id = $${filledColumns.length + 2}`,
        [...filledColumns.map((c) => filled[c]), requestingUserId, keptLeadId]
      );
    }

    // 2. Move everything linked to the duplicate.
    const movedCounts: string[] = [];
    for (const { table, column, label } of MOVED_TABLES) {
      const result = await client.query(`UPDATE ${table} SET ${column} = $1 WHERE ${column} = $2`, [keptLeadId, duplicateLeadId]);
      if ((result.rowCount ?? 0) > 0) movedCounts.push(`${result.rowCount} ${label}`);
    }

    // Shares: unique per (lead, person) - skip anyone the kept lead is
    // already shared with.
    const shares = await client.query(
      `UPDATE lead_shares s SET lead_id = $1
       WHERE s.lead_id = $2
         AND NOT EXISTS (SELECT 1 FROM lead_shares k WHERE k.lead_id = $1 AND k.shared_with_user_id = s.shared_with_user_id)`,
      [keptLeadId, duplicateLeadId]
    );
    if ((shares.rowCount ?? 0) > 0) movedCounts.push(`${shares.rowCount} shares`);

    // Documents: one live row per (lead, type). The duplicate's uploaded file
    // moves over when the kept lead has none of that type; when both have a
    // file, the kept lead's stays live and the duplicate's goes into the kept
    // lead's document archive, so no file is ever lost.
    const docs = await client.query<{
      id: string; doc_type: string; file_path: string | null; original_filename: string | null;
      uploaded_by: string | null; uploaded_at: string | null; kept_doc_id: string | null; kept_file_path: string | null;
    }>(
      `SELECT d.id, d.doc_type, d.file_path, d.original_filename, d.uploaded_by, d.uploaded_at,
              k.id AS kept_doc_id, k.file_path AS kept_file_path
       FROM lead_documents d
       LEFT JOIN lead_documents k ON k.lead_id = $1 AND k.doc_type = d.doc_type
       WHERE d.lead_id = $2 AND d.file_path IS NOT NULL`,
      [keptLeadId, duplicateLeadId]
    );
    let movedDocs = 0;
    for (const doc of docs.rows) {
      if (doc.kept_file_path) {
        await client.query(
          `INSERT INTO lead_document_archive (lead_id, doc_type, file_path, original_filename, uploaded_by, uploaded_at, archived_reason)
           VALUES ($1, $2, $3, $4, $5, $6, 'replaced')`,
          [keptLeadId, doc.doc_type, doc.file_path, doc.original_filename, doc.uploaded_by, doc.uploaded_at]
        );
      } else {
        if (doc.kept_doc_id) await client.query("DELETE FROM lead_documents WHERE id = $1", [doc.kept_doc_id]);
        await client.query("UPDATE lead_documents SET lead_id = $1 WHERE id = $2", [keptLeadId, doc.id]);
      }
      movedDocs += 1;
    }
    if (movedDocs > 0) movedCounts.push(`${movedDocs} documents`);

    // History: the duplicate's whole trail joins the kept lead's, so the
    // merged lead tells the full story.
    await client.query(
      "UPDATE audit_log SET entity_id = $1 WHERE entity_type IN ('lead', 'consent') AND entity_id = $2",
      [keptLeadId, duplicateLeadId]
    );

    // 3. Archive the duplicate.
    await client.query(
      "UPDATE leads SET is_deleted = true, updated_by = $1, updated_at = now() WHERE id = $2",
      [requestingUserId, duplicateLeadId]
    );

    const movedSummary = movedCounts.length > 0 ? `Moved ${movedCounts.join(", ")}` : null;
    const filledSummary = filledColumns.length > 0
      ? `Filled in ${filledColumns.map((c) => c.replace(/_id$/, "").replace(/_/g, " ")).join(", ")}`
      : null;
    await recordAuditEvent({
      entityType: "lead",
      entityId: keptLeadId,
      entityLabel: kept.full_name,
      action: "merged",
      summary: `merged ${leadLabel(duplicate)} into this lead`,
      oldValue: leadLabel(duplicate),
      newValue: [movedSummary, filledSummary].filter(Boolean).join(" · ") || "Nothing else to move",
      actorId: requestingUserId,
      ipAddress,
    }, client);
    await recordAuditEvent({
      entityType: "lead",
      entityId: duplicateLeadId,
      entityLabel: duplicate.full_name,
      action: "merged_into",
      summary: `merged this lead into ${leadLabel(kept)} and archived it`,
      oldValue: "Active",
      newValue: `Merged into ${leadLabel(kept)}`,
      actorId: requestingUserId,
      ipAddress,
    }, client);

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // The archived duplicate is nobody's to-do any more.
  await resolveAllNotificationsFor(duplicateLeadId);
  return getLeadById(keptLeadId, requestingUserId);
}
