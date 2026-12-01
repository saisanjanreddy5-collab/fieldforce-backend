import bcrypt from "bcryptjs";
import { pool } from "../config/db";
import { createLead, listLeadsForUser } from "../services/lead-service";
import { sendToFieldForTest } from "./test-field-send";
import { escalateToSlc, qualifyLead, logCallDisposition, startFlc } from "../services/lead-call-center-service";
import { getLeadsExportData, reconstructOwnerTrail } from "../services/lead-export-service";

// Verifies the world-class Leads export end to end: a lead walked through
// the real New -> FLC -> SLC -> Qualified -> Field Sales funnel must export
// with the correct FLC Handled By / SLC Handled By / Field Sales Executive
// columns, and its full call/remark/stage-change history must show up in the
// History sheet, cross-referenced by Lead #.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  if (!pass) failures += 1;
}
function assertTrue(label: string, condition: boolean): void {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures += 1;
}

async function nameOf(userId: string): Promise<string> {
  const result = await pool.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [userId]);
  return result.rows[0].name;
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const cc1 = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'cc1@test.local'");
  const cc1Id = cc1.rows[0].id;
  const admin = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'testadmin@test.local'");
  const adminId = admin.rows[0].id;

  // --- Unit test: reconstructOwnerTrail in isolation (no DB) ---
  const trail = reconstructOwnerTrail(
    [
      { action: "escalated", oldValue: "FLC · Alice", newValue: "SLC · Bob" },
      { action: "status_changed", oldValue: "SLC", newValue: "Qualified" },
      { action: "owner_reassigned", oldValue: "Bob", newValue: "Carol" },
    ],
    { status: "Qualified", ownerName: "Carol", ownerRole: "agent" }
  );
  assertEqual("Unit: FLC handled by backfilled from escalated.oldValue", trail.flcHandledBy, "Alice");
  assertEqual("Unit: SLC handled by set from escalated.newValue", trail.slcHandledBy, "Bob");
  assertEqual("Unit: Field Sales Executive from owner_reassigned while Qualified", trail.fieldSalesExecutive, "Carol");

  const createdLeadIds: string[] = [];
  const createdUserIds: string[] = [];

  try {
    // Send to Field Sales needs an eligible field person - a throwaway one
    // covering the leads' pincode guarantees there is one.
    const passwordHash = await bcrypt.hash("Password123", 4);
    const field = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active, status)
       VALUES ('Export Test Field Person', $1, $2, 'agent', true, 'active') RETURNING id`,
      [`export-test-field-${runTag}@test.local`, passwordHash]
    );
    createdUserIds.push(field.rows[0].id);
    await pool.query("INSERT INTO employee_pincodes (user_id, pincode) VALUES ($1, '560048')", [field.rows[0].id]);

    // A per-run tag in every name scopes the export/list filters to this
    // run's own leads, whatever else is in the database.
    const searchTag = `Export Test ${runTag}`;

    // --- Integration test: a lead walked through the real funnel ---
    const lead = await createLead(
      { fullName: `${searchTag} Full Funnel`, phone: `9${runTag.slice(-9)}`, pincode: "560048" },
      cc1Id,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(lead.id);
    await startFlc(lead.id, cc1Id);
    await logCallDisposition(lead.id, { disposition: "Call Done And Interested", notes: "Genuinely interested" }, cc1Id);

    // Escalating no longer hands the lead to someone else - whoever owns it
    // at SLC (still cc1) is who the export must name.
    const afterEscalate = await escalateToSlc(lead.id, cc1Id);
    const slcOwnerId = afterEscalate.ownerId!;
    const slcOwnerName = await nameOf(slcOwnerId);

    await qualifyLead(lead.id, slcOwnerId);
    const afterSend = await sendToFieldForTest(lead.id, slcOwnerId, field.rows[0].id);
    const fieldOwnerId = afterSend.ownerId!;
    const fieldOwnerName = await nameOf(fieldOwnerId);

    // A second lead that never leaves FLC, to confirm "-" shows for stages never reached.
    const flcOnlyLead = await createLead(
      { fullName: `${searchTag} Still FLC`, phone: `8${runTag.slice(-9)}`, pincode: "560048" },
      cc1Id,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(flcOnlyLead.id);
    await startFlc(flcOnlyLead.id, cc1Id);

    const exportData = await getLeadsExportData(adminId, { search: searchTag });
    const fullFunnelRow = exportData.leads.find((l) => l.id === lead.id);
    const flcOnlyRow = exportData.leads.find((l) => l.id === flcOnlyLead.id);

    assertEqual("Export is scoped to exactly this run's two leads", exportData.leads.length, 2);
    assertTrue("Export includes the full-funnel lead", Boolean(fullFunnelRow));
    assertEqual("Full-funnel FLC Handled By", fullFunnelRow?.flcHandledBy, "CC Agent 1");
    assertEqual("Full-funnel SLC Handled By", fullFunnelRow?.slcHandledBy, slcOwnerName);
    assertEqual("Full-funnel Field Sales Executive", fullFunnelRow?.fieldSalesExecutive, fieldOwnerName);
    assertEqual("Full-funnel current owner role is agent", fullFunnelRow?.ownerRole, "agent");

    assertTrue("Export includes the still-FLC lead", Boolean(flcOnlyRow));
    assertEqual("Still-FLC lead's FLC Handled By", flcOnlyRow?.flcHandledBy, "CC Agent 1");
    assertEqual("Still-FLC lead's SLC Handled By (never reached)", flcOnlyRow?.slcHandledBy, "-");
    assertEqual("Still-FLC lead's Field Sales Executive (never reached)", flcOnlyRow?.fieldSalesExecutive, "-");

    const fullFunnelHistory = exportData.history.filter((h) => h.leadNumber === fullFunnelRow?.leadNumber);
    assertTrue("History sheet has entries for the full-funnel lead", fullFunnelHistory.length > 0);
    assertTrue(
      "History includes the logged call with its disposition",
      fullFunnelHistory.some((h) => h.kind === "Activity" && h.detail.includes("Call Done And Interested"))
    );
    // Escalating no longer reassigns ownership (client-confirmed - see
    // escalateTier's own comment), so it's now a plain stage-change audit
    // event ("Lead stage changed - ... : FLC -> SLC"), not the old combined
    // "escalated" action that only fired when owner and status changed
    // together.
    assertTrue(
      "History includes the FLC->SLC stage change",
      fullFunnelHistory.some((h) => h.kind === "History" && h.detail.includes("FLC -> SLC"))
    );
    // Was "field fallback assignment": sendToField no longer falls back to a
    // random person - it records who got the lead and why.
    assertTrue(
      "History includes the Send to Field Sales handoff to the field person",
      fullFunnelHistory.some(
        (h) => h.kind === "History" && h.detail.includes("sent this lead to Field Sales") && h.detail.includes(fieldOwnerName)
      )
    );

    const paginated = await listLeadsForUser(adminId, { search: searchTag, page: 1, limit: 100 });
    assertEqual("Export row count matches the list endpoint's total for the same filters", exportData.leads.length, paginated.total);

    // Call Center/Field Sales being unable to reach this at all is enforced at
    // the route layer (requirePermission("leads.export"), already admin/
    // manager-only in role-permission-service.ts - not re-tested here, same
    // reasoning as every other *-service.ts function: permission gating is
    // the route's job, scope/visibility is the service's job).
  } finally {
    if (createdLeadIds.length > 0) {
      await pool.query("DELETE FROM activity_comments WHERE activity_id IN (SELECT id FROM activities WHERE lead_id = ANY($1::uuid[]))", [
        createdLeadIds,
      ]);
      await pool.query("DELETE FROM lead_shares WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM audit_log WHERE entity_type = 'lead' AND entity_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM activities WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM leads WHERE id = ANY($1::uuid[])", [createdLeadIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM audit_log WHERE entity_id = ANY($1::uuid[])", [createdUserIds]);
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
  }

  console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    pool.end().finally(() => process.exit(1));
  });
