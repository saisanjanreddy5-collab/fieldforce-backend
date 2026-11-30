import { pool } from "../config/db";
import { createLead } from "../services/lead-service";
import { qualifyLead, escalateToSlc, logCallDisposition, startFlc } from "../services/lead-call-center-service";
import { ApiError } from "../utils/api-error";

// Verifies the client's "remove TLC" revision actually took effect end to
// end: a lead created today starts at New, moves to FLC via startFlc, can't
// be Qualified before SLC, escalates FLC -> SLC via the existing real service
// call, and only then can be marked Qualified - with no TLC stage anywhere in
// the path any more.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${expected}, got ${actual})`);
  if (!pass) failures += 1;
}

async function main(): Promise<void> {
  const cc1 = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'cc1@test.local'");
  const creatorId = cc1.rows[0].id;
  const cc2 = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'cc2@test.local'");
  const slcOwnerId = cc2.rows[0].id;

  const createdLeadIds: string[] = [];
  try {
    // A per-run mobile number - one active lead per number, so a fixed one
    // clashes with any lead an earlier (crashed) run left behind.
    const lead = await createLead(
      { fullName: "TLC Removal Test Lead", phone: `9${String(Date.now()).slice(-9)}`, pincode: "560048" },
      creatorId,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(lead.id);
    console.log("Lead created:", lead.id, "status:", lead.status);
    // Every new lead now starts at New; moving to FLC is an explicit step.
    assertEqual("New lead starts at New", lead.status, "New");
    const afterStart = await startFlc(lead.id, creatorId);
    assertEqual("startFlc moves the lead to FLC", afterStart.status, "FLC");

    let rejectedAtFlc = false;
    let rejectionMessage = "";
    try {
      await qualifyLead(lead.id, creatorId);
    } catch (err) {
      rejectedAtFlc = err instanceof ApiError && err.statusCode === 422;
      rejectionMessage = err instanceof ApiError ? err.message : "";
    }
    assertEqual("Qualify from FLC is rejected", rejectedAtFlc, true);
    assertEqual("Rejection message names SLC (not TLC)", rejectionMessage.includes("SLC"), true);
    assertEqual("Rejection message does not mention TLC", rejectionMessage.includes("TLC"), false);

    const afterEscalate = await escalateToSlc(lead.id, creatorId);
    assertEqual("escalateToSlc moves lead to SLC", afterEscalate.status, "SLC");

    // Qualify now also requires a real "Call Done And Interested" call logged
    // first (see lead-call-center-service.ts's own fix for the "auto-converts
    // on any call outcome, even Not Reachable" bug) - this lead needs that
    // logged before it can satisfy the real SLC -> Qualified precondition.
    await logCallDisposition(lead.id, { disposition: "Call Done And Interested" }, slcOwnerId);
    const afterQualify = await qualifyLead(lead.id, slcOwnerId);
    assertEqual("Qualify from SLC succeeds", afterQualify.status, "Qualified");
  } finally {
    // Audit rows too, not just the lead: the Call Center/Field Sales
    // performance reports aggregate audit_log by actor_id and date and would
    // otherwise pick up every run's escalations as genuine activity.
    if (createdLeadIds.length > 0) {
      await pool.query("DELETE FROM lead_shares WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM audit_log WHERE entity_type = 'lead' AND entity_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM activities WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM consents WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM leads WHERE id = ANY($1::uuid[])", [createdLeadIds]);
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
