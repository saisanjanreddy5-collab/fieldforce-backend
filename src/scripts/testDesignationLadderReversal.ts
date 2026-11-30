import bcrypt from "bcryptjs";
import { pool } from "../config/db";
import { createTables } from "../models/model";

// Guards the production fix for the "chutney" designation ladder: FLC
// Executive/SLC Executive collapsed back into one "Call Center Executive"
// level, and the stray "SKIA Call Center Team" was removed (FLC vs SLC is
// which Sales Team a Call Center Executive is on, not a rank of its own).
//
// This used to simulate production's broken state and re-run createTables to
// watch the reversal fire. Both premises are gone by design: data statements
// in model.ts now run once per database (re-running them on every boot undid
// Admin decisions), and users.sales_team_id was dropped (membership lives in
// user_sales_teams). So it now asserts the end state holds and that a real
// boot (createTables) does not undo it or an Admin's own choices.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  if (!pass) failures += 1;
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const createdUserIds: string[] = [];

  try {
    const ccExec = await pool.query<{ id: string }>("SELECT id FROM levels WHERE name = 'Call Center Executive'");
    assertEqual("Call Center Executive level exists before boot", ccExec.rows.length, 1);
    if (ccExec.rows.length === 0) throw new Error("No 'Call Center Executive' level in this DB - cannot run");
    const ccExecId = ccExec.rows[0].id;

    const flcTeam = await pool.query<{ id: string }>("SELECT id FROM sales_teams WHERE name = 'FLC Team'");
    assertEqual("FLC Team exists (call center tiers are teams now)", flcTeam.rows.length, 1);
    if (flcTeam.rows.length === 0) throw new Error("No 'FLC Team' sales team in this DB - cannot run");
    const flcTeamId = flcTeam.rows[0].id;

    // A throwaway Call Center Executive on the FLC Team.
    const passwordHash = await bcrypt.hash("Password123", 4);
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, level_id, is_active, status)
       VALUES ('Ladder Test CC Exec', $1, $2, 'call_center', $3, true, 'active') RETURNING id`,
      [`ladder-test-cc-${runTag}@test.local`, passwordHash, ccExecId]
    );
    const userId = inserted.rows[0].id;
    createdUserIds.push(userId);
    await pool.query("INSERT INTO user_sales_teams (user_id, sales_team_id) VALUES ($1, $2)", [userId, flcTeamId]);

    const orderBefore = await pool.query<{ id: string; sort_order: number }>("SELECT id, sort_order FROM levels ORDER BY id");

    // The real migration runner, exactly as a server boot runs it.
    await createTables();

    const levelsAfter = await pool.query<{ name: string }>("SELECT name FROM levels WHERE name IN ('FLC Executive', 'SLC Executive')");
    assertEqual("FLC Executive/SLC Executive levels are gone", levelsAfter.rows.length, 0);

    const ccExecAfter = await pool.query<{ id: string }>("SELECT id FROM levels WHERE name = 'Call Center Executive'");
    assertEqual("Call Center Executive still exists (same row)", ccExecAfter.rows[0]?.id, ccExecId);

    const fieldSales = await pool.query<{ id: string }>("SELECT id FROM levels WHERE name = 'Field Sales Executive'");
    assertEqual("Field Sales Executive still exists", fieldSales.rows.length, 1);

    // Was "Call Center Executive sort_order is 1 / Field Sales is 2": that
    // reset now only fires while the split's leftover levels exist, so a boot
    // must keep whatever order an Admin set in Levels & axes.
    const orderAfter = await pool.query<{ id: string; sort_order: number }>("SELECT id, sort_order FROM levels ORDER BY id");
    assertEqual(
      "A boot leaves the level order exactly as it was",
      JSON.stringify(orderAfter.rows),
      JSON.stringify(orderBefore.rows)
    );

    const user = await pool.query<{ level_id: string }>("SELECT level_id FROM users WHERE id = $1", [userId]);
    assertEqual("Call Center Executive user keeps their level across a boot", user.rows[0]?.level_id, ccExecId);

    const membership = await pool.query("SELECT 1 FROM user_sales_teams WHERE user_id = $1 AND sales_team_id = $2", [userId, flcTeamId]);
    assertEqual("Their FLC Team membership survives a boot", membership.rows.length, 1);

    const column = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'sales_team_id'"
    );
    assertEqual("users.sales_team_id is gone (membership is user_sales_teams)", column.rows.length, 0);

    const teamAfter = await pool.query<{ name: string }>("SELECT name FROM sales_teams WHERE name = 'SKIA Call Center Team'");
    assertEqual("SKIA Call Center Team is gone and not re-seeded by a boot", teamAfter.rows.length, 0);
  } finally {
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
