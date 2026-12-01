import bcrypt from "bcryptjs";
import { pool } from "../config/db";
import { createLead, isLeadInOwnerScope, isLeadVisibleToUser } from "../services/lead-service";
import { sendToFieldForTest } from "./test-field-send";
import { escalateToSlc, logCallDisposition, qualifyLead, startFlc } from "../services/lead-call-center-service";

// Verifies the client-confirmed, explicit rule: EVERY active Call Center
// Executive can see/work ANY lead currently at FLC or SLC, regardless of
// which team (FLC/SLC) they themselves are tagged as - a freshly
// bulk-imported batch must be visible to the whole Call Center floor right
// away, not just whoever happens to share the lead's team tag. owner_id
// never changes just because a non-owner worked it - the activity log is
// what records the real actor (see lead-call-center-service.ts's
// logCallDisposition). Once a lead actually leaves the floor (sent to Field
// Sales), this blanket coverage no longer applies - that is single-owner by
// design, unrelated to the FLC/SLC team-tagging question this test is about.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${expected}, got ${actual})`);
  if (!pass) failures += 1;
}

// A throwaway call_center person on the same team(s) as the template user
// (team membership lives in user_sales_teams).
async function createCallCenterLike(
  likeEmail: string,
  label: string,
  runTag: string,
  passwordHash: string,
  createdUserIds: string[]
): Promise<string> {
  const template = await pool.query<{ id: string; manager_id: string | null; level_id: string | null }>(
    "SELECT id, manager_id, level_id FROM users WHERE email = $1",
    [likeEmail]
  );
  const t = template.rows[0];
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO users (name, email, password_hash, role, manager_id, level_id, is_active, status)
     VALUES ($1, $2, $3, 'call_center', $4, $5, true, 'active') RETURNING id`,
    [`Tier Visibility Test ${label}`, `tier-vis-${label}-${runTag}@test.local`, passwordHash, t.manager_id, t.level_id]
  );
  const id = inserted.rows[0].id;
  createdUserIds.push(id);
  await pool.query(
    `INSERT INTO user_sales_teams (user_id, sales_team_id)
     SELECT $1, sales_team_id FROM user_sales_teams WHERE user_id = $2`,
    [id, t.id]
  );
  return id;
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const cc1 = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'cc1@test.local'");
  const cc1Id = cc1.rows[0].id;
  const cc2 = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'cc2@test.local'");
  const cc2Id = cc2.rows[0].id;

  const createdLeadIds: string[] = [];
  const createdUserIds: string[] = [];

  try {
    const passwordHash = await bcrypt.hash("Password123", 4);
    // cc4/cc5: two more call_center people (one on cc1's FLC team, one on
    // cc2's SLC team) - used to prove this generalizes to any call_center
    // person, not just the two primary fixtures.
    const cc4Id = await createCallCenterLike("cc1@test.local", "cc4", runTag, passwordHash, createdUserIds);
    const cc5Id = await createCallCenterLike("cc2@test.local", "cc5", runTag, passwordHash, createdUserIds);

    // A throwaway field person for the final Send to Field Sales step.
    const field = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active, status)
       VALUES ('Tier Visibility Test field', $1, $2, 'agent', true, 'active') RETURNING id`,
      [`tier-vis-field-${runTag}@test.local`, passwordHash]
    );
    const fieldId = field.rows[0].id;
    createdUserIds.push(fieldId);
    await pool.query("INSERT INTO employee_pincodes (user_id, pincode) VALUES ($1, '560048')", [fieldId]);

    // --- FLC tier: lead owned by cc1 ---
    const flcLead = await createLead(
      { fullName: "Tier Visibility Test - FLC", phone: `9${runTag.slice(-9)}`, pincode: "560048" },
      cc1Id,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(flcLead.id);
    // Every new lead starts at New now; FLC is an explicit startFlc step.
    assertEqual("New lead starts at New", flcLead.status, "New");
    const flcStarted = await startFlc(flcLead.id, cc1Id);
    assertEqual("FLC lead lands at FLC, owned by cc1", `${flcStarted.status}/${flcStarted.ownerId}`, `FLC/${cc1Id}`);

    assertEqual("Same-team call center person (cc4) is in owner scope", await isLeadInOwnerScope(flcLead.id, cc4Id), true);
    assertEqual("Cross-team call center person (cc2, SLC) is ALSO in owner scope of an FLC lead", await isLeadInOwnerScope(flcLead.id, cc2Id), true);

    // A cross-team person actually logs a call - owner must stay cc1, actor must be cc2.
    await logCallDisposition(flcLead.id, { disposition: "Call Done And Interested" }, cc2Id);
    const afterCall = await pool.query<{ owner_id: string }>("SELECT owner_id FROM leads WHERE id = $1", [flcLead.id]);
    assertEqual("Owner unchanged after a cross-team person logs a call", afterCall.rows[0].owner_id, cc1Id);
    const activity = await pool.query<{ created_by: string; assigned_to: string }>(
      "SELECT created_by, assigned_to FROM activities WHERE lead_id = $1 AND type = 'call' ORDER BY created_at DESC LIMIT 1",
      [flcLead.id]
    );
    assertEqual("Activity log attributes the call to the real actor (cc2)", activity.rows[0]?.created_by, cc2Id);

    // --- SLC tier: lead owned by cc2, walked to SLC through the real actions ---
    const slcLead = await createLead(
      { fullName: "Tier Visibility Test - SLC", phone: `8${runTag.slice(-9)}`, pincode: "560048" },
      cc2Id,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(slcLead.id);
    await startFlc(slcLead.id, cc2Id);
    const slcEscalated = await escalateToSlc(slcLead.id, cc2Id);
    assertEqual("SLC lead is at SLC, owned by cc2", `${slcEscalated.status}/${slcEscalated.ownerId}`, `SLC/${cc2Id}`);

    assertEqual("Same-team call center person (cc5) is in owner scope", await isLeadInOwnerScope(slcLead.id, cc5Id), true);
    assertEqual("Cross-team call center person (cc4, FLC) is ALSO in owner scope of an SLC lead", await isLeadInOwnerScope(slcLead.id, cc4Id), true);
    assertEqual("Original FLC owner (cc1) is ALSO in owner scope of someone else's SLC lead", await isLeadInOwnerScope(slcLead.id, cc1Id), true);

    // Client-confirmed change: a Qualified lead stays on the whole Call
    // Center floor until it is actually sent to Field Sales (was: single-owner
    // from the moment it's Qualified) - see TIER_TEAMMATE_CLAUSE in lead-service.ts.
    await logCallDisposition(slcLead.id, { disposition: "Call Done And Interested" }, cc2Id);
    await qualifyLead(slcLead.id, cc2Id);
    assertEqual(
      "Non-owner call center person (cc5) keeps owner scope while Qualified but not yet sent",
      await isLeadInOwnerScope(slcLead.id, cc5Id),
      true
    );

    // Once it's with Field Sales, OWNER SCOPE (can call/edit/act) is
    // single-owner again. Plain VISIBILITY is a different story, per the
    // client's later, separate, explicit confirmation: every active Call
    // Center Executive can look up ANY lead forever, read-only, even long
    // after it's left the floor - see CALL_CENTER_UNIVERSAL_VISIBILITY_CLAUSE.
    await sendToFieldForTest(slcLead.id, cc2Id, fieldId);
    assertEqual(
      "Non-owner call center person (cc5) loses owner scope once sent to Field Sales",
      await isLeadInOwnerScope(slcLead.id, cc5Id),
      false
    );
    assertEqual(
      "Non-owner call center person (cc5) keeps read-only visibility forever, even once with Field Sales",
      await isLeadVisibleToUser(slcLead.id, cc5Id),
      true
    );
  } finally {
    if (createdLeadIds.length > 0) {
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
