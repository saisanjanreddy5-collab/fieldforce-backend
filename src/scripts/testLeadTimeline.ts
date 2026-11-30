import { pool } from "../config/db";
import { createLead, getLeadTimeline } from "../services/lead-service";
import { logCallDisposition, escalateToSlc, startFlc } from "../services/lead-call-center-service";
import { addComment } from "../services/activity-service";
import { deleteLeadsCompletely } from "./test-cleanup";

// Verifies the Lead Detail "History" tab's backing endpoint (getLeadTimeline):
// the lead being created, FLC being started, a call logged, a remark left on
// it, and a tier escalation must all show up
// merged into one feed, newest first, each one correctly attributed to the
// real person who did it - not just the underlying data existing somewhere.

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

async function main(): Promise<void> {
  const cc1 = await pool.query<{ id: string; name: string }>("SELECT id, name FROM users WHERE email = 'cc1@test.local'");
  const cc1Id = cc1.rows[0].id;
  const cc1Name = cc1.rows[0].name;

  const createdLeadIds: string[] = [];
  try {
    const lead = await createLead(
      { fullName: "Lead Timeline Test", phone: "9876500031" },
      cc1Id,
      undefined,
      { requiresQualification: true, assignToCreator: true }
    );
    createdLeadIds.push(lead.id);
    // Every lead starts at New - FLC is started before working it.
    await startFlc(lead.id, cc1Id);

    await logCallDisposition(lead.id, { disposition: "Call Done And Interested", notes: "Spoke to the customer, good sign" }, cc1Id);
    const activityRow = await pool.query<{ id: string }>(
      "SELECT id FROM activities WHERE lead_id = $1 AND type = 'call' ORDER BY created_at DESC LIMIT 1",
      [lead.id]
    );
    const activityId = activityRow.rows[0].id;

    await addComment(activityId, "Following up again tomorrow morning", cc1Id);
    await escalateToSlc(lead.id, cc1Id);

    const timeline = await getLeadTimeline(lead.id, cc1Id);

    assertEqual("Timeline has exactly 5 entries (created + FLC started + call + remark + escalation)", timeline.length, 5);
    assertEqual("Newest entry is the escalation", timeline[0]?.kind, "audit");
    assertEqual("Escalation is attributed to the real actor", timeline[0]?.event?.actorName, cc1Name);
    assertEqual("Middle entry is the remark", timeline[1]?.kind, "comment");
    assertEqual("Remark text came through", timeline[1]?.comment?.comment, "Following up again tomorrow morning");
    assertEqual("Remark is attributed to the real actor", timeline[1]?.comment?.userName, cc1Name);
    assertEqual("Remark knows which activity it was left on", timeline[1]?.comment?.activityType, "call");
    assertEqual("Oldest entry is the call itself", timeline[2]?.kind, "activity");
    assertEqual("Call is attributed to the real actor", timeline[2]?.activity?.createdByName, cc1Name);
    assertEqual("Call's logged disposition came through", timeline[2]?.activity?.details.disposition, "Call Done And Interested");

    const firstTwo = timeline.slice(3).map((e) => e.event?.action).sort();
    assertEqual("The two oldest entries are the lead being created and FLC being started", firstTwo.join(","), "created,status_changed");
    assertTrue("Created entry is attributed to the real creator", timeline.slice(3).every((e) => e.event?.actorName === cc1Name));

    const dates = timeline.map((e) => new Date(e.date).getTime());
    assertTrue("Entries are sorted newest first", dates.every((d, i) => i === 0 || dates[i - 1] >= d));

    console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  } finally {
    // Runs even if an assertion throws part-way: the lead plus everything
    // hanging off it (activities, comments, consents, ...) and every History
    // row about any of them.
    await deleteLeadsCompletely(createdLeadIds);
  }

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
