import bcrypt from "bcryptjs";
import { pool } from "../config/db";
import { createLead, listLeadsForUser, getQuickFilterCounts } from "../services/lead-service";

// Verifies the "Field Sales Executive's Leads module is a curated, ready-to-
// work view" requirement: a lead still sitting at a raw calling stage
// (New/FLC/SLC) stays out of an agent's own Leads list, UNLESS the agent
// added it themselves - and the rule never affects any other role, since
// Call Center's whole job is working those raw stages.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  if (!pass) failures += 1;
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const admin = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'testadmin@test.local'");
  const adminId = admin.rows[0].id;

  const createdLeadIds: string[] = [];
  const createdUserIds: string[] = [];

  try {
    // A fresh field rep per run, so their "My leads" count can only ever be
    // the leads this run gives them (a shared fixture account picks up other
    // leads over time).
    const passwordHash = await bcrypt.hash("Password123", 4);
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, manager_id, is_active, status)
       VALUES ('Field Sales Filter Test', $1, $2, 'agent', $3, true, 'active') RETURNING id`,
      [`fs-filter-test-${runTag}@test.local`, passwordHash, adminId]
    );
    const fsId = inserted.rows[0].id;
    createdUserIds.push(fsId);

    // A per-run tag in every lead name scopes the admin list to this run.
    const nameTag = `FS Filter Test ${runTag}`;

    // Lead A: the field rep adds this one themselves, via the plain "New lead"
    // form (no requiresQualification option - matches the real controller
    // path). Lands at 'New', owned by its own creator - must stay visible
    // despite being a raw stage, or adding your own lead would make it vanish.
    const leadA = await createLead({ fullName: `${nameTag} - Self Added`, phone: `9${runTag.slice(-9)}` }, fsId);
    createdLeadIds.push(leadA.id);
    assertEqual("Self-added lead lands at New, owned by the field rep", leadA.status === "New" && leadA.ownerId === fsId, true);

    // Lead B: a raw FLC lead that ends up owned by the field rep (the stray
    // edge case this filter guards against - e.g. a mis-click Reassign).
    const leadB = await createLead(
      { fullName: `${nameTag} - Stray FLC`, phone: `8${runTag.slice(-9)}`, status: "FLC", ownerId: fsId },
      adminId
    );
    createdLeadIds.push(leadB.id);
    assertEqual("Stray lead is at FLC, owned by the field rep", `${leadB.status}/${leadB.ownerId}`, `FLC/${fsId}`);

    // Lead C: already past Call Center, owned by the field rep - the normal,
    // expected case once Call Center hands a lead off.
    const leadC = await createLead(
      { fullName: `${nameTag} - Qualified`, phone: `7${runTag.slice(-9)}`, status: "Qualified", ownerId: fsId },
      adminId
    );
    createdLeadIds.push(leadC.id);

    const fsList = await listLeadsForUser(fsId, { page: 1, limit: 100 });
    const fsIds = new Set(fsList.leads.map((l) => l.id));
    assertEqual("Field rep sees their own self-added New lead", fsIds.has(leadA.id), true);
    assertEqual("Field rep does NOT see the stray raw FLC lead", fsIds.has(leadB.id), false);
    assertEqual("Field rep sees the Qualified lead handed to them", fsIds.has(leadC.id), true);
    assertEqual("Field rep's list holds exactly those 2 leads", fsList.total, 2);

    // The rule must be a no-op for every other role - admin still sees all
    // three, including the one hidden from the field rep's own list.
    const adminList = await listLeadsForUser(adminId, { search: nameTag, page: 1, limit: 100 });
    const adminIds = new Set(adminList.leads.map((l) => l.id));
    assertEqual("Admin still sees the self-added lead", adminIds.has(leadA.id), true);
    assertEqual("Admin still sees the stray raw FLC lead (rule is a no-op for admin)", adminIds.has(leadB.id), true);
    assertEqual("Admin still sees the Qualified lead", adminIds.has(leadC.id), true);

    // Quick filter counts (the chips above the Leads list) must agree with the
    // list itself - 2 visible (A, C), not 3.
    const counts = await getQuickFilterCounts(fsId);
    assertEqual("Quick filter 'My leads' count matches the filtered list (2, not 3)", counts.myLeads, 2);
  } finally {
    if (createdLeadIds.length > 0) {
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
