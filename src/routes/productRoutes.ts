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

const listProductsQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  category: z.enum(["all", "subscription", "dairy"]).optional(),
  search: z.string().trim().max(120).optional(),
});

router.get(
  "/",
  validate({ query: listProductsQuerySchema }),
  productController.list,
);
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
