import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import { recordAuditEvent } from "./audit-log-service";
import { getEffectivePermissions } from "./permission-service";
import { CATEGORY_LABELS, NOTIFICATION_CATEGORIES, NOTIFICATION_TYPES, type NotificationType } from "./notification-catalog";

// Who gets which alert, on which channel. Two channels:
//   inApp - the bell and alerts list (web and mobile app);
//   push  - the phone pop-up (only ever on when inApp is on).
// Decided per person, most specific first:
//   1. the company switch for that alert (Settings -> Alert management):
//      off = nobody gets it; required = everyone gets it on both channels;
//   2. the person's own choice (their alert settings);
//   3. the default for their Level;
//   4. on.
// Only changes are stored, so a Level default an admin changes later still
// reaches everyone who never touched that alert themselves.

export interface Delivery {
  inApp: boolean;
  push: boolean;
}

const ALL_TYPES = Object.keys(NOTIFICATION_TYPES) as NotificationType[];

export function isNotificationType(value: string): value is NotificationType {
  return (ALL_TYPES as string[]).includes(value);
}

interface ResolveRow {
  id: string;
  enabled: boolean | null;
  mandatory: boolean | null;
  u_in_app: boolean | null;
  u_push: boolean | null;
  l_in_app: boolean | null;
  l_push: boolean | null;
}

function decide(row: ResolveRow): Delivery {
  if (row.enabled === false) return { inApp: false, push: false };
  if (row.mandatory) return { inApp: true, push: true };
  const inApp = row.u_in_app ?? row.l_in_app ?? true;
  const push = inApp && (row.u_push ?? row.l_push ?? true);
  return { inApp, push };
}

/** How one alert type reaches each of these (active) people. Inactive/unknown people are left out. */
export async function resolveDelivery(type: NotificationType, userIds: string[]): Promise<Map<string, Delivery>> {
  const result = await pool.query<ResolveRow>(
    `SELECT u.id, ts.enabled, ts.mandatory, up.in_app AS u_in_app, up.push AS u_push, ld.in_app AS l_in_app, ld.push AS l_push
     FROM users u
     LEFT JOIN notification_type_settings ts ON ts.type = $2
     LEFT JOIN user_notification_preferences up ON up.user_id = u.id AND up.type = $2
     LEFT JOIN level_notification_defaults ld ON ld.level_id = u.level_id AND ld.type = $2
     WHERE u.id = ANY($1::uuid[]) AND u.is_active = true`,
    [userIds, type]
  );
  return new Map(result.rows.map((row) => [row.id, decide(row)]));
}

// ---------------- A person's own settings ----------------

export interface PreferenceItem {
  type: NotificationType;
  category: string;
  label: string;
  description: string;
  inApp: boolean;
  push: boolean;
  /** Required by the company - can't be turned off. */
  mandatory: boolean;
  /** The person changed this one themselves (else it follows the default). */
  isCustom: boolean;
  /** What it would be without their own change. */
  defaultInApp: boolean;
  defaultPush: boolean;
}

export async function getMyPreferences(userId: string) {
  const [{ permissions }, rows] = await Promise.all([
    getEffectivePermissions(userId),
    pool.query<{ type: string; enabled: boolean | null; mandatory: boolean | null; u_in_app: boolean | null; u_push: boolean | null; l_in_app: boolean | null; l_push: boolean | null }>(
      `SELECT t.type, ts.enabled, ts.mandatory, up.in_app AS u_in_app, up.push AS u_push, ld.in_app AS l_in_app, ld.push AS l_push
       FROM unnest($2::text[]) WITH ORDINALITY AS t(type, ord)
       CROSS JOIN (SELECT level_id FROM users WHERE id = $1) me
       LEFT JOIN notification_type_settings ts ON ts.type = t.type
       LEFT JOIN user_notification_preferences up ON up.user_id = $1 AND up.type = t.type
       LEFT JOIN level_notification_defaults ld ON ld.level_id = me.level_id AND ld.type = t.type
       ORDER BY t.ord`,
      [userId, ALL_TYPES]
    ),
  ]);
  const items: PreferenceItem[] = [];
  for (const row of rows.rows) {
    const type = row.type as NotificationType;
    const meta = NOTIFICATION_TYPES[type];
    // Alerts switched off company-wide, or that can't concern this person, aren't shown.
    if (row.enabled === false) continue;
    if (!meta.appliesTo.some((p) => permissions.includes(p))) continue;
    const base = decide({ ...row, id: userId, u_in_app: null, u_push: null });
    const actual = decide({ ...row, id: userId });
    items.push({
      type,
      category: meta.category,
      label: meta.label,
      description: meta.description,
      inApp: actual.inApp,
      push: actual.push,
      mandatory: Boolean(row.mandatory),
      isCustom: !row.mandatory && row.u_in_app !== null,
      defaultInApp: base.inApp,
      defaultPush: base.push,
    });
  }
  return {
    categories: NOTIFICATION_CATEGORIES.map((key) => ({ key, label: CATEGORY_LABELS[key] })),
    items,
  };
}

