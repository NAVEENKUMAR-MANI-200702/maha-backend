import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";
import { auditLogService } from "../services/auditLogService";
import { forecastService } from "../services/forecastService";
import { phase3Service } from "../services/phase3Service";
import { getRoutingProviderStatuses } from "../utils/routingProviders";

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

/* ---------- /api/forecast ---------- */
export const forecastRoutes = Router();
forecastRoutes.use(authenticate, requireRole("admin"));

forecastRoutes.get("/demand", async (req, res, next) => {
  try {
    const days = req.query.days ? Number(req.query.days) : 7;
    const bufferPct = req.query.bufferPct !== undefined ? Number(req.query.bufferPct) : 5;
    res.json({
      data: await forecastService.getDemandForecast({
        days: Number.isFinite(days) ? days : 7,
        bufferPct: Number.isFinite(bufferPct) ? bufferPct : 5,
        routeId: typeof req.query.routeId === "string" && req.query.routeId ? req.query.routeId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

forecastRoutes.get("/routing-providers", (_req, res) => {
  res.json({ data: getRoutingProviderStatuses() });
});

/* ---------- /api/vehicles ---------- */
export const vehicleRoutes = Router();
vehicleRoutes.use(authenticate);

vehicleRoutes.get("/", requireRole("admin", "delivery-agent"), async (_req, res, next) => {
  try {
    res.json({ data: await phase3Service.listVehiclesWithUtilization() });
  } catch (error) {
    next(error);
  }
});

vehicleRoutes.post(
  "/",
  requireRole("admin"),
  validate({
    body: z.object({
      label: z.string().trim().min(1).max(60),
      registrationNumber: z.string().trim().max(30).nullable().optional(),
      type: z.enum(["bike", "scooter", "ev", "van", "tempo", "other"]),
      maxMilkLitres: z.number().min(0).max(10_000),
      maxWeightKg: z.number().min(0).max(20_000),
      maxCrates: z.number().int().min(0).max(1000),
      maxStops: z.number().int().min(0).max(1000),
      assignedRouteId: z.string().nullable().optional(),
      assignedAgentId: z.string().nullable().optional(),
      notes: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const created = await phase3Service.createVehicle(req.body);
      void auditLogService.record({
        action: "vehicle.created",
        entityType: "vehicle",
        entityId: created.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Added vehicle ${created.label} (${created.type}, ${created.maxMilkLitres} L cap)`,
      });
      res.status(201).json({ data: created });
    } catch (error) {
      next(error);
    }
  },
);

vehicleRoutes.patch(
  "/:id",
  requireRole("admin"),
  validate({
    body: z.object({
      label: z.string().trim().min(1).max(60).optional(),
      registrationNumber: z.string().trim().max(30).nullable().optional(),
      type: z.enum(["bike", "scooter", "ev", "van", "tempo", "other"]).optional(),
      maxMilkLitres: z.number().min(0).max(10_000).optional(),
      maxWeightKg: z.number().min(0).max(20_000).optional(),
      maxCrates: z.number().int().min(0).max(1000).optional(),
      maxStops: z.number().int().min(0).max(1000).optional(),
      assignedRouteId: z.string().nullable().optional(),
      assignedAgentId: z.string().nullable().optional(),
      notes: z.string().trim().max(250).nullable().optional(),
      isActive: z.boolean().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const updated = await phase3Service.updateVehicle(String(req.params.id), req.body);
      void auditLogService.record({
        action: "vehicle.updated",
        entityType: "vehicle",
        entityId: updated.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Updated vehicle ${updated.label}`,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

vehicleRoutes.delete("/:id", requireRole("admin"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const out = await phase3Service.deleteVehicle(id);
    void auditLogService.record({
      action: "vehicle.deleted",
      entityType: "vehicle",
      entityId: id,
      actorUid: req.auth!.uid,
      actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
      summary: `Deleted vehicle ${id}`,
    });
    res.json({ data: out });
  } catch (error) {
    next(error);
  }
});

/* ---------- /api/procurement ---------- */
export const procurementRoutes = Router();
procurementRoutes.use(authenticate, requireRole("admin"));

procurementRoutes.get("/suppliers", async (_req, res, next) => {
  try {
    res.json({ data: await phase3Service.listSuppliers() });
  } catch (error) {
    next(error);
  }
});

procurementRoutes.post(
  "/suppliers",
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(100),
      phoneNumber: z.string().trim().max(25).nullable().optional(),
      defaultDailyCommitmentLitres: z.number().min(0).max(50_000),
      productTypes: z.array(z.string().trim().min(1).max(40)).default([]),
      notes: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const created = await phase3Service.createSupplier(req.body);
      void auditLogService.record({
        action: "supplier.created",
        entityType: "supplier",
        entityId: created.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Added supplier ${created.name}`,
      });
      res.status(201).json({ data: created });
    } catch (error) {
      next(error);
    }
  },
);

procurementRoutes.patch(
  "/suppliers/:id",
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(100).optional(),
      phoneNumber: z.string().trim().max(25).nullable().optional(),
      defaultDailyCommitmentLitres: z.number().min(0).max(50_000).optional(),
      productTypes: z.array(z.string().trim().min(1).max(40)).optional(),
      notes: z.string().trim().max(250).nullable().optional(),
      isActive: z.boolean().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      res.json({ data: await phase3Service.updateSupplier(String(req.params.id), req.body) });
    } catch (error) {
      next(error);
    }
  },
);

procurementRoutes.get("/orders", async (req, res, next) => {
  try {
    res.json({
      data: await phase3Service.listProcurementOrders({
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
        supplierId: typeof req.query.supplierId === "string" && req.query.supplierId ? req.query.supplierId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

procurementRoutes.post(
  "/orders",
  validate({
    body: z.object({
      supplierId: z.string().min(1),
      date: z.string().regex(dateRegex),
      productName: z.string().trim().min(1).max(80),
      unit: z.enum(["ml", "g", "unit"]),
      confirmedQty: z.number().min(0),
      estimatedQty: z.number().min(0),
      bufferQty: z.number().min(0),
      orderedQty: z.number().positive(),
      note: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const po = await phase3Service.createProcurementOrder({
        ...req.body,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "procurement.created",
        entityType: "procurement",
        entityId: po.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Drafted PO for ${po.supplierName}: ${po.productName} (${po.orderedQty} ${po.unit}) for ${po.date}`,
      });
      res.status(201).json({ data: po });
    } catch (error) {
      next(error);
    }
  },
);

procurementRoutes.post(
  "/orders/from-forecast",
  validate({
    body: z.object({
      supplierId: z.string().min(1),
      bufferPct: z.number().min(0).max(50).optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const result = await phase3Service.createDraftsFromForecast({
        supplierId: req.body.supplierId,
        bufferPct: req.body.bufferPct,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "procurement.generated_from_forecast",
        entityType: "procurement",
        entityId: `${result.date}:${req.body.supplierId}`,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Generated ${result.createdCount} procurement drafts for ${result.date} from demand forecast`,
      });
      res.status(201).json({ data: result });
    } catch (error) {
      next(error);
    }
  },
);

procurementRoutes.patch(
  "/orders/:id/status",
  validate({
    body: z.object({
      status: z.enum(["draft", "ordered", "received", "cancelled"]),
      note: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const updated = await phase3Service.updateProcurementStatus(
        String(req.params.id),
        req.body.status,
        req.body.note,
      );
      void auditLogService.record({
        action: `procurement.${updated.status}`,
        entityType: "procurement",
        entityId: updated.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Updated PO ${updated.productName} (${updated.date}) → ${updated.status}`,
      });
      res.json({ data: updated });
    } catch (error) {
      next(error);
    }
  },
);

/* ---------- /api/finance ---------- */
export const financeRoutes = Router();
financeRoutes.use(authenticate, requireRole("admin"));

financeRoutes.get("/expenses", async (req, res, next) => {
  try {
    res.json({
      data: await phase3Service.listExpenses({
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
        routeId: typeof req.query.routeId === "string" && req.query.routeId ? req.query.routeId : undefined,
      }),
    });
  } catch (error) {
    next(error);
  }
});

financeRoutes.post(
  "/expenses",
  validate({
    body: z.object({
      routeId: z.string().min(1),
      date: z.string().regex(dateRegex),
      category: z.enum(["fuel", "maintenance", "agent_payout", "packaging", "other"]),
      amountInr: z.number().positive().max(10_000_000),
      note: z.string().trim().max(250).nullable().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const actorName = req.auth!.user?.name || req.auth!.email || req.auth!.uid;
      const expense = await phase3Service.addExpense({
        ...req.body,
        actorUid: req.auth!.uid,
        actorName,
      });
      void auditLogService.record({
        action: "expense.recorded",
        entityType: "expense",
        entityId: expense.id,
        actorUid: req.auth!.uid,
        actorName,
        summary: `Logged ₹${expense.amountInr} ${expense.category} expense on ${expense.routeCode} (${expense.date})`,
      });
      res.status(201).json({ data: expense });
    } catch (error) {
      next(error);
    }
  },
);

financeRoutes.delete("/expenses/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const out = await phase3Service.deleteExpense(id);
    void auditLogService.record({
      action: "expense.deleted",
      entityType: "expense",
      entityId: id,
      actorUid: req.auth!.uid,
      actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
      summary: `Deleted route expense ${id}`,
    });
    res.json({ data: out });
  } catch (error) {
    next(error);
  }
});
