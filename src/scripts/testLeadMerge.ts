import { pool } from "../config/db";
import { deleteLeadsCompletely } from "./test-cleanup";
import { createLead, getLeadTimeline } from "../services/lead-service";
import { mergeLeads } from "../services/lead-merge-service";

// Merge duplicate leads: everything linked moves to the kept lead, empty
// fields are filled (filled ones never overwritten), the duplicate is
// archived, History records it, and the customer rules block bad merges.

let failures = 0;
function assertTrue(label: string, condition: boolean): void {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures += 1;
}

async function expectError(label: string, fn: () => Promise<unknown>, status: number): Promise<void> {
  try {
    await fn();
    assertTrue(`${label} (expected ${status}, but it succeeded)`, false);
  } catch (err) {
    assertTrue(label, (err as { statusCode?: number }).statusCode === status);
  }
}

const OPTIONS = { skipWelcomeMessage: true, skipAssignmentAlert: true };
const TEST_PHONE = "9000000017";

async function main(): Promise<void> {
  const testadmin = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'testadmin@test.local'");
  const adminId = testadmin.rows[0].id;
  const createdLeadIds: string[] = [];

  try {
    const kept = await createLead({ fullName: "Merge Test Kept", email: "kept@test.local" }, adminId, undefined, OPTIONS);
    const dup = await createLead({ fullName: "Merge Test Duplicate", email: "dup@test.local", companyName: "Dup Co" }, adminId, undefined, OPTIONS);
    createdLeadIds.push(kept.id, dup.id);
    // Same number on both - an old pair from before the duplicate block.
    await pool.query("UPDATE leads SET phone = $1 WHERE id = ANY($2::uuid[])", [TEST_PHONE, [kept.id, dup.id]]);

    // Things hanging off the duplicate.
    const opp = await pool.query<{ id: string }>("INSERT INTO opportunities (lead_id, name) VALUES ($1, 'Merge test opp') RETURNING id", [dup.id]);
    const act = await pool.query<{ id: string }>(
      "INSERT INTO activities (type, lead_id, subject, created_by) VALUES ('call', $1, 'Merge test call', $2) RETURNING id",
      [dup.id, adminId]
    );
    await pool.query("INSERT INTO lead_documents (lead_id, doc_type, status, file_path) VALUES ($1, 'pan_card', 'in_review', 'uploads/dup-pan.pdf')", [dup.id]);
    await pool.query("INSERT INTO lead_documents (lead_id, doc_type, status, file_path) VALUES ($1, 'gst_certificate', 'in_review', 'uploads/dup-gst.pdf')", [dup.id]);
    await pool.query("INSERT INTO lead_documents (lead_id, doc_type, status, file_path) VALUES ($1, 'gst_certificate', 'verified', 'uploads/kept-gst.pdf')", [kept.id]);

    await expectError("Merging a lead into itself is refused", () => mergeLeads(kept.id, kept.id, adminId), 400);

    const merged = await mergeLeads(kept.id, dup.id, adminId);

    assertTrue("Returns the kept lead", merged.id === kept.id);
    const oppAfter = await pool.query("SELECT lead_id FROM opportunities WHERE id = $1", [opp.rows[0].id]);
    assertTrue("Opportunity moved to the kept lead", oppAfter.rows[0].lead_id === kept.id);
    const actAfter = await pool.query("SELECT lead_id FROM activities WHERE id = $1", [act.rows[0].id]);
    assertTrue("Call/activity moved to the kept lead", actAfter.rows[0].lead_id === kept.id);

    const keptRow = await pool.query("SELECT email, company_name FROM leads WHERE id = $1", [kept.id]);
    assertTrue("Kept lead's own email is NOT overwritten", keptRow.rows[0].email === "kept@test.local");
    assertTrue("Kept lead's empty company is filled from the duplicate", keptRow.rows[0].company_name === "Dup Co");

    const pan = await pool.query("SELECT file_path FROM lead_documents WHERE lead_id = $1 AND doc_type = 'pan_card'", [kept.id]);
    assertTrue("Duplicate's PAN card (kept had none) moved over", pan.rows[0]?.file_path === "uploads/dup-pan.pdf");
    const gst = await pool.query("SELECT file_path FROM lead_documents WHERE lead_id = $1 AND doc_type = 'gst_certificate'", [kept.id]);
    assertTrue("Kept lead's own GST file stays live", gst.rows[0]?.file_path === "uploads/kept-gst.pdf");
    const archived = await pool.query("SELECT 1 FROM lead_document_archive WHERE lead_id = $1 AND file_path = 'uploads/dup-gst.pdf'", [kept.id]);
    assertTrue("Duplicate's GST file is kept in the document archive, not lost", (archived.rowCount ?? 0) === 1);

    const dupRow = await pool.query("SELECT is_deleted FROM leads WHERE id = $1", [dup.id]);
    assertTrue("Duplicate is archived, not deleted", dupRow.rows[0]?.is_deleted === true);

    const timeline = await getLeadTimeline(kept.id, adminId);
    const text = JSON.stringify(timeline);
    assertTrue("Kept lead's History shows the merge", text.includes("merged") && text.includes("Merge Test Duplicate"));
    assertTrue("Kept lead's History includes the duplicate's own past (its 'created' entry)", text.includes("Merge Test Duplicate") && timeline.length >= 3);

    await expectError("Merging an already-archived lead is refused", () => mergeLeads(kept.id, dup.id, adminId), 403);

    // Customer rules.
    const a = await createLead({ fullName: "Merge Test Customer A" }, adminId, undefined, OPTIONS);
    const b = await createLead({ fullName: "Merge Test Plain B" }, adminId, undefined, OPTIONS);
    createdLeadIds.push(a.id, b.id);
    await pool.query("INSERT INTO customers (lead_id, full_name) VALUES ($1, 'Merge Test Customer A')", [a.id]);
    await expectError("Merging away a customer lead is refused (keep the customer one)", () => mergeLeads(b.id, a.id, adminId), 409);
    const bothStillActive = await pool.query("SELECT count(*)::int AS n FROM leads WHERE id = ANY($1::uuid[]) AND is_deleted = false", [[a.id, b.id]]);
    assertTrue("A refused merge changes nothing", bothStillActive.rows[0].n === 2);
    await mergeLeads(a.id, b.id, adminId);
    const bArchived = await pool.query("SELECT is_deleted FROM leads WHERE id = $1", [b.id]);
    assertTrue("Keeping the customer lead works", bArchived.rows[0].is_deleted === true);

    console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  } finally {
    await deleteLeadsCompletely(createdLeadIds);
  }

  if (failures > 0) process.exitCode = 1;
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  process.exitCode = 1;
  await pool.end();
});