export interface PreferenceChange {
  type: string;
  inApp: boolean;
  push: boolean;
}

export async function updateMyPreferences(userId: string, changes: PreferenceChange[]) {
  const current = await getMyPreferences(userId);
  const byType = new Map(current.items.map((i) => [i.type, i]));
  for (const change of changes) {
    const item = byType.get(change.type as NotificationType);
    if (!item) throw new ApiError(422, `"${change.type}" isn't an alert you can change`);
    if (item.mandatory && (!change.inApp || !change.push)) {
      throw new ApiError(422, `"${item.label}" is required by your company and can't be turned off`);
    }
  }
  for (const change of changes) {
    const item = byType.get(change.type as NotificationType)!;
    if (item.mandatory) continue;
    const push = change.inApp && change.push;
    // Back to the default = forget the personal choice, so later default
    // changes reach this person again.
    if (change.inApp === item.defaultInApp && push === item.defaultPush) {
      await pool.query("DELETE FROM user_notification_preferences WHERE user_id = $1 AND type = $2", [userId, change.type]);
    } else {
      await pool.query(
        `INSERT INTO user_notification_preferences (user_id, type, in_app, push, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (user_id, type) DO UPDATE SET in_app = EXCLUDED.in_app, push = EXCLUDED.push, updated_at = now()`,
        [userId, change.type, change.inApp, push]
      );
    }
  }
  return getMyPreferences(userId);
}

export async function resetMyPreferences(userId: string) {
  await pool.query("DELETE FROM user_notification_preferences WHERE user_id = $1", [userId]);
  return getMyPreferences(userId);
}

// ---------------- Admin: Settings -> Alert management ----------------

export async function getAdminSettings() {
  const [types, levels] = await Promise.all([
    pool.query<{ type: string; enabled: boolean; mandatory: boolean; updated_at: Date; updated_by_name: string | null }>(
      `SELECT ts.type, ts.enabled, ts.mandatory, ts.updated_at, u.name AS updated_by_name
       FROM notification_type_settings ts LEFT JOIN users u ON u.id = ts.updated_by`
    ),
    pool.query<{ id: string; name: string; people: string; customised: string }>(
      `SELECT l.id, l.name,
         (SELECT count(*) FROM users u WHERE u.level_id = l.id AND u.is_active = true) AS people,
         (SELECT count(*) FROM level_notification_defaults d WHERE d.level_id = l.id) AS customised
       FROM levels l WHERE l.archived_at IS NULL ORDER BY l.sort_order, l.name`
    ),
  ]);
  const saved = new Map(types.rows.map((r) => [r.type, r]));
  return {
    categories: NOTIFICATION_CATEGORIES.map((key) => ({ key, label: CATEGORY_LABELS[key] })),
    types: ALL_TYPES.map((type) => {
      const meta = NOTIFICATION_TYPES[type];
      const row = saved.get(type);
      return {
        type,
        category: meta.category,
        label: meta.label,
        description: meta.description,
        priority: meta.priority,
        enabled: row?.enabled ?? true,
        mandatory: row?.mandatory ?? false,
        updatedAt: row ? new Date(row.updated_at).toISOString() : null,
        updatedByName: row?.updated_by_name ?? null,
      };
    }),
    levels: levels.rows.map((l) => ({ id: l.id, name: l.name, people: Number(l.people), customisedAlerts: Number(l.customised) })),
  };
}

