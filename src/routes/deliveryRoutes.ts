import { Router } from "express";
import { z } from "zod";
import { deliveryController } from "../controllers/deliveryController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

router.use(authenticate, requireRole("admin", "delivery-agent"));

router.get(
  "/stats",
  validate({
    query: z.object({
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
    }),
  }),
  deliveryController.getStats,
);

router.get(
  "/packing-summary",
  validate({
    query: z.object({
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
      routeId: z.string().trim().max(128).optional(),
    }),
  }),
  deliveryController.getPackingSummary,
);

router.get(
  "/",
  validate({
    query: z.object({
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
      status: z.enum(["all", "pending", "delivered", "skipped"]).default("all"),
      limit: z.coerce.number().int().positive().max(30).default(30),
      cursor: z.string().optional(),
      agentId: z.string().trim().max(128).optional(),
      routeId: z.string().trim().max(128).optional(),
    }),
  }),
  deliveryController.list,
);

router.post(
  "/assign-agent",
  requireRole("admin"),
  validate({
    body: z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(30),
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
      agentId: z.string().min(1).max(128).nullable(),
    }),
  }),
  deliveryController.assignAgent,
);

router.post(
  "/batch",
  validate({
    body: z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(30),
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
      outcome: z.enum(["delivered", "skipped"]),
      skipReason: z.string().nullable().optional(),
    }),
  }),
  deliveryController.batchUpdate,
);

router.post(
  "/batch/restore",
  validate({
    body: z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(30),
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
    }),
  }),
  deliveryController.batchRestore,
);

router.post(
  "/batch/undo-delivered",
  validate({
    body: z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(30),
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
    }),
  }),
  deliveryController.batchUndoDelivered,
);

export default router;
