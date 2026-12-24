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

const hasAtMostTwoDecimals = (value: number) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

// Both new prices or neither. Without them the size uses its km ranges.
const quantityPricingSchema = z
  .object({
    defaultPrice: z.number().positive().refine(hasAtMostTwoDecimals).optional(),
    maxDistanceKm: z.number().nullable().optional(),
    distancePricing: z.array(distancePricingRowSchema),
    basePrice: z.number().refine(hasAtMostTwoDecimals).optional(),
    highestPrice: z.number().refine(hasAtMostTwoDecimals).optional(),
  })
  .refine(
    (size) => (size.basePrice === undefined) === (size.highestPrice === undefined),
    { message: "basePrice and highestPrice must be sent together" },
  )
  .refine(
    (size) =>
      size.basePrice === undefined ||
      size.highestPrice === undefined ||
      (size.basePrice > 0 && size.highestPrice >= size.basePrice),
    { message: "basePrice must be above 0 and highestPrice not below it" },
  );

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

const imageDataUriSchema = z
  .string()
  .trim()
  .max(1_500_000, "Product image must be 1 MB or smaller")
  .refine(
    (val) =>
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(val),
    "Product image must be a valid JPEG, PNG, or WebP image",
  );

router.post(
  "/image-upload",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      imageDataUri: imageDataUriSchema,
    }),
  }),
  productController.uploadImage,
);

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