export async function updateTypeSetting(type: string, changes: { enabled?: boolean; mandatory?: boolean }, adminId: string) {
  if (!isNotificationType(type)) throw new ApiError(404, "Unknown alert");
  const before = (await getAdminSettings()).types.find((t) => t.type === type)!;
  const enabled = changes.enabled ?? before.enabled;
  // An alert that's off can't be required; requiring one turns it on.
  const mandatory = enabled ? (changes.mandatory ?? before.mandatory) : false;
  await pool.query(
    `INSERT INTO notification_type_settings (type, enabled, mandatory, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (type) DO UPDATE SET enabled = EXCLUDED.enabled, mandatory = EXCLUDED.mandatory, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [type, enabled, mandatory, adminId]
  );
  const describe = (e: boolean, m: boolean) => (!e ? "Off for everyone" : m ? "Required for everyone" : "On (people can change it)");
  if (before.enabled !== enabled || before.mandatory !== mandatory) {
    await recordAuditEvent({
      entityType: "notification_setting",
      entityId: null,
      entityLabel: before.label,
      action: "notification_settings_changed",
      summary: `Alert "${before.label}" changed`,
      oldValue: describe(before.enabled, before.mandatory),
      newValue: describe(enabled, mandatory),
      actorId: adminId,
    });
  }
  return (await getAdminSettings()).types.find((t) => t.type === type)!;
}

async function assertLevel(levelId: string): Promise<string> {
  const result = await pool.query<{ name: string }>("SELECT name FROM levels WHERE id = $1", [levelId]);
  if (result.rows.length === 0) throw new ApiError(404, "Level not found");
  return result.rows[0].name;
}

export async function getLevelDefaults(levelId: string) {
  await assertLevel(levelId);
  const rows = await pool.query<{ type: string; in_app: boolean; push: boolean }>(
    "SELECT type, in_app, push FROM level_notification_defaults WHERE level_id = $1",
    [levelId]
  );
  const saved = new Map(rows.rows.map((r) => [r.type, r]));
  return {
    levelId,
    items: ALL_TYPES.map((type) => {
      const row = saved.get(type);
      return { type, inApp: row?.in_app ?? true, push: row ? row.in_app && row.push : true, isCustom: Boolean(row) };
    }),
  };
}

export async function updateLevelDefaults(levelId: string, changes: PreferenceChange[], adminId: string) {
  const levelName = await assertLevel(levelId);
  for (const change of changes) {
    if (!isNotificationType(change.type)) throw new ApiError(422, `Unknown alert "${change.type}"`);
  }
  for (const change of changes) {
    const push = change.inApp && change.push;
    if (change.inApp && push) {
      // On/on is the built-in default - no row needed.
      await pool.query("DELETE FROM level_notification_defaults WHERE level_id = $1 AND type = $2", [levelId, change.type]);
    } else {
      await pool.query(
        `INSERT INTO level_notification_defaults (level_id, type, in_app, push, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (level_id, type) DO UPDATE SET in_app = EXCLUDED.in_app, push = EXCLUDED.push, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [levelId, change.type, change.inApp, push, adminId]
      );
    }
  }
  if (changes.length > 0) {
    await recordAuditEvent({
      entityType: "notification_setting",
      entityId: levelId,
      entityLabel: levelName,
      action: "notification_settings_changed",
      summary: `Default alerts changed for ${levelName}`,
      newValue: changes
        .map((c) => `${NOTIFICATION_TYPES[c.type as NotificationType].label}: ${!c.inApp ? "off" : c.push ? "bell + phone" : "bell only"}`)
        .join("; ")
        .slice(0, 255),
      actorId: adminId,
    });
  }
  return getLevelDefaults(levelId);
}
