import { pool } from "../config/db";
import { createApprovalBand, listApprovalBands, deleteApprovalBand, restoreApprovalBand } from "../services/approval-band-service";

// Covers the same gap as Leads/Opportunities: Approval bands already had a
// correct is_deleted-based archive (deleteApprovalBand), but no "archived"
// list filter and no restore endpoint existed. Fixed with the same pattern.

let failures = 0;
function assertTrue(label: string, condition: boolean): void {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures += 1;
}

async function main(): Promise<void> {
  const createdBandIds: string[] = [];

  try {
    const band = await createApprovalBand({
      requestType: "discount",
      bandName: "Archive Restore Test Band",
      rangeFrom: 0,
      rangeTo: 1000,
    });
    createdBandIds.push(band.id);

    const activeBefore = await listApprovalBands({ page: 1, limit: 200 });
    assertTrue("Band appears in the active list before archiving", activeBefore.approvalBands.some((b) => b.id === band.id));

    await deleteApprovalBand(band.id);

    const activeAfter = await listApprovalBands({ page: 1, limit: 200 });
    assertTrue("Band no longer appears in the active list after archiving", !activeAfter.approvalBands.some((b) => b.id === band.id));

    const archivedList = await listApprovalBands({ archived: true, page: 1, limit: 200 });
    assertTrue("Band appears in the archived list", archivedList.approvalBands.some((b) => b.id === band.id));

    await restoreApprovalBand(band.id);

    const activeRestored = await listApprovalBands({ page: 1, limit: 200 });
    assertTrue("Band is back in the active list after restoring", activeRestored.approvalBands.some((b) => b.id === band.id));

    const archivedAfterRestore = await listApprovalBands({ archived: true, page: 1, limit: 200 });
    assertTrue("Band no longer appears in the archived list after restoring", !archivedAfterRestore.approvalBands.some((b) => b.id === band.id));

    console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  } finally {
    if (createdBandIds.length > 0) {
      await pool.query("DELETE FROM approval_bands WHERE id = ANY($1::uuid[])", [createdBandIds]);
    }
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
