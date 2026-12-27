import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";
import { auditLogService } from "../services/auditLogService";
import { operationsService } from "../services/operationsService";
import { phase3Service } from "../services/phase3Service";
import { businessToday } from "../utils/schedule";
import { DeliverySlot } from "../models/domain";

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
const slotSchema = z.enum(["morning", "evening"]);

/* ---------- /api/operations ---------- */
export const operationsRoutes = Router();
operationsRoutes.use(authenticate);

operationsRoutes.get("/control-centre", requireRole("admin", "delivery-agent"), async (req, res, next) => {
  try {
    res.json({
      data: await operationsService.getControlCentre({
        date: typeof req.query.date === "string" ? req.query.date : undefined,
        slot: req.query.slot === "evening" ? "evening" : "morning",
        routeId: typeof req.query.routeId === "string" && req.query.routeId ? req.query.routeId : undefined,
        agentId: typeof req.query.agentId === "string" && req.query.agentId ? req.query.agentId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

operationsRoutes.get("/attendance", requireRole("admin"), async (req, res, next) => {
  try {
    const date = typeof req.query.date === "string" && dateRegex.test(req.query.date) ? req.query.date : businessToday();
    const slot: DeliverySlot = req.query.slot === "evening" ? "evening" : "morning";
    res.json({ data: await operationsService.listAttendance(date, slot) });
  } catch (error) {
    next(error);
  }
});

operationsRoutes.put(
  "/attendance",
  requireRole("admin"),
  validate({
    body: z.object({
      agentId: z.string().min(1),
      date: z.string().regex(dateRegex),
      slot: slotSchema,
      status: z.enum(["available", "absent", "on_leave", "assigned", "unavailable"]),
      note: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const record = await operationsService.setAttendance({
        ...req.body,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "attendance.updated",
        entityType: "attendance",
        entityId: record.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Set agent ${record.agentId} → ${record.status} (${record.date} ${record.slot})`,
      });
      res.json({ data: record });
    } catch (error) {
      next(error);
    }
  },
);

operationsRoutes.post(
  "/emergency-reassign",
  requireRole("admin"),
  validate({
    body: z.object({
      date: z.string().regex(dateRegex),
      slot: slotSchema,
      routeId: z.string().min(1),
      replacementAgentId: z.string().nullable().optional(),
      splits: z
        .array(z.object({ agentId: z.string().min(1), orderIds: z.array(z.string().min(1)).max(30) }))
        .optional(),
      note: z.string().trim().max(300).optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const actorName = req.auth!.user?.name || req.auth!.email || req.auth!.uid;
      const result = await operationsService.emergencyReassign({
        ...req.body,
        actorUid: req.auth!.uid,
        actorName,
      });
      void auditLogService.record({
        action: "route.emergency_reassign",
        entityType: "dispatch",
        entityId: `${req.body.date}:${req.body.slot}:${req.body.routeId}`,
        actorUid: req.auth!.uid,
        actorName,
        summary: `Emergency reassignment (${result.mode}) for ${req.body.routeId} on ${req.body.date} ${req.body.slot}`,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
);

/* ---------- /api/inventory ---------- */
export const inventoryRoutes = Router();
inventoryRoutes.use(authenticate);

inventoryRoutes.get("/reconciliations", requireRole("admin", "delivery-agent"), async (req, res, next) => {
  try {
    const date = typeof req.query.date === "string" && dateRegex.test(req.query.date) ? req.query.date : businessToday();
    const slot: DeliverySlot = req.query.slot === "evening" ? "evening" : "morning";
    res.json({
      data: await operationsService.listReconciliations({
        date,
        slot,
        routeId: typeof req.query.routeId === "string" && req.query.routeId ? req.query.routeId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

inventoryRoutes.post(
  "/reconciliations",
  requireRole("admin", "delivery-agent"),
  validate({
    body: z.object({
      date: z.string().regex(dateRegex),
      slot: slotSchema,
      routeId: z.string().min(1),
      status: z.enum(["draft", "submitted"]).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().min(1),
            productName: z.string().min(1),
            unit: z.enum(["ml", "g", "unit"]),
            scheduledQty: z.number().min(0),
            loadedQty: z.number().min(0),
            bufferQty: z.number().min(0),
            deliveredQty: z.number().min(0),
            returnedQty: z.number().min(0),
            damagedQty: z.number().min(0),
            spillageQty: z.number().min(0),
            adjustmentQty: z.number(),
            adjustmentReason: z.string().max(200).nullable().optional(),
          }),
        )
        .min(1),
    }),
  }),
  async (req, res, next) => {
    try {
      const saved = await operationsService.saveReconciliation({
        ...req.body,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "inventory.reconciliation_saved",
        entityType: "inventory",
        entityId: saved.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Saved ${saved.routeCode} (${saved.date} ${saved.slot}) reconciliation (${saved.status})`,
      });
      res.json({ data: saved });
    } catch (error) {
      next(error);
    }
  },
);

inventoryRoutes.patch("/reconciliations/:id/approve", requireRole("admin"), async (req, res, next) => {
  try {
    const approved = await operationsService.approveReconciliation(String(req.params.id), req.auth!.uid);
    void auditLogService.record({
      action: "inventory.reconciliation_approved",
      entityType: "inventory",
      entityId: approved.id,
      actorUid: req.auth!.uid,
      actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
      summary: `Approved stock reconciliation for ${approved.routeCode} (${approved.date} ${approved.slot})`,
    });
    res.json({ data: approved });
  } catch (error) {
    next(error);
  }
});

/* ---------- /api/packaging ---------- */
export const packagingRoutes = Router();
packagingRoutes.use(authenticate);

packagingRoutes.get("/summary", requireRole("admin", "delivery-agent"), async (req, res, next) => {
  try {
    res.json({
      data: await operationsService.getPackagingSummary({
        routeId: typeof req.query.routeId === "string" && req.query.routeId ? req.query.routeId : undefined,
        userId: typeof req.query.userId === "string" && req.query.userId ? req.query.userId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

packagingRoutes.post(
  "/transactions",
  requireRole("admin", "delivery-agent"),
  validate({
    body: z.object({
      date: z.string().regex(dateRegex).optional(),
      routeId: z.string().nullable().optional(),
      userId: z.string().nullable().optional(),
      addressId: z.string().nullable().optional(),
      agentId: z.string().nullable().optional(),
      itemType: z.enum(["glass_bottle", "crate"]),
      direction: z.enum(["issued", "collected", "damaged", "lost", "adjustment"]),
      quantity: z.number().int().positive().max(10_000),
      reason: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const actorName = req.auth!.user?.name || req.auth!.email || req.auth!.uid;
      const tx = await operationsService.recordPackagingTx({
        ...req.body,
        actorUid: req.auth!.uid,
        actorName,
      });
      void auditLogService.record({
        action: `packaging.${tx.direction}`,
        entityType: "packaging",
        entityId: tx.id,
        actorUid: req.auth!.uid,
        actorName,
        summary: `${tx.direction} ${tx.quantity} ${tx.itemType.replace("_", " ")}(s)`,
      });
      res.status(201).json({ data: tx });
    } catch (error) {
      next(error);
    }
  },
);

/* ---------- /api/analytics ---------- */
export const analyticsRoutes = Router();
analyticsRoutes.use(authenticate, requireRole("admin"));

analyticsRoutes.get("/operations", async (req, res, next) => {
  try {
    res.json({
      data: await operationsService.getRouteAnalytics({
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

analyticsRoutes.get("/financials", async (req, res, next) => {
  try {
    res.json({
      data: await phase3Service.getFinancialPerformance({
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});
