import { Client } from "pg";
import { pool } from "../config/db";
import { env } from "../config/env";
import { ApiError } from "../utils/api-error";
import { connectedUserIds, hasStream, publishToAll, publishToUser } from "./notification-stream-service";
import { deleteStaleDevices, isPushConfigured, pushAlert, pushBadge } from "./push-service";
import { NOTIFICATION_TYPES, type NotificationCategory, type NotificationType } from "./notification-catalog";
import { resolveDelivery } from "./notification-preference-service";

// Alerts - one engine for every module. Something happens (a lead is
// assigned, leave is applied for, a call is about to start); the module calls
// notify() with WHO should know (chosen by their relationship to the record -
// owner, approver, people allowed to act - never by role name, so new roles
// work without code changes). Each person gets their own row: the bell on the
// web and the same list in the mobile app, read through the same APIs.
//
// The list of alert kinds lives in notification-catalog.ts.
export { NOTIFICATION_TYPES, NOTIFICATION_CATEGORIES, CATEGORY_LABELS } from "./notification-catalog";
export type { NotificationType, NotificationCategory } from "./notification-catalog";

export interface NewNotification {
  type: NotificationType;
  /** Who gets it. Duplicates, empty values, inactive users and the actor are dropped. */
  recipientIds: (string | null | undefined)[];
  title: string;
  body?: string | null;
  /** The record it is about - the mobile app opens that screen. */
  entityType?: "lead" | "activity" | "leave_request" | "expense_claim" | "opportunity";
  entityId?: string | null;
  /** Web page to open, e.g. /leads?leadId=... */
  link?: string | null;
  /** Who caused it (shown as "by X"); never alerted about their own action. */
  actorId?: string | null;
  /** Extra ids the apps may need (e.g. the lead behind an activity). */
  data?: Record<string, unknown>;
}

interface NotificationRow {
  id: string;
  user_id: string;
  type: string;
  category: string;
  priority: string;
  title: string;
  body: string | null;
  entity_type: string | null;
  entity_id: string | null;
  link: string | null;
  actor_id: string | null;
  actor_name: string | null;
  data: Record<string, unknown>;
  read_at: Date | null;
  created_at: Date;
  cursor_ts: string;
}

export interface PublicNotification {
  id: string;
  type: string;
  category: string;
  priority: string;
  title: string;
  body: string | null;
  entityType: string | null;
  entityId: string | null;
  link: string | null;
  actor: { id: string; name: string } | null;
  data: Record<string, unknown>;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

const SELECT = `SELECT n.*, a.name AS actor_name, n.created_at::text AS cursor_ts
  FROM notifications n LEFT JOIN users a ON a.id = n.actor_id`;

function toPublic(row: NotificationRow): PublicNotification {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    priority: row.priority,
    title: row.title,
    body: row.body,
    entityType: row.entity_type,
    entityId: row.entity_id,
    link: row.link,
    actor: row.actor_id ? { id: row.actor_id, name: row.actor_name ?? "Someone" } : null,
    data: row.data ?? {},
    isRead: row.read_at !== null,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function unreadCounts(userIds: string[]): Promise<Map<string, number>> {
  const result = await pool.query<{ user_id: string; count: string }>(
    `SELECT user_id, COUNT(*) AS count FROM notifications WHERE user_id = ANY($1::uuid[]) AND read_at IS NULL GROUP BY user_id`,
    [userIds]
  );
  const counts = new Map(userIds.map((id) => [id, 0]));
  for (const row of result.rows) counts.set(row.user_id, Number(row.count));
  return counts;
}

// ---- Live delivery across processes (Postgres LISTEN/NOTIFY) ----
// Whoever creates or reads alerts announces it on this channel; every
// backend process listens and passes it on to the open tabs it holds. So it
// doesn't matter which process (or script, or job) created the alert.
const CHANNEL = "ff_notifications";

type Signal =
  | { kind: "new"; items: { id: string; userId: string }[] }
  | { kind: "count"; userIds: string[] }
  | { kind: "data"; change: DataChange };

// "Something changed" for the open screens (live-change-middleware.ts): just
// what kind of record and which one - never its data. Each screen showing
// that kind of record reloads it through the normal APIs, which apply the
// usual permission checks.
export interface DataChange {
  topic: string;
  id?: string;
  leadId?: string;
  customerId?: string;
  opportunityId?: string;
  /** The browser tab that made the change - it already shows it. */
  origin?: string;
}

/** Tells every open screen (all backend processes) that something changed. Never throws. */
export async function announceDataChange(change: DataChange): Promise<void> {
  try {
    await pool.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ kind: "data", change })]);
  } catch (err) {
    console.error("announceDataChange failed:", err);
  }
}

