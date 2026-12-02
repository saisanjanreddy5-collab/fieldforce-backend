import { readFileSync } from "fs";
import { cert, initializeApp } from "firebase-admin/app";
import { getMessaging, type BatchResponse, type MulticastMessage } from "firebase-admin/messaging";
import { pool } from "../config/db";
import { env } from "../config/env";
import { ApiError } from "../utils/api-error";
import type { PublicNotification } from "./notification-service";

// Phone push alerts through Firebase Cloud Messaging (Android and iPhone).
// The Flutter app registers its Firebase token here after login; every alert
// created by notification-service.ts is then also pushed to that person's
// phones, so it pops up even when the app is closed. Without a configured
// Firebase key (FIREBASE_SERVICE_ACCOUNT_FILE) push is simply off - the web
// bell and the alerts list work the same.

export interface PushSender {
  sendEachForMulticast(message: MulticastMessage): Promise<BatchResponse>;
}

// undefined = not set up yet; null = push is off (no key, or a bad key).
let sender: PushSender | null | undefined;

function getSender(): PushSender | null {
  if (sender !== undefined) return sender;
  sender = null;
  const file = env.FIREBASE_SERVICE_ACCOUNT_FILE;
  if (!file) {
    console.log("Phone push alerts off - FIREBASE_SERVICE_ACCOUNT_FILE is not set (web alerts work as normal).");
    return sender;
  }
  try {
    const key = JSON.parse(readFileSync(file, "utf8"));
    const app = initializeApp({ credential: cert(key), projectId: key.project_id }, "fieldforce-push");
    sender = getMessaging(app);
    console.log(`Phone push alerts on (Firebase project ${key.project_id}).`);
  } catch (err) {
    console.error(`Phone push alerts OFF - FIREBASE_SERVICE_ACCOUNT_FILE could not be used: ${err instanceof Error ? err.message : err}`);
  }
  return sender;
}

export function isPushConfigured(): boolean {
  return getSender() !== null;
}

/** Tests swap in a fake Firebase; null turns push off. */
export function setPushSenderForTests(fake: PushSender | null | undefined): void {
  sender = fake;
}

// ---------------- Phones ----------------

const MAX_DEVICES_PER_PERSON = 10;

interface DeviceRow {
  id: string;
  platform: string;
  app_version: string | null;
  device_name: string | null;
  last_seen_at: Date;
  last_push_at: Date | null;
  last_error: string | null;
  created_at: Date;
}

const toPublicDevice = (d: DeviceRow) => ({
  id: d.id,
  platform: d.platform,
  appVersion: d.app_version,
  deviceName: d.device_name,
  lastSeenAt: new Date(d.last_seen_at).toISOString(),
  lastPushAt: d.last_push_at ? new Date(d.last_push_at).toISOString() : null,
  lastError: d.last_error,
  registeredAt: new Date(d.created_at).toISOString(),
});

export interface RegisterDeviceInput {
  token: string;
  platform: "android" | "ios";
  appVersion?: string;
  deviceName?: string;
}

/**
 * Saves this phone's token for the signed-in person. Safe to call on every
 * app start: the same token just updates. A token that belonged to someone
 * else (another login on the same phone) moves to this person.
 */
export async function registerDevice(userId: string, input: RegisterDeviceInput) {
  const result = await pool.query<DeviceRow>(
    `INSERT INTO user_devices (user_id, token, platform, app_version, device_name, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (token) DO UPDATE SET
       user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, app_version = EXCLUDED.app_version,
       device_name = EXCLUDED.device_name, last_seen_at = now(), last_error = NULL, failure_count = 0
     RETURNING id, platform, app_version, device_name, last_seen_at, last_push_at, last_error, created_at`,
    [userId, input.token, input.platform, input.appVersion ?? null, input.deviceName ?? null]
  );
  // Old installs nobody removed (app deleted, phone changed) - keep the newest few.
  await pool.query(
    `DELETE FROM user_devices WHERE user_id = $1 AND id NOT IN (
       SELECT id FROM user_devices WHERE user_id = $1 ORDER BY last_seen_at DESC LIMIT $2)`,
    [userId, MAX_DEVICES_PER_PERSON]
  );
  return toPublicDevice(result.rows[0]);
}

