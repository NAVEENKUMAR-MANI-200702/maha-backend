import { Router } from "express";
import { z } from "zod";
import { orderController } from "../controllers/orderController";
import { authenticate } from "../middleware/auth";
import {
  requireCompletedCustomer,
  requireNotBlocked,
  requireRole,
  requireSelfOrAdmin,
  requireUserProfile,
} from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const orderItemSchema = z.object({
  productId: z.string().min(1),
  quantityKey: z.string().optional(),
  productName: z.string().optional(),
  quantity: z.union([z.number(), z.string()]),
  price: z.number(),
  totalPrice: z.number(),
  durationDays: z.number().optional(),
});

const addressSnapshotSchema = z.object({
  id: z.string().min(1),
  customName: z.string(),
  contactName: z.string(),
  phoneNumber: z.string(),
  houseNumber: z.string(),
  locality: z.string(),
  landmark: z.string().optional(),
  city: z.string(),
  country: z.string(),
  state: z.string(),
  postalCode: z.string(),
  latitude: z.string().optional(),
  longitude: z.string().optional(),
  addressType: z.enum(["Home", "Work", "Other"]),
  isDefault: z.boolean().optional(),
  isApproved: z.enum(["pending", "approved", "declined"]).optional(),
  updatedAt: z.string().nullable().optional(),
});

const paymentDetailsSchema = z.object({
  userId: z.string().optional(),
  amount: z.number(),
  method: z.enum(["card", "upi", "cod"]),
  success: z.boolean().default(false),
});

router.get("/my", authenticate, requireUserProfile, orderController.listMyOrders);
router.get(
  "/pending-approvals",
  authenticate,
  requireRole("admin"),
  orderController.listPendingApprovals,
);
router.get(
  "/user/:userId",
  authenticate,
  requireSelfOrAdmin("userId"),
  orderController.listOrdersByUser,
);
router.get("/", authenticate, requireRole("admin"), orderController.listAll);
router.get("/:orderId", authenticate, requireUserProfile, orderController.getById);

router.post(
  "/one-time",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  requireCompletedCustomer,
  validate({
    body: z.object({
      orderItems: z.array(orderItemSchema).min(1),
      totalPrice: z.number().nonnegative(),
      activationDate: z.number().nullable(),
      // Both missing from older apps.
      routineType: z.enum(["morning", "evening"]).optional(),
      deliveryDate: isoDate.optional(),
      address: addressSnapshotSchema,
      paymentDetails: paymentDetailsSchema,
    }),
  }),
  orderController.placeOneTime,
);

router.patch(
  "/:orderId/one-time",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({
    body: z.object({
      routineType: z.enum(["morning", "evening"]),
      deliveryDate: isoDate.optional(),
      revision: z.number().int().min(0).optional(),
      items: z.array(z.object({
        productId: z.string().min(1),
        quantityKey: z.string().optional(),
        quantity: z.number().int().min(1).max(999),
      })).min(1),
    }),
  }),
  orderController.changeOneTime,
);

const scheduleSchema = z.object({
  startDate: isoDate,
  frequency: z.enum(["daily", "alternate", "weekdays", "custom"]),
  weekdays: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .refine((list) => new Set(list).size === list.length)
    .optional(),
  dates: z.array(isoDate).min(1).max(31).optional(),
});

const bottleCountSchema = z.number().int().min(0).max(20);
const bottleCountsSchema = z
  .object({
    "500": bottleCountSchema,
    "750": bottleCountSchema,
    "1000": bottleCountSchema,
  })
  .strict();
const slotBottlePlanSchema = z.object({
  bottles: bottleCountsSchema,
  totalVolumeMl: z.number().int().nonnegative().optional(),
  totalBottles: z.number().int().nonnegative().optional(),
});
const bottlePlanSchema = z
  .object({
    morning: slotBottlePlanSchema,
    evening: slotBottlePlanSchema,
  })
  .strict();

router.post(
  "/recurring",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  requireCompletedCustomer,
  validate({
    body: z.object({
      orderItems: z.array(orderItemSchema).min(1),
      totalPrice: z.number().nonnegative(),
      recurrenceType: z.string(),
      eveningAddressId: z.string().min(1).max(128).optional(),
      eveningQuantityKey: z.string().min(1).max(128).optional(),
      eveningUnitPrice: z.number().nonnegative().optional(),
      approvedPricingAccepted: z.boolean().optional(),
      quantity: z.string().optional(),
      bottlePlan: bottlePlanSchema.optional(),
      routineType: z.enum(["morning", "evening", "both"]),
      activationDate: z.number().nullable(),
      endDate: z.number().nullable().optional(),
      durationDays: z.number().int().positive().max(31),
      address: addressSnapshotSchema,
      paymentDetails: paymentDetailsSchema,
      pricingSnapshot: z
        .object({
          distanceKm: z.number().nullable(),
          quantityPrices: z.record(z.string(), z.number()),
        })
        .optional(),
      schedule: scheduleSchema.optional(),
    }),
  }),
  orderController.placeRecurring,
);

