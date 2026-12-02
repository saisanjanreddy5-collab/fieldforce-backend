import { Router } from "express";
import * as notificationController from "../../controllers/notification-controller";
import { requireAuth } from "../../middleware/auth-middleware";
import { requireActiveAccount } from "../../middleware/permission-middleware";
import { validateBody, validateQuery } from "../../middleware/validate-middleware";
import {
  listNotificationsQuerySchema,
  markAllReadSchema,
  registerDeviceSchema,
  updatePreferencesSchema,
} from "../../validators/notification-validator";

const router = Router();

// Everyone's own alerts - the same "just logged in" rule as their own profile
// (GET /auth/me, PATCH /users/me): every role, present and future, has a bell.
// Each person only ever reads or changes their own rows (enforced in the
// service by user_id). Used by the web app and the mobile app alike.
router.use(requireAuth, requireActiveAccount);

// Phones that get push alerts (the mobile app): register after login and
// whenever Firebase issues a new token; remove at logout.
router.get("/devices", notificationController.listDevices);
router.post("/devices", validateBody(registerDeviceSchema), notificationController.registerDevice);
router.post("/devices/test", notificationController.testPush);
router.delete("/devices/by-id/:id", notificationController.unregisterDeviceById);
router.delete("/devices/:token", notificationController.unregisterDevice);

// Their own alert settings: which alerts, on the bell and/or the phone.
router.get("/preferences", notificationController.getPreferences);
router.put("/preferences", validateBody(updatePreferencesSchema), notificationController.updatePreferences);
router.delete("/preferences", notificationController.resetPreferences);

router.get("/", validateQuery(listNotificationsQuerySchema), notificationController.list);
router.get("/unread-count", notificationController.unreadCount);
router.get("/stream", notificationController.stream);
router.post("/read-all", validateBody(markAllReadSchema), notificationController.markAllRead);
router.post("/:id/read", notificationController.markRead);
router.post("/:id/unread", notificationController.markUnread);
router.delete("/:id", notificationController.remove);

export default router;