/** Logout on the phone: stop pushing to it. Fine to call twice. */
export async function unregisterDevice(userId: string, token: string): Promise<{ removed: boolean }> {
  const result = await pool.query("DELETE FROM user_devices WHERE token = $1 AND user_id = $2", [token, userId]);
  return { removed: (result.rowCount ?? 0) > 0 };
}

export async function listDevices(userId: string) {
  const result = await pool.query<DeviceRow>(
    `SELECT id, platform, app_version, device_name, last_seen_at, last_push_at, last_error, created_at
     FROM user_devices WHERE user_id = $1 ORDER BY last_seen_at DESC`,
    [userId]
  );
  return result.rows.map(toPublicDevice);
}

// ---------------- Sending ----------------

// Firebase says these tokens will never work again - the app was removed,
// its data cleared, or the token replaced.
const DEAD_TOKEN_CODES = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);

async function tokensFor(userId: string): Promise<string[]> {
  const result = await pool.query<{ token: string }>("SELECT token FROM user_devices WHERE user_id = $1", [userId]);
  return result.rows.map((r) => r.token);
}

// Records each phone's result: dead tokens are deleted, others remember
// their last success or error (shown in GET /notifications/devices).
async function recordResults(tokens: string[], response: BatchResponse) {
  const results = response.responses.map((r, i) => ({ token: tokens[i], ok: r.success, code: r.error?.code, message: r.error?.message }));
  const dead = results.filter((r) => !r.ok && r.code && DEAD_TOKEN_CODES.has(r.code)).map((r) => r.token);
  const ok = results.filter((r) => r.ok).map((r) => r.token);
  if (dead.length) await pool.query("DELETE FROM user_devices WHERE token = ANY($1::text[])", [dead]);
  if (ok.length) await pool.query("UPDATE user_devices SET last_push_at = now(), last_error = NULL, failure_count = 0 WHERE token = ANY($1::text[])", [ok]);
  for (const r of results.filter((x) => !x.ok && !(x.code && DEAD_TOKEN_CODES.has(x.code)))) {
    await pool.query("UPDATE user_devices SET last_error = $2, failure_count = failure_count + 1 WHERE token = $1", [
      r.token,
      `${r.code ?? "error"}: ${r.message ?? ""}`.slice(0, 500),
    ]);
  }
  return results;
}

// Firebase "data" values must all be strings.
function dataFor(n: PublicNotification, unreadCount: number): Record<string, string> {
  return {
    kind: "alert",
    notificationId: n.id,
    type: n.type,
    category: n.category,
    priority: n.priority,
    entityType: n.entityType ?? "",
    entityId: n.entityId ?? "",
    link: n.link ?? "",
    unreadCount: String(unreadCount),
    // The alert's own extra ids (e.g. leadId behind an activity), as JSON.
    extra: JSON.stringify(n.data ?? {}),
  };
}

// Android shows alerts on these channels - the app must create both (see
// the Postman "Notifications (alerts)" folder). Time-sensitive ones (a call
// in 15 minutes, a lead waiting) use the louder channel.
export const ANDROID_CHANNELS = { normal: "fieldforce_alerts", high: "fieldforce_urgent" } as const;

