import { Router } from "express";
import { z } from "zod";
import { routeController } from "../controllers/routeController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
const slotScopeSchema = z.enum(["both", "morning", "evening"]);
const targetSchema = z.object({ userId: z.string().min(1), addressId: z.string().min(1) });
const boundarySchema = z
  .object({
    type: z.literal("Polygon"),
    coordinates: z.array(z.array(z.tuple([z.number(), z.number()])).min(4)).min(1),
  })
  .nullable()
  .optional();

router.use(authenticate);

// Shared read access for admins AND delivery agents (teammate coverage policy).
router.get("/", requireRole("admin", "delivery-agent"), routeController.list);
router.get("/:routeId/manifest", requireRole("admin", "delivery-agent"), routeController.getManifest);

// Admin-only logistics endpoints.
router.get("/unassigned", requireRole("admin"), routeController.listUnassigned);
router.get("/suggest", requireRole("admin"), routeController.suggest);
router.get("/weights", requireRole("admin"), routeController.getWeights);
router.put(
  "/weights",
  requireRole("admin"),
  validate({
    body: z.object({
      stops: z.number().min(0).max(100).optional(),
      duration: z.number().min(0).max(100).optional(),
      volumeWeight: z.number().min(0).max(100).optional(),
      distance: z.number().min(0).max(100).optional(),
      customers: z.number().min(0).max(100).optional(),
      defaultStopServiceMin: z.number().min(0.2).max(30).optional(),
      defaultAvgSpeedKmh: z.number().min(5).max(60).optional(),
    }),
  }),
  routeController.updateWeights,
);

router.get("/assignments/pending", requireRole("admin"), routeController.listPendingAssignments);
router.get("/assignments/history", requireRole("admin"), routeController.listAssignmentHistory);
router.delete("/assignments/:assignmentId", requireRole("admin"), routeController.cancelAssignment);

router.post(
  "/transfer-addresses",
  requireRole("admin"),
  validate({
    body: z.object({
      toRouteId: z.string().min(1),
      addressIds: z.array(targetSchema).min(1).max(200),
      slotScope: slotScopeSchema.default("both"),
      effectiveDate: z.string().regex(dateRegex).optional(),
      changeReason: z.string().trim().max(300).optional(),
      requestId: z.string().trim().min(4).max(128),
    }),
  }),
  routeController.transferAddresses,
);

router.post(
  "/suggest-rebalance",
  requireRole("admin"),
  validate({
    body: z.object({
      fromRouteId: z.string().min(1),
      toRouteId: z.string().min(1),
      count: z.number().int().min(1).max(100),
    }),
  }),
  routeController.suggestRebalance,
);

router.post(
  "/auto-cluster-preview",
  requireRole("admin"),
  validate({
    body: z.object({
      routeCount: z.number().int().min(1).max(25),
      targetCapacity: z.number().int().min(5).max(500).default(100),
      maxMilkLitres: z.number().positive().max(2000).nullable().optional(),
      includeAssigned: z.boolean().optional(),
    }),
  }),
  routeController.autoClusterPreview,
);

router.post(
  "/auto-cluster-commit",
  requireRole("admin"),
  validate({
    body: z.object({
      previewHash: z.string().min(1),
      requestId: z.string().min(4).max(128),
      clusters: z
        .array(
          z.object({
            code: z.string().trim().min(1).max(20),
            name: z.string().trim().min(1).max(120),
            color: z.string().trim().min(4).max(16),
            areaLabels: z.array(z.string()).default([]),
            targetCapacity: z.number().int().min(1).max(500),
            assignedAgentId: z.string().nullable().optional(),
            backupAgentId: z.string().nullable().optional(),
            members: z.array(targetSchema).min(1),
          }),
        )
        .min(1)
        .max(25),
    }),
  }),
  routeController.autoClusterCommit,
);

router.post(
  "/",
  requireRole("admin"),
  validate({
    body: z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(120),
      color: z.string().trim().max(16).optional(),
      slotScope: slotScopeSchema.optional(),
      targetCapacity: z.number().int().min(1).max(500).optional(),
      maxPhysicalStops: z.number().int().min(1).max(500).optional(),
      maxMilkLitres: z.number().positive().max(2000).optional(),
      maxWeightKg: z.number().positive().max(2000).optional(),
      maxDurationMin: z.number().positive().max(720).optional(),
      maxDistanceKm: z.number().positive().max(500).optional(),
      assignedAgentId: z.string().nullable().optional(),
      backupAgentId: z.string().nullable().optional(),
      areaLabels: z.array(z.string()).optional(),
      boundary: boundarySchema,
      vehicleLabel: z.string().max(80).nullable().optional(),
      returnToHub: z.boolean().optional(),
      sortOrder: z.number().int().min(0).max(999).optional(),
    }),
  }),
  routeController.create,
);

router.patch(
  "/:routeId",
  requireRole("admin"),
  validate({
    body: z.object({
      code: z.string().trim().min(1).max(20).optional(),
      name: z.string().trim().min(1).max(120).optional(),
      color: z.string().trim().max(16).optional(),
      slotScope: slotScopeSchema.optional(),
      targetCapacity: z.number().int().min(1).max(500).optional(),
      maxPhysicalStops: z.number().int().min(1).max(500).optional(),
      maxMilkLitres: z.number().positive().max(2000).optional(),
      maxWeightKg: z.number().positive().max(2000).optional(),
      maxDurationMin: z.number().positive().max(720).optional(),
      maxDistanceKm: z.number().positive().max(500).optional(),
      assignedAgentId: z.string().nullable().optional(),
      backupAgentId: z.string().nullable().optional(),
      areaLabels: z.array(z.string()).optional(),
      boundary: boundarySchema,
      vehicleLabel: z.string().max(80).nullable().optional(),
      returnToHub: z.boolean().optional(),
      sortOrder: z.number().int().min(0).max(999).optional(),
    }),
  }),
  routeController.update,
);

router.post("/:routeId/archive", requireRole("admin"), routeController.archive);
router.post("/:routeId/optimize-preview", requireRole("admin"), routeController.optimizePreview);
router.patch(
  "/:routeId/reorder-stops",
  requireRole("admin"),
  validate({
    body: z.object({
      orderedMembers: z
        .array(
          z.object({
            userId: z.string().min(1),
            addressId: z.string().min(1),
            stopLocked: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(500),
    }),
  }),
  routeController.reorderStops,
);

export default router;
