import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import compression from "compression";
import { env } from "./config/env";
import { pool } from "./config/db";
import { createTables } from "./models/model";
import routes from "./routes/routes";
import { errorHandler, notFoundHandler } from "./middleware/error-middleware";
import { announceDataChanges } from "./middleware/live-change-middleware";
import { startMailSyncScheduler } from "./services/microsoft-mail-sync-service";
import { startActivityReminderScheduler } from "./services/activity-reminder-service";
import { startNotificationCleanupScheduler, startNotificationListener } from "./services/notification-service";
import { isPushConfigured } from "./services/push-service";
import { startAlertEscalationScheduler } from "./services/alert-escalation-service";
import { startHelpdeskSyncScheduler } from "./services/frappe-helpdesk-service";
import { startScheduledTransferScheduler } from "./services/scheduled-transfer-service";

async function start(): Promise<void> {
  await pool.query("SELECT 1");
  console.log("Database connection established.");

  await createTables();

  const app = express();

  // nginx on the same machine terminates HTTPS and forwards to this
  // process - without this, every request looks like it came from
  // 127.0.0.1 (all users share one rate-limit bucket) and req.protocol
  // reads "http" (breaking the SSO redirect URL). "loopback" only trusts
  // X-Forwarded-* when the connection itself comes from localhost, so a
  // client talking to this port directly still can't spoof its own IP.
  app.set("trust proxy", "loopback");

  // CORS is driven entirely by CORS_ALLOWED_ORIGINS in .env for every route
  // except the public website-lead-capture endpoint, which by definition is
  // called from an arbitrary client website's own domain we can't know in
  // advance - that one gets a permissive, credential-less origin instead.
  // This has to be decided here, at the one global `cors()` call: a `cors()`
  // applied again on that route's own sub-router never actually runs for
  // preflight (OPTIONS) requests, because this app-level instance already
  // intercepts and terminates them first, using its own restrictive origin
  // list, before the request reaches any router further down the chain -
  // confirmed by testing (curl showed the preflight response had no
  // Access-Control-Allow-Origin header at all when a route-level `cors()`
  // was relied on instead).
  app.use(
    cors((req, callback) => {
      const isPublicWebsiteLead = req.path.startsWith("/api/public/website-leads");
      callback(null, isPublicWebsiteLead ? { origin: true, credentials: false } : { origin: env.CORS_ALLOWED_ORIGINS, credentials: true });
    })
  );

  // Default express.json() limit is 100kb - fine for every other route, but
  // the bulk lead import sends its whole sheet as one JSON request (see
  // bulkImportLeads's own MAX_BULK_IMPORT_ROWS = 5000), and a real multi-
  // hundred-row sheet routinely exceeds 100kb on its own. 10mb comfortably
  // covers 5,000 rows even with long free-text fields (notes, addresses).
  // Bulk import parses its own (up to 10mb) body inside its route, only
  // AFTER login + permission checks - parsing 10mb for an anonymous caller
  // first would let anyone tie up the server. Login gets a tiny limit (it
  // only ever carries an email + password); everything else, including the
  // public QR/website/SSO/webhook endpoints, is capped at 1mb.
  const loginJson = express.json({ limit: "10kb" });
  const defaultJson = express.json({ limit: "1mb" });
  app.use((req, res, next) => {
    if (req.path === "/api/leads/bulk-import") return next();
    return (req.path === "/api/auth/login" ? loginJson : defaultJson)(req, res, next);
  });
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  // gzip every JSON response - a page of leads is ~36 KB raw, a few KB zipped.
  app.use(compression());

  // Every successful change tells the open screens to refresh (live updates).
  app.use("/api", announceDataChanges);
  app.use("/api", routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  app.listen(env.PORT, () => {
    console.log(`FieldForce API listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  startMailSyncScheduler();
  startActivityReminderScheduler();
  startNotificationCleanupScheduler();
  // Follow-ups for stuck things + the 9 AM morning summary.
  startAlertEscalationScheduler();
  // Passes new alerts / read changes on to this process's open browser tabs.
  void startNotificationListener();
  // Says at boot whether phone push is on (and loads the Firebase key once).
  isPushConfigured();
  // Keeps Frappe Helpdesk agents/customers in step with FieldForce.
  startHelpdeskSyncScheduler();
  startScheduledTransferScheduler();
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
