import { pool } from "../config/db";
import * as microsoftService from "../services/microsoft-service";
import { syncAllConnectedMailboxes } from "../services/microsoft-mail-sync-service";

// Verifies the production fix for the "Mail sync failed... 404
// MailboxNotEnabledForRESTAPI" log spam seen on devcrm: once Microsoft
// Graph says a mailbox can never be synced (soft-deleted/deactivated/
// on-premise), the sync job must disconnect that user's Microsoft
// connection instead of retrying the same permanent failure every 3
// minutes forever.

let failures = 0;
function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  if (!pass) failures += 1;
}

async function main(): Promise<void> {
  const user = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'admin@fieldforce.local'");
  const userId = user.rows[0].id;

  // syncAllConnectedMailboxes() walks EVERY connected mailbox (all hitting the
  // stubbed 404 below, so all get auto-disconnected), and the INSERT below
  // overwrites admin's own row if one exists - snapshot every pre-existing
  // connection so the finally block can put back exactly what was there.
  const preExisting = await pool.query(
    `SELECT user_id, ms_account_email, access_token, refresh_token, token_expires_at, connected_at, updated_at, mail_delta_link
     FROM microsoft_connections`
  );

  try {
    await pool.query(
      `INSERT INTO microsoft_connections (user_id, ms_account_email, access_token, refresh_token, token_expires_at)
       VALUES ($1, 'sync-test@example.com', 'fake-access', 'fake-refresh', now() + interval '1 hour')
       ON CONFLICT (user_id) DO UPDATE SET access_token = EXCLUDED.access_token`,
      [userId]
    );

    // Mutating the shared CommonJS exports object - microsoft-mail-sync-
    // service.ts resolves the same module instance via require(), so this
    // stub is what it actually calls, no mocking library needed.
    const mutableMicrosoftService = microsoftService as Record<string, unknown>;
    const realGetValidAccessToken = microsoftService.getValidAccessToken;
    const realFetch = global.fetch;
    mutableMicrosoftService.getValidAccessToken = async () => "fake-token";
    global.fetch = (async () =>
      ({
        ok: false,
        status: 404,
        text: async () =>
          JSON.stringify({
            error: {
              code: "MailboxNotEnabledForRESTAPI",
              message: "The mailbox is either inactive, soft-deleted, or is hosted on-premise.",
            },
          }),
      }) as unknown as Response) as typeof fetch;

    try {
      await syncAllConnectedMailboxes();
    } finally {
      mutableMicrosoftService.getValidAccessToken = realGetValidAccessToken;
      global.fetch = realFetch;
    }

    const statusAfter = await microsoftService.getConnectionStatus(userId);
    assertEqual("Connection auto-disconnected after a permanent Graph 404", statusAfter.connected, false);

    console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  } finally {
    // The test's own row is normally already gone if the fix worked - this
    // only matters if an assertion failed or something threw part-way.
    await pool.query("DELETE FROM microsoft_connections WHERE user_id = $1", [userId]);
    for (const row of preExisting.rows) {
      await pool.query(
        `INSERT INTO microsoft_connections
           (user_id, ms_account_email, access_token, refresh_token, token_expires_at, connected_at, updated_at, mail_delta_link)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (user_id) DO UPDATE SET ms_account_email = EXCLUDED.ms_account_email, access_token = EXCLUDED.access_token,
           refresh_token = EXCLUDED.refresh_token, token_expires_at = EXCLUDED.token_expires_at, connected_at = EXCLUDED.connected_at,
           updated_at = EXCLUDED.updated_at, mail_delta_link = EXCLUDED.mail_delta_link`,
        [row.user_id, row.ms_account_email, row.access_token, row.refresh_token, row.token_expires_at, row.connected_at, row.updated_at, row.mail_delta_link]
      );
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