// A NOTIFY payload must stay under 8000 bytes - big batches go in pieces.
async function announce(signal: Signal): Promise<void> {
  const chunks: Signal[] = [];
  if (signal.kind === "data") {
    chunks.push(signal);
  } else if (signal.kind === "new") {
    for (let i = 0; i < signal.items.length; i += 80) chunks.push({ kind: "new", items: signal.items.slice(i, i + 80) });
  } else {
    for (let i = 0; i < signal.userIds.length; i += 150) chunks.push({ kind: "count", userIds: signal.userIds.slice(i, i + 150) });
  }
  for (const chunk of chunks) await pool.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify(chunk)]);
}

// Tells every open tab (and, from Phase 2, the phone) of these people their
// new unread count - after reading on one device, the others follow.
async function publishCounts(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await announce({ kind: "count", userIds });
  void pushBadges(userIds);
}

// ---- Phone push (push-service.ts) - in the background, never holding up
// the action that caused the alert. Off when Firebase isn't configured. ----

async function pushNewAlerts(ids: string[]): Promise<void> {
  try {
    if (ids.length === 0 || !isPushConfigured()) return;
    const rows = await pool.query<NotificationRow>(`${SELECT} WHERE n.id = ANY($1::uuid[])`, [ids]);
    const counts = await unreadCounts([...new Set(rows.rows.map((r) => r.user_id))]);
    await Promise.all(rows.rows.map((row) => pushAlert(row.user_id, toPublic(row), counts.get(row.user_id) ?? 0)));
  } catch (err) {
    console.error("Push for new alerts failed:", err);
  }
}

async function pushBadges(userIds: string[]): Promise<void> {
  try {
    if (!isPushConfigured()) return;
    const counts = await unreadCounts(userIds);
    await Promise.all([...counts].map(([userId, count]) => pushBadge(userId, count)));
  } catch (err) {
    console.error("Badge push failed:", err);
  }
}

// Runs in each backend process: turns an announcement into stream events for
// the people who have a tab open on this process (nobody open = no work).
async function handleSignal(payload: string | undefined): Promise<void> {
  try {
    const signal = JSON.parse(payload ?? "") as Signal;
    if (signal.kind === "data") {
      publishToAll("data_changed", signal.change);
      return;
    }
    if (signal.kind === "new") {
      const ids = signal.items.filter((i) => hasStream(i.userId)).map((i) => i.id);
      if (ids.length === 0) return;
      const rows = await pool.query<NotificationRow>(`${SELECT} WHERE n.id = ANY($1::uuid[])`, [ids]);
      const counts = await unreadCounts([...new Set(rows.rows.map((r) => r.user_id))]);
      for (const row of rows.rows) {
        publishToUser(row.user_id, "notification", { notification: toPublic(row), unreadCount: counts.get(row.user_id) ?? 0 });
      }
    } else {
      const userIds = signal.userIds.filter(hasStream);
      if (userIds.length === 0) return;
      for (const [userId, unreadCount] of await unreadCounts(userIds)) publishToUser(userId, "unread_count", { unreadCount });
    }
  } catch (err) {
    console.error("Live notification delivery failed:", err);
  }
}

let listener: Client | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;

function scheduleListenerReconnect(): void {
  if (reconnectTimer) return;
  listener = null;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startNotificationListener();
  }, 5000);
}

