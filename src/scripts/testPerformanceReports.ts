import bcrypt from "bcryptjs";
import { pool } from "../config/db";
import { createLead } from "../services/lead-service";
import { sendToFieldForTest } from "./test-field-send";
import { escalateToSlc, qualifyLead, logCallDisposition, startFlc } from "../services/lead-call-center-service";
import { createActivityForLead } from "../services/activity-service";
import { getCallCenterPerformance, getFieldSalesPerformance } from "../services/report-service";
import { BUSINESS_TIMEZONE } from "../utils/business-time";

// Verifies the new Call Center/Field Sales performance reports: real calls,
// an escalation, a qualification, a field handoff and a site visit, all
// logged through the real service functions, must add up correctly per
// person - and both the employeeIds and date-range filters must actually
// narrow the result set, not just be accepted and ignored.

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

async function idOf(email: string): Promise<string> {
  const result = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
  return result.rows[0].id;
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const cc1Id = await idOf("cc1@test.local");
  const cc2Id = await idOf("cc2@test.local");
  const adminId = await idOf("testadmin@test.local");

  // The reports bucket by the DB's business-timezone date, so "today" must be
  // that date too (a UTC date is yesterday's for part of every IST evening).
  const today = new Date().toLocaleDateString("en-CA", { timeZone: BUSINESS_TIMEZONE });

  const leadIds: string[] = [];
  const createdUserIds: string[] = [];

  try {
    // The field handoff goes to a throwaway field person picked explicitly,
    // so the outcome is deterministic without touching anyone else's
    // account (this used to deactivate every other field agent for the run).
    // Admin reports cover everyone, so no reporting-line setup is needed.
    const passwordHash = await bcrypt.hash("Password123", 4);
    const field = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active, status)
       VALUES ('Perf Test Field Person', $1, $2, 'agent', true, 'active') RETURNING id`,
      [`perf-test-field-${runTag}@test.local`, passwordHash]
    );
    const fieldUserId = field.rows[0].id;
    createdUserIds.push(fieldUserId);
    await pool.query("INSERT INTO employee_pincodes (user_id, pincode) VALUES ($1, '560048')", [fieldUserId]);

    // Baseline before this test creates anything - every assertion below
    // compares against the delta, not an absolute count, so this test stays
    // correct even if some other activity happened today.
    const before = await getCallCenterPerformance(adminId, { from: today, to: today, employeeIds: [cc1Id, cc2Id] });
    const cc1Before = before.find((r) => r.userId === cc1Id);
    const cc2Before = before.find((r) => r.userId === cc2Id);
    const baselineCalls = cc1Before?.callsMade ?? 0;
    const baselineLeadsCalled = cc1Before?.leadsCalled ?? 0;
    const baselineEscalated = cc1Before?.escalatedOrQualified ?? 0;
    const baselineCc2Escalated = cc2Before?.escalatedOrQualified ?? 0;

    // cc1 (FLC): 3 calls with distinct dispositions on 2 distinct leads, escalates one of them.
    const leadA = await createLead({ fullName: "Perf Test A", phone: `9${runTag.slice(-9)}`, pincode: "560048" }, cc1Id, undefined, {
      requiresQualification: true,
      assignToCreator: true,
    });
    leadIds.push(leadA.id);
    const leadB = await createLead({ fullName: "Perf Test B", phone: `8${runTag.slice(-9)}`, pincode: "560048" }, cc1Id, undefined, {
      requiresQualification: true,
      assignToCreator: true,
    });
    leadIds.push(leadB.id);
    // Every new lead starts at New; FLC is an explicit step.
    await startFlc(leadA.id, cc1Id);
    await startFlc(leadB.id, cc1Id);
    await logCallDisposition(leadA.id, { disposition: "Ringing" }, cc1Id);
    await logCallDisposition(leadA.id, { disposition: "Call Done And Interested" }, cc1Id);
    await logCallDisposition(leadB.id, { disposition: "Not Reachable" }, cc1Id);
    await escalateToSlc(leadA.id, cc1Id);

    // cc2 (SLC) qualifies leadA (SLC -> Qualified), then sends it to Field.
    // Escalation no longer hands the lead over, so cc2 qualifying it is what
    // separates the FLC person's escalation from the SLC person's qualification.
    await qualifyLead(leadA.id, cc2Id);
    const afterSend = await sendToFieldForTest(leadA.id, cc2Id, fieldUserId);
    const fieldOwnerId = afterSend.ownerId!;
    assertEqual("Lead A went to the chosen field person", fieldOwnerId, fieldUserId);
    await createActivityForLead(leadA.id, { type: "site_visit", status: "completed" }, fieldOwnerId);

    const ccReport = await getCallCenterPerformance(adminId, { from: today, to: today });
    const cc1Row = ccReport.find((r) => r.userId === cc1Id);
    const cc2Row = ccReport.find((r) => r.userId === cc2Id);
    assertTrue("Call Center report includes cc1", Boolean(cc1Row));
    assertEqual("cc1 calls made (delta)", (cc1Row?.callsMade ?? 0) - baselineCalls, 3);
    assertEqual("cc1 Ringing count", cc1Row?.dispositions.ringing, 1 + (cc1Before?.dispositions.ringing ?? 0));
    assertEqual("cc1 Interested count", cc1Row?.dispositions.interested, 1 + (cc1Before?.dispositions.interested ?? 0));
    assertEqual("cc1 Not Reachable count", cc1Row?.dispositions.notReachable, 1 + (cc1Before?.dispositions.notReachable ?? 0));
    assertEqual("cc1 distinct leads called (delta)", (cc1Row?.leadsCalled ?? 0) - baselineLeadsCalled, 2);
    assertEqual("cc1 escalated count (delta) - the FLC -> SLC escalation", (cc1Row?.escalatedOrQualified ?? 0) - baselineEscalated, 1);
    assertEqual("cc2 escalated/qualified count (delta) - the SLC -> Qualified", (cc2Row?.escalatedOrQualified ?? 0) - baselineCc2Escalated, 1);

    const ccReportFiltered = await getCallCenterPerformance(adminId, { from: today, to: today, employeeIds: [cc2Id] });
    assertTrue("employeeIds filter excludes cc1 when only cc2 is requested", !ccReportFiltered.some((r) => r.userId === cc1Id));

    const pastOnly = await getCallCenterPerformance(adminId, { from: "2000-01-01", to: "2000-01-02" });
    assertTrue("A date range with no activity in it returns no calls for cc1", !pastOnly.some((r) => r.userId === cc1Id && r.callsMade > 0));

    const fsReport = await getFieldSalesPerformance(adminId, { from: today, to: today });
    const fieldRow = fsReport.find((r) => r.userId === fieldOwnerId);
    assertTrue("Field Sales report includes the receiving agent", Boolean(fieldRow));
    assertEqual("Field agent's leadsReceived", fieldRow?.leadsReceived, 1);
    assertEqual("Field agent's site visits logged", fieldRow?.siteVisitsLogged, 1);
  } finally {
    if (leadIds.length > 0) {
      await pool.query("DELETE FROM lead_shares WHERE lead_id = ANY($1::uuid[])", [leadIds]);
      await pool.query("DELETE FROM audit_log WHERE entity_type = 'lead' AND entity_id = ANY($1::uuid[])", [leadIds]);
      await pool.query("DELETE FROM activities WHERE lead_id = ANY($1::uuid[])", [leadIds]);
      await pool.query("DELETE FROM leads WHERE id = ANY($1::uuid[])", [leadIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM audit_log WHERE entity_id = ANY($1::uuid[])", [createdUserIds]);
      await pool.query("DELETE FROM activities WHERE created_by = ANY($1::uuid[])", [createdUserIds]);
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
