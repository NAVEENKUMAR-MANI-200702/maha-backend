import { Router } from "express";
import { z } from "zod";
import { paymentController } from "../controllers/paymentController";
import { authenticate } from "../middleware/auth";
import { requireRole, requireSelfOrAdmin } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

router.get("/", authenticate, requireRole("admin"), paymentController.listAll);

router.get(
  "/user/:userId",
  authenticate,
  requireSelfOrAdmin("userId"),
  paymentController.listByUser,
);

router.post(
  "/:paymentId/mark-paid",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      orderId: z.string().min(1),
      userId: z.string().min(1),
      method: z.enum(["cash", "upi", "bank", "card", "cod", "other"]).optional(),
      referenceNote: z.string().trim().max(300).optional(),
    }),
  }),
  paymentController.markAsPaid,
);

router.post(
  "/:paymentId/undo",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      orderId: z.string().min(1),
      userId: z.string().min(1),
    }),
  }),
  paymentController.undoPayment,
);

export default router;
