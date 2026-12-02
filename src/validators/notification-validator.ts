import { z } from "zod";
import { NOTIFICATION_CATEGORIES } from "../services/notification-service";

export const listNotificationsQuerySchema = z.object({
  status: z.enum(["all", "unread"]).default("all"),
  category: z.enum(NOTIFICATION_CATEGORIES).optional(),
  // Opaque - the nextCursor from the previous page.
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

// The body is optional - no body = mark everything read.
export const markAllReadSchema = z
  .object({
    category: z.enum(NOTIFICATION_CATEGORIES).optional(),
  })
  .default({});

// A phone's Firebase token (from the Flutter app's FirebaseMessaging.getToken()).
export const registerDeviceSchema = z.object({
  token: z.string().trim().min(20).max(4096),
  platform: z.enum(["android", "ios"]),
  appVersion: z.string().trim().max(40).optional(),
  deviceName: z.string().trim().max(120).optional(),
});

// One alert's channels: inApp = bell / alerts list, push = phone pop-up.
const preferenceItem = z.object({
  type: z.string().min(1).max(60),
  inApp: z.boolean(),
  push: z.boolean(),
});

export const updatePreferencesSchema = z.object({
  items: z.array(preferenceItem).min(1).max(100),
});

export const updateTypeSettingSchema = z
  .object({
    enabled: z.boolean().optional(),
    mandatory: z.boolean().optional(),
  })
  .refine((v) => v.enabled !== undefined || v.mandatory !== undefined, { message: "Send enabled and/or mandatory" });