/** Starts this process's listener (once, at boot). Reconnects by itself. */
export async function startNotificationListener(): Promise<void> {
  if (listener) return;
  const client = new Client({ connectionString: env.DATABASE_URL, keepAlive: true });
  listener = client;
  client.on("notification", (msg) => void handleSignal(msg.payload));
  client.on("error", (err) => {
    console.error("Notification listener lost its database connection:", err.message);
    client.end().catch(() => undefined);
    scheduleListenerReconnect();
  });
  try {
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    // Anything announced while disconnected was missed - send everyone with
    // an open tab their current count.
    const open = connectedUserIds();
    if (open.length > 0) await handleSignal(JSON.stringify({ kind: "count", userIds: open }));
  } catch (err) {
    console.error("Notification listener could not start:", err instanceof Error ? err.message : err);
    client.end().catch(() => undefined);
    scheduleListenerReconnect();
  }
}

/**
 * Creates the alert for each recipient and delivers it live. Never throws:
 * an alert failing must not fail the action that caused it (the lead is
 * still assigned, the leave still applied for) - the error is logged.
 * Call it after the action's own transaction has committed.
 */
export async function notify(input: NewNotification): Promise<void> {
  try {
    const recipients = [...new Set(input.recipientIds.filter((id): id is string => Boolean(id)))].filter(
      (id) => id !== input.actorId
    );
    if (recipients.length === 0) return;
    // Each person's settings (company switch > own choice > Level default):
    // no bell = no alert at all; push only where the phone channel is on.
    const delivery = await resolveDelivery(input.type, recipients);
    const inAppIds = recipients.filter((id) => delivery.get(id)?.inApp);
    if (inAppIds.length === 0) return;
    const meta = NOTIFICATION_TYPES[input.type];
    const inserted = await pool.query<{ id: string; user_id: string }>(
      `INSERT INTO notifications (user_id, type, category, priority, title, body, entity_type, entity_id, link, actor_id, data)
       SELECT u.id, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
       FROM users u WHERE u.id = ANY($1::uuid[]) AND u.is_active = true
       RETURNING id, user_id`,
      [
        inAppIds,
        input.type,
        meta.category,
        meta.priority,
        input.title,
        input.body ?? null,
        input.entityType ?? null,
        input.entityId ?? null,
        input.link ?? null,
        input.actorId ?? null,
        JSON.stringify(input.data ?? {}),
      ]
    );
    if (inserted.rows.length === 0) return;
    await announce({ kind: "new", items: inserted.rows.map((r) => ({ id: r.id, userId: r.user_id })) });
    void pushNewAlerts(inserted.rows.filter((r) => delivery.get(r.user_id)?.push).map((r) => r.id));
  } catch (err) {
    console.error(`notify(${input.type}) failed:`, err);
  }
}

/**
 * Marks every still-unread alert of this type about this record as read, for
 * everyone - e.g. once a waiting lead gets a field person, or a leave request
 * is decided or cancelled, the "waiting for you" alerts are no longer to-dos.
 * Never throws.
 */
export async function resolveNotifications(type: NotificationType, entityId: string): Promise<void> {
  try {
    const result = await pool.query<{ user_id: string }>(
      `UPDATE notifications SET read_at = now() WHERE entity_id = $1 AND type = $2 AND read_at IS NULL RETURNING user_id`,
      [entityId, type]
    );
    await publishCounts([...new Set(result.rows.map((r) => r.user_id))]);
  } catch (err) {
    console.error(`resolveNotifications(${type}) failed:`, err);
  }
}

// ---- The API side: each person only ever sees and changes their own. ----

export interface ListNotificationsFilters {
  status: "all" | "unread";
  category?: NotificationCategory;
  cursor?: string;
  limit: number;
}

// The cursor is the last item's exact (created_at, id) - new alerts arriving
// while someone scrolls never shift the next page (an offset would).
function decodeCursor(cursor: string): { ts: string; id: string } {
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    const validTs = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/.test(ts ?? "");
    if (!validTs || !/^[0-9a-f-]{36}$/i.test(id ?? "")) throw new Error();
    return { ts, id };
  } catch {
    throw new ApiError(422, "Invalid cursor");
  }
}

