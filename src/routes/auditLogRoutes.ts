import { Router } from "express";
import { z } from "zod";
import { auditLogController } from "../controllers/auditLogController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

router.use(authenticate, requireRole("admin"));

router.get(
  "/",
  validate({
    query: z.object({
      page: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      action: z.string().trim().max(80).optional(),
      entityType: z
        .enum(["address", "order", "delivery", "payment", "product", "user", "config"])
        .optional(),
      actorUid: z.string().trim().max(128).optional(),
      from: z.string().regex(dateRegex).optional(),
      to: z.string().regex(dateRegex).optional(),
      search: z.string().trim().max(120).optional(),
    }),
  }),
  auditLogController.list,
);

export default router;
