import { Router } from "express";
import { z } from "zod";
import { routeController } from "../controllers/routeController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";
import { alertService } from "../services/alertService";
import { auditLogService } from "../services/auditLogService";
import { deliveryGroupService } from "../services/deliveryGroupService";
import { dispatchService } from "../services/dispatchService";
import { AlertSeverity, AlertStatus, DeliverySlot, DispatchStatus } from "../models/domain";

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
const groupTypeSchema = z.enum([
  "apartment",
  "gated_community",
  "residential_block",
  "villa",
  "street",
  "office",
  "farm",
  "other",
]);

/* ---------- /api/delivery-groups ---------- */
export const deliveryGroupRoutes = Router();
deliveryGroupRoutes.use(authenticate);

deliveryGroupRoutes.get("/", requireRole("admin", "delivery-agent"), async (req, res, next) => {
  try {
    res.json({ data: await deliveryGroupService.list(req.query.includeInactive === "true") });
  } catch (error) {
    next(error);
  }
});

deliveryGroupRoutes.post(
  "/",
  requireRole("admin"),
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(140),
      type: groupTypeSchema,
      locality: z.string().trim().min(1).max(140),
      postalCode: z.string().trim().max(20).nullable().optional(),
      latitude: z.string().trim().max(32).nullable().optional(),
      longitude: z.string().trim().max(32).nullable().optional(),
      deliveryInstructions: z.string().trim().max(400).nullable().optional(),
      estimatedServiceTimeMin: z.number().min(0.5).max(120).optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const group = await deliveryGroupService.create(req.body);
      void auditLogService.record({
        action: "delivery_group.create",
        entityType: "delivery_group",
        entityId: group.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Created delivery group "${group.name}" (${group.type})`,
      });
      res.status(201).json({ data: group });
    } catch (error) {
      next(error);
    }
  },
);

deliveryGroupRoutes.patch(
  "/:groupId",
  requireRole("admin"),
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(140).optional(),
      type: groupTypeSchema.optional(),
      locality: z.string().trim().min(1).max(140).optional(),
      postalCode: z.string().trim().max(20).nullable().optional(),
      latitude: z.string().trim().max(32).nullable().optional(),
      longitude: z.string().trim().max(32).nullable().optional(),
      deliveryInstructions: z.string().trim().max(400).nullable().optional(),
      estimatedServiceTimeMin: z.number().min(0.5).max(120).optional(),
      isActive: z.boolean().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const group = await deliveryGroupService.update(String(req.params.groupId), req.body);
      res.json({ data: group });
    } catch (error) {
      next(error);
    }
  },
);

deliveryGroupRoutes.post(
  "/:groupId/members",
  requireRole("admin"),
  validate({
    body: z.object({
      remove: z.boolean().optional(),
      members: z.array(z.object({ userId: z.string().min(1), addressId: z.string().min(1) })).min(1).max(200),
    }),
  }),
  async (req, res, next) => {
    try {
      const groupId = req.body.remove ? null : String(req.params.groupId);
      const result = await deliveryGroupService.assignMembers({ groupId, members: req.body.members });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
);

/* ---------- /api/dispatches ---------- */
export const dispatchRoutes = Router();
dispatchRoutes.use(authenticate);

dispatchRoutes.get("/", requireRole("admin", "delivery-agent"), async (req, res, next) => {
  try {
    const slot =
      req.query.slot === "morning" || req.query.slot === "evening"
        ? (req.query.slot as DeliverySlot)
        : undefined;
    res.json({
      data: await dispatchService.list({
        date: typeof req.query.date === "string" ? req.query.date : undefined,
        slot,
        routeId: typeof req.query.routeId === "string" ? req.query.routeId : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

dispatchRoutes.post(
  "/generate",
  requireRole("admin"),
  validate({
    body: z.object({
      date: z.string().regex(dateRegex),
      slot: z.enum(["morning", "evening"]),
      routeId: z.string().min(1),
    }),
  }),
  routeController.generateDispatch,
);

dispatchRoutes.patch(
  "/:dispatchId/status",
  requireRole("admin"),
  validate({
    body: z.object({
      status: z.enum(["draft", "preparing", "ready", "dispatched", "in_progress", "completed", "reconciled"]),
      note: z.string().trim().max(300).optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const updated = await dispatchService.updateStatus({
        dispatchId: String(req.params.dispatchId),
        nextStatus: req.body.status as DispatchStatus,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        note: req.body.note,
      });
      void auditLogService.record({
        action: `dispatch.${req.body.status}`,
        entityType: "dispatch",
        entityId: updated.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Dispatch ${updated.routeCode} (${updated.date} ${updated.slot}) → ${req.body.status}`,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

dispatchRoutes.post(
  "/:dispatchId/amend",
  requireRole("admin"),
  validate({
    body: z.object({
      note: z.string().trim().min(1).max(300),
      orderId: z.string().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const updated = await dispatchService.amend({
        dispatchId: String(req.params.dispatchId),
        note: req.body.note,
        orderId: req.body.orderId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

/* ---------- /api/alerts ---------- */
export const alertRoutes = Router();
alertRoutes.use(authenticate, requireRole("admin"));

alertRoutes.get("/", async (req, res, next) => {
  try {
    const items = await alertService.list({
      status:
        req.query.status === "open" || req.query.status === "acknowledged" || req.query.status === "resolved"
          ? (req.query.status as AlertStatus)
          : undefined,
      severity:
        req.query.severity === "info" || req.query.severity === "warning" || req.query.severity === "critical"
          ? (req.query.severity as AlertSeverity)
          : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    });
    const counts = await alertService.countOpen();
    res.json({ data: { items, counts } });
  } catch (error) {
    next(error);
  }
});

alertRoutes.patch("/:alertId/read", async (req, res, next) => {
  try {
    res.json({ data: await alertService.markRead(String(req.params.alertId), req.auth!.uid) });
  } catch (error) {
    next(error);
  }
});

alertRoutes.patch("/:alertId/acknowledge", async (req, res, next) => {
  try {
    res.json({ data: await alertService.acknowledge(String(req.params.alertId), req.auth!.uid) });
  } catch (error) {
    next(error);
  }
});

alertRoutes.patch("/:alertId/resolve", async (req, res, next) => {
  try {
    res.json({ data: await alertService.resolve(String(req.params.alertId), req.auth!.uid) });
  } catch (error) {
    next(error);
  }
});
