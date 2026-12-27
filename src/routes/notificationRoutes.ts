import { Router } from "express";
import { notificationController } from "../controllers/notificationController";
import { authenticate } from "../middleware/auth";
import { requireUserProfile } from "../middleware/requireRole";

const router = Router();

router.use(authenticate, requireUserProfile);

router.get("/", notificationController.list);
router.get("/unread-count", notificationController.unreadCount);
router.patch("/:notificationId/read", notificationController.markRead);
router.patch("/read-all", notificationController.markAllRead);

export default router;
