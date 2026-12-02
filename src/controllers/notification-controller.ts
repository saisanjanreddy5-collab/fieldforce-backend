import { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/response";
import * as notificationService from "../services/notification-service";
import * as pushService from "../services/push-service";
import * as preferenceService from "../services/notification-preference-service";
import { addStream, openEventStream, removeStream, writeEvent } from "../services/notification-stream-service";

export const list = asyncHandler(async (req: Request, res: Response) => {
  const query = req.validatedQuery as unknown as notificationService.ListNotificationsFilters;
  sendSuccess(res, await notificationService.listNotifications(req.user!.id, query));
});

export const unreadCount = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, { unreadCount: await notificationService.getUnreadCount(req.user!.id) });
});

export const markRead = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await notificationService.setRead(req.user!.id, String(req.params.id), true));
});

export const markUnread = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await notificationService.setRead(req.user!.id, String(req.params.id), false));
});

export const markAllRead = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await notificationService.markAllRead(req.user!.id, req.body.category), "All marked as read");
});

export const remove = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await notificationService.deleteNotification(req.user!.id, String(req.params.id)), "Notification removed");
});

// The live stream for the web bell (Server-Sent Events). Opens with the
// current unread count, then sends "notification" (a new alert) and
// "unread_count" (read on another tab/device) events as they happen.
// Closed by the server when the access token runs out, so a deactivated or
// logged-out account stops receiving; the browser reconnects with a fresh
// token.
export const stream = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const token = (req.headers.authorization ?? "").slice("Bearer ".length);
  const exp = (jwt.decode(token) as { exp?: number } | null)?.exp;
  const unread = await notificationService.getUnreadCount(userId);

  openEventStream(res);
  writeEvent(res, "ready", { unreadCount: unread });
  addStream(userId, res);

  const expiresInMs = exp ? Math.max(exp * 1000 - Date.now(), 1000) : 15 * 60 * 1000;
  const expiry = setTimeout(() => res.end(), expiresInMs);
  req.on("close", () => {
    clearTimeout(expiry);
    removeStream(userId, res);
  });
});

// ---- Phones (push alerts) ----

export const listDevices = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await pushService.listDevices(req.user!.id));
});

export const registerDevice = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await pushService.registerDevice(req.user!.id, req.body), "Phone registered for push alerts", 201);
});

export const unregisterDevice = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await pushService.unregisterDevice(req.user!.id, String(req.params.token)), "Phone removed from push alerts");
});

export const testPush = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await pushService.sendTestPush(req.user!.id));
});

// ---- A person's own alert settings ----

export const getPreferences = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.getMyPreferences(req.user!.id));
});

export const updatePreferences = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.updateMyPreferences(req.user!.id, req.body.items), "Alert settings saved");
});

export const resetPreferences = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.resetMyPreferences(req.user!.id), "Alert settings reset to the defaults");
});

// ---- Admin: Settings -> Alert management ----

export const getAdminSettings = asyncHandler(async (_req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.getAdminSettings());
});

export const updateTypeSetting = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.updateTypeSetting(String(req.params.type), req.body, req.user!.id), "Alert updated");
});

export const getLevelDefaults = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.getLevelDefaults(String(req.params.levelId)));
});

export const updateLevelDefaults = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await preferenceService.updateLevelDefaults(String(req.params.levelId), req.body.items, req.user!.id), "Level defaults saved");
});

export const unregisterDeviceById = asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await pushService.unregisterDeviceById(req.user!.id, String(req.params.id)), "Phone removed from push alerts");
});
