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
    }),
  }),
  configController.setHubLocation,
);

export default router;
