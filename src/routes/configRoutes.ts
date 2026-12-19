import { Router } from "express";
import { z } from "zod";
import { configController } from "../controllers/configController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

router.get("/location", configController.getHubLocation);

router.put(
  "/location",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      // Not sent: the stored value is kept. null: the stored value is removed.
      name: z.string().trim().min(1).max(200).nullable().optional(),
      address: z.string().trim().min(1).max(500).nullable().optional(),
      highestPriceKm: z.number().min(0.1).max(100).nullable().optional(),
    }),
  }),
  configController.setHubLocation,
);

router.get("/coverage", configController.getCoverage);

// The body is validated by configService.setCoverage (parseCoverage), not Zod.
router.put(
  "/coverage",
  authenticate,
  requireRole("admin"),
  configController.setCoverage,
);

router.delete(
  "/coverage",
  authenticate,
  requireRole("admin"),
  configController.deleteCoverage,
);

export default router;