/** Pushes one stored alert to every phone of its owner. Never throws. */
export async function pushAlert(userId: string, n: PublicNotification, unreadCount: number): Promise<void> {
  try {
    const firebase = getSender();
    if (!firebase) return;
    const tokens = await tokensFor(userId);
    if (tokens.length === 0) return;
    const urgent = n.priority === "high";
    // A reminder is useless an hour late; anything else may wait up to a week
    // for a phone that is off.
    const ttlMs = n.type === "activity_reminder" ? 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    const response = await firebase.sendEachForMulticast({
      tokens,
      notification: { title: n.title, body: n.body ?? undefined },
      data: dataFor(n, unreadCount),
      android: {
        priority: "high",
        ttl: ttlMs,
        notification: {
          channelId: urgent ? ANDROID_CHANNELS.high : ANDROID_CHANNELS.normal,
          tag: n.id,
          notificationCount: unreadCount,
        },
      },
      apns: {
        headers: { "apns-priority": "10", "apns-expiration": String(Math.floor((Date.now() + ttlMs) / 1000)) },
        payload: { aps: { badge: unreadCount, sound: "default", threadId: n.category } },
      },
    });
    await recordResults(tokens, response);
  } catch (err) {
    console.error(`Push for alert ${n.id} failed:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Keeps the phone's app-icon badge right after alerts are read elsewhere
 * (on the web, or another phone): a silent message with the new count -
 * nothing pops up. Never throws.
 */
export async function pushBadge(userId: string, unreadCount: number): Promise<void> {
  try {
    const firebase = getSender();
    if (!firebase) return;
    const tokens = await tokensFor(userId);
    if (tokens.length === 0) return;
    const response = await firebase.sendEachForMulticast({
      tokens,
      data: { kind: "unread_count", unreadCount: String(unreadCount) },
      android: { priority: "normal", ttl: 24 * 60 * 60 * 1000 },
      apns: { headers: { "apns-priority": "5" }, payload: { aps: { badge: unreadCount } } },
    });
    await recordResults(tokens, response);
  } catch (err) {
    console.error("Badge push failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * "Send me a test push" for setting up the app: a sample alert to every
 * phone of the signed-in person (not saved in their alerts list), with each
 * phone's result.
 */
export async function sendTestPush(userId: string) {
  const firebase = getSender();
  if (!firebase) throw new ApiError(503, "Phone push isn't set up on this server yet (FIREBASE_SERVICE_ACCOUNT_FILE)");
  const devices = await pool.query<{ token: string; platform: string; device_name: string | null }>(
    "SELECT token, platform, device_name FROM user_devices WHERE user_id = $1 ORDER BY last_seen_at DESC",
    [userId]
  );
  if (devices.rows.length === 0) throw new ApiError(422, "No phone is registered for you yet - log in on the app first");
  const tokens = devices.rows.map((d) => d.token);
  const response = await firebase.sendEachForMulticast({
    tokens,
    notification: { title: "Test alert", body: "Push alerts are working on this phone." },
    data: { kind: "test" },
    android: { priority: "high", notification: { channelId: ANDROID_CHANNELS.normal } },
    apns: { headers: { "apns-priority": "10" }, payload: { aps: { sound: "default" } } },
  });
  const results = await recordResults(tokens, response);
  return {
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    devices: results.map((r, i) => ({
      platform: devices.rows[i].platform,
      deviceName: devices.rows[i].device_name,
      ok: r.ok,
      error: r.ok ? null : `${r.code ?? "error"}: ${r.message ?? ""}`,
      removed: !r.ok && Boolean(r.code && DEAD_TOKEN_CODES.has(r.code)),
    })),
  };
}

/** Phones not seen for 60 days (app uninstalled, phone lost) - part of the hourly cleanup. */
export async function deleteStaleDevices(): Promise<void> {
  await pool.query("DELETE FROM user_devices WHERE last_seen_at < now() - interval '60 days'");
}

/** Remove one of my phones from the web settings page (it only knows the id, never the token). */
export async function unregisterDeviceById(userId: string, deviceId: string): Promise<{ removed: boolean }> {
  const result = await pool.query("DELETE FROM user_devices WHERE id = $1 AND user_id = $2", [deviceId, userId]);
  if ((result.rowCount ?? 0) === 0) throw new ApiError(404, "Phone not found");
  return { removed: true };
}
