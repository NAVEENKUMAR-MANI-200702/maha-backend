import { Router } from "express";
import { z } from "zod";
import { dashboardController } from "../controllers/dashboardController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

router.use(authenticate, requireRole("admin"));

router.get(
  "/summary",
  validate({
    query: z.object({
      date: z.string().regex(dateRegex).optional(),
    }),
  }),
  dashboardController.getSummary,
);

export default router;
