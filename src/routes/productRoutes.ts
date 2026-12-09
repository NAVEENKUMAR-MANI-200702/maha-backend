import { Router } from "express";
import { z } from "zod";
import { productController } from "../controllers/productController";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

const distancePricingRowSchema = z.object({
  minKm: z.number().nullable(),
  maxKm: z.number().nullable(),
  price: z.number(),
});

const quantityPricingSchema = z.object({
  maxDistanceKm: z.number().nullable().optional(),
  distancePricing: z.array(distancePricingRowSchema),
});

const productBodySchema = z.object({
  name: z.string().min(1),
  mainImage: z.string().min(1),
  quantities: z.record(z.string(), quantityPricingSchema),
  additionalImages: z.array(z.string()).optional(),
  price: z.number().nonnegative(),
  originalPrice: z.number().nonnegative(),
  discount: z.string().optional(),
  description: z.string().min(1),
  highlightText: z.string().optional(),
  isRecurringOrder: z.boolean(),
  isOutOfStock: z.boolean().optional(),
  deletedAt: z.string().nullable().optional(),
});

router.get("/", productController.list);
router.get("/:productId", productController.getById);

router.post(
  "/",
  authenticate,
  requireRole("admin"),
  validate({ body: productBodySchema }),
  productController.create,
);

router.patch(
  "/:productId",
  authenticate,
  requireRole("admin"),
  validate({ body: productBodySchema.partial() }),
  productController.update,
);

router.delete(
  "/:productId",
  authenticate,
  requireRole("admin"),
  productController.remove,
);

export default router;
