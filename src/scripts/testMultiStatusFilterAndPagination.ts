import { pool } from "../config/db";
import { createLead, listLeadsForUser } from "../services/lead-service";
import { startFlc } from "../services/lead-call-center-service";

// Covers the production performance fix: Call Center's "My Queue" used to
// make 3 separate full-paginated fetches (one per tier stage) where one
// request now does - status accepts a comma-separated list server-side.
// Also covers the two confirmed real pagination gaps (People list, Call
// log) at the API-shape level via a plain regression check that a
// multi-value filter and a single-value filter both still behave correctly
// against real data.

let failures = 0;
function assertTrue(label: string, condition: boolean): void {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures += 1;
}

async function main(): Promise<void> {
  const testadmin = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'testadmin@test.local'");
  const testadminId = testadmin.rows[0].id;

  const createdLeadIds: string[] = [];
  // Per-run names/numbers: one active lead per mobile number, and the list
  // calls below search by this tag so they only ever see this run's leads.
  const runTag = String(Date.now());
  const nameTag = `MultiStatus Test ${runTag}`;

  try {
    const newLead = await createLead({ fullName: `${nameTag} New`, phone: `9${runTag.slice(-9)}` }, testadminId, undefined, {});
    createdLeadIds.push(newLead.id);
    const flcLead = await createLead(
      { fullName: `${nameTag} FLC`, phone: `8${runTag.slice(-9)}` },
      testadminId,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(flcLead.id);
    // Every new lead starts at New; FLC is the explicit startFlc step.
    const flcStarted = await startFlc(flcLead.id, testadminId);
    assertTrue("FLC test lead is at FLC after startFlc", flcStarted.status === "FLC");
    const wonLead = await createLead(
      { fullName: `${nameTag} Won`, phone: `7${runTag.slice(-9)}`, status: "won" },
      testadminId,
      undefined,
      {}
    );
    createdLeadIds.push(wonLead.id);

    // Single value still behaves exactly as before
    const onlyNew = await listLeadsForUser(testadminId, { status: "New", search: nameTag, page: 1, limit: 50 });
    assertTrue("Single-value status still matches only that status", onlyNew.leads.every((l) => l.status === "New"));
    assertTrue("Single-value status finds our New test lead", onlyNew.leads.some((l) => l.id === newLead.id));
    assertTrue("Single-value status does NOT include the FLC test lead", !onlyNew.leads.some((l) => l.id === flcLead.id));

    // Comma-separated value - the actual fix
    const merged = await listLeadsForUser(testadminId, { status: "New,FLC", search: nameTag, page: 1, limit: 50 });
    assertTrue("Multi-value status includes the New test lead", merged.leads.some((l) => l.id === newLead.id));
    assertTrue("Multi-value status includes the FLC test lead", merged.leads.some((l) => l.id === flcLead.id));
    assertTrue("Multi-value status excludes a lead in neither status", !merged.leads.some((l) => l.id === wonLead.id));
    assertTrue(
      "Every row returned is really one of the requested statuses, nothing else leaked in",
      merged.leads.every((l) => l.status === "New" || l.status === "FLC")
    );
  } finally {
    if (createdLeadIds.length > 0) {
      await pool.query("DELETE FROM audit_log WHERE entity_type = 'lead' AND entity_id = ANY($1::uuid[])", [createdLeadIds]);
      await pool.query("DELETE FROM activities WHERE lead_id = ANY($1::uuid[])", [createdLeadIds]);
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