const encodeCursor = (row: NotificationRow) => Buffer.from(`${row.cursor_ts}|${row.id}`, "utf8").toString("base64url");

export async function listNotifications(userId: string, filters: ListNotificationsFilters) {
  const params: unknown[] = [userId];
  const where = ["n.user_id = $1"];
  if (filters.status === "unread") where.push("n.read_at IS NULL");
  if (filters.category) {
    params.push(filters.category);
    where.push(`n.category = $${params.length}`);
  }
  if (filters.cursor) {
    const { ts, id } = decodeCursor(filters.cursor);
    params.push(ts, id);
    where.push(`(n.created_at, n.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(filters.limit + 1);
  const [result, counts] = await Promise.all([
    pool.query<NotificationRow>(
      `${SELECT} WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC, n.id DESC LIMIT $${params.length}`,
      params
    ),
    unreadCounts([userId]),
  ]);
  const hasMore = result.rows.length > filters.limit;
  const rows = hasMore ? result.rows.slice(0, filters.limit) : result.rows;
  return {
    items: rows.map(toPublic),
    nextCursor: hasMore ? encodeCursor(rows[rows.length - 1]) : null,
    unreadCount: counts.get(userId) ?? 0,
  };
}

export async function getUnreadCount(userId: string): Promise<number> {
  return (await unreadCounts([userId])).get(userId) ?? 0;
}

export async function setRead(userId: string, notificationId: string, read: boolean) {
  const result = await pool.query<{ id: string }>(
    `UPDATE notifications SET read_at = ${read ? "COALESCE(read_at, now())" : "NULL"} WHERE id = $1 AND user_id = $2 RETURNING id`,
    [notificationId, userId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Notification not found");
  const row = (await pool.query<NotificationRow>(`${SELECT} WHERE n.id = $1`, [notificationId])).rows[0];
  const unreadCount = await getUnreadCount(userId);
  await publishCounts([userId]);
  return { notification: toPublic(row), unreadCount };
}

export async function markAllRead(userId: string, category?: NotificationCategory) {
  const params: unknown[] = [userId];
  let filter = "";
  if (category) {
    params.push(category);
    filter = " AND category = $2";
  }
  const result = await pool.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL${filter}`, params);
  const unreadCount = await getUnreadCount(userId);
  await publishCounts([userId]);
  return { updated: result.rowCount ?? 0, unreadCount };
}

export async function deleteNotification(userId: string, notificationId: string) {
  const result = await pool.query(`DELETE FROM notifications WHERE id = $1 AND user_id = $2`, [notificationId, userId]);
  if ((result.rowCount ?? 0) === 0) throw new ApiError(404, "Notification not found");
  const unreadCount = await getUnreadCount(userId);
  await publishCounts([userId]);
  return { unreadCount };
}

// Alerts are a feed, not a record - History keeps the real trail. Anything
// older than 90 days is removed once an hour.
const RETENTION_DAYS = 90;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

async function deleteOldNotifications(): Promise<void> {
  try {
    await pool.query(`DELETE FROM notifications WHERE created_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
    await deleteStaleDevices();
  } catch (err) {
    console.error("Old notification cleanup failed:", err);
  }
}

export function startNotificationCleanupScheduler(): void {
  void deleteOldNotifications();
  setInterval(() => void deleteOldNotifications(), CLEANUP_INTERVAL_MS).unref();
}

/** Every still-unread alert about this record, for everyone - it was archived. Never throws. */
export async function resolveAllNotificationsFor(entityId: string): Promise<void> {
  try {
    const result = await pool.query<{ user_id: string }>(
      `UPDATE notifications SET read_at = now() WHERE entity_id = $1 AND read_at IS NULL RETURNING user_id`,
      [entityId]
    );
    await publishCounts([...new Set(result.rows.map((r) => r.user_id))]);
  } catch (err) {
    console.error("resolveAllNotificationsFor failed:", err);
  }
}