router.post(
  "/recurring/quote",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({ body: z.object({
    addressId: z.string().min(1),
    eveningAddressId: z.string().min(1).optional(),
    eveningQuantityKey: z.string().min(1).max(128).optional(),
    bottlePlan: bottlePlanSchema.optional(),
    item: orderItemSchema,
  }) }),
  orderController.quoteSubscriptionPrices,
);

router.get("/:orderId/pricing", authenticate, requireUserProfile, orderController.quoteHeldSubscription);
router.post(
  "/:orderId/pricing/accept",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  requireCompletedCustomer,
  validate({ body: z.object({ quote: z.string().min(1).max(8192) }) }),
  orderController.acceptSubscriptionPricing,
);

router.post(
  "/:orderId/deliver",
  authenticate,
  requireRole("admin", "delivery-agent"),
  validate({
    body: z.object({
      delivererId: z.string().optional(),
      routineType: z.enum(["morning", "evening", "both"]),
      dateString: z.string().min(1),
    }),
  }),
  orderController.markAsDelivered,
);

router.post(
  "/:orderId/skip",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({
    body: z.object({
      routineType: z.enum(["morning", "evening", "both"]),
      selectedDate: z.string().min(1),
    }),
  }),
  orderController.skipSlot,
);

router.post(
  "/:orderId/restore",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({
    body: z.object({
      routineType: z.enum(["morning", "evening", "both"]),
      selectedDate: z.string().min(1),
    }),
  }),
  orderController.restoreSlot,
);

router.patch(
  "/:orderId/quantity",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({
    body: z
      .object({
        selectedSlotModify: z.enum(["morning", "evening", "both"]),
        selectedDateModify: z.string().min(1),
        newQuantity: z.union([z.number(), z.string()]).optional(),
        bottles: bottleCountsSchema.optional(),
      })
      .refine(
        (body) => body.bottles !== undefined || body.newQuantity !== undefined,
        { message: "Either bottles or newQuantity is required." },
      ),
  }),
  orderController.updateQuantity,
);

// Day changes (plan v6, S2). The message of every refusal is the key in the app's language files.
const dateText = isoDate;
const slotList = z
  .array(z.enum(["morning", "evening"]))
  .min(1)
  .max(2)
  .refine((list) => new Set(list).size === list.length);
const sizeText = z.string().min(1).max(64);
const planChangeSchema = z
  .object({
    type: z.literal("plan"),
    fromDate: dateText,
    frequency: z.enum(["daily", "alternate", "weekdays", "custom"]).optional(),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((list) => new Set(list).size === list.length)
      .optional(),
    dates: z.array(dateText).min(1).max(31).optional(),
    routineType: z.enum(["morning", "evening", "both"]).optional(),
    // The size of all remaining deliveries, for each time of day that gets another one.
    quantities: z
      .object({ morning: sizeText.optional(), evening: sizeText.optional() })
      .refine((sizes) => sizes.morning !== undefined || sizes.evening !== undefined)
      .optional(),
  })
  .refine((change) =>
    change.frequency !== undefined || change.routineType !== undefined || change.quantities !== undefined);
const dayChangeSchema = z.union([
  planChangeSchema,
  z.object({ type: z.literal("address"), addressId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("cancelAddress") }),
  z.object({
    type: z.union([z.literal("skip"), z.literal("restore")]),
    date: dateText,
    slots: slotList,
  }),
  z.object({
    type: z.literal("add"),
    date: dateText,
    slots: slotList,
    bottles: bottleCountsSchema.optional(),
  }),
  z.object({
    type: z.literal("move"),
    fromDate: dateText,
    toDate: dateText,
    slots: slotList,
  }),
]);

router.post(
  "/:orderId/changes/preview",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({ body: z.object({ change: dayChangeSchema }) }),
  orderController.previewChange,
);

router.post(
  "/:orderId/changes",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  validate({
    body: z.object({
      requestId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
      scheduleVersion: z.number().int().min(0),
      totalPrice: z.number().nonnegative(),
      change: dayChangeSchema,
    }),
  }),
  orderController.applyChange,
);

router.get(
  "/:orderId/changes",
  authenticate,
  requireUserProfile,
  orderController.listChanges,
);

router.post(
  "/:orderId/cancel",
  authenticate,
  requireUserProfile,
  requireNotBlocked,
  orderController.cancelCompletely,
);

export default router;
