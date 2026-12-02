import { Router } from "express";
import * as notificationController from "../../controllers/notification-controller";
import { requireAuth } from "../../middleware/auth-middleware";
import { requirePermission } from "../../middleware/permission-middleware";
import { validateBody } from "../../middleware/validate-middleware";
import { updatePreferencesSchema, updateTypeSettingSchema } from "../../validators/notification-validator";

// Settings -> Alert management: the company-wide switch for each alert (off /
// on / required for everyone) and the default alerts for each Level.
const router = Router();

router.use(requireAuth, requirePermission("notification_settings.manage"));

router.get("/", notificationController.getAdminSettings);
router.patch("/types/:type", validateBody(updateTypeSettingSchema), notificationController.updateTypeSetting);
router.get("/levels/:levelId", notificationController.getLevelDefaults);
router.put("/levels/:levelId", validateBody(updatePreferencesSchema), notificationController.updateLevelDefaults);

export default router;
