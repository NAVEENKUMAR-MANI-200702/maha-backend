import { Router } from "express";
import { z } from "zod";
import { userController } from "../controllers/userController";
import { authenticate } from "../middleware/auth";
import {
  requireNotBlocked,
  requireRole,
  requireSelfOrAdmin,
  requireUserProfile,
} from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

router.get("/pending-addresses", authenticate, requireRole("admin"), userController.listPendingAddresses);

const addressBodySchema = z.object({
  customName: z.string().min(1),
  contactName: z.string().min(1),
  phoneNumber: z.string().min(1),
  houseNumber: z.string().min(1),
  locality: z.string().default(""),
  landmark: z.string().optional(),
  city: z.string().min(1),
  country: z.string().min(1),
  state: z.string().min(1),
  postalCode: z.string().min(1),
  latitude: z.string().optional(),
  longitude: z.string().optional(),
  addressType: z.enum(["Home", "Work", "Other"]),
  isDefault: z.boolean().optional(),
  setAsDefault: z.boolean().optional(),
});

const imageDataUriSchema = z
  .string()
  .trim()
  .max(1_500_000, "Profile photo must be 1 MB or smaller")
  .refine(
    (val) =>
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(val),
    "Profile photo must be a valid JPEG, PNG, or WebP image",
  );

const imageValueSchema = z
  .string()
  .max(1_500_000, "Profile photo must be 1 MB or smaller")
  .refine(
    (val) =>
      val === "" ||
      /^avatar-[1-8]$/.test(val) ||
      /^https?:\/\/.+$/i.test(val) ||
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(val),
    "Profile photo must be a valid avatar ID, URL, or compressed JPEG/PNG/WebP image",
  );

const profileAddressSchema = z.object({
  houseNumber: z.string().trim().min(1, "House or building number is required").max(120),
  street: z.string().trim().min(1, "Street is required").max(160),
  locality: z.string().trim().min(1, "Locality is required").max(160),
  city: z.string().trim().min(1, "City is required").max(100),
  district: z.string().trim().min(1, "District is required").max(100),
  state: z.string().trim().min(1, "State is required").max(100),
  postalCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9\s-]{4,10}$/, "Enter a valid PIN / postal code"),
  country: z.string().trim().min(2).max(80).default("India"),
});

router.post(
  "/bootstrap",
  authenticate,
  validate({
    body: z.object({
      name: z.string().optional(),
      email: z.string().optional(),
      phoneNumber: z.string().optional(),
      photoURL: z.string().optional(),
      notificationToken: z.string().optional(),
      Version: z.string().optional(),
      provider: z.enum(["google", "apple", "phone"]).optional(),
    }),
  }),
  userController.bootstrap,
);

router.get("/me", authenticate, requireUserProfile, userController.getMe);

router.patch(
  "/me",
  authenticate,
  requireUserProfile,
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(120).optional(),
      fullName: z.string().trim().min(1).max(120).optional(),
      photoURL: imageValueSchema.optional(),
      profileImage: imageValueSchema.optional(),
      notificationToken: z.string().optional(),
      notificationsEnabled: z.boolean().optional(),
      Version: z.string().optional(),
    }),
  }),
  userController.updateMe,
);

router.post(
  "/me/profile-image",
  authenticate,
  requireUserProfile,
  validate({
    body: z.object({
      imageDataUri: imageDataUriSchema,
    }),
  }),
  userController.uploadProfileImage,
);

router.put(
  "/me/profile",
  authenticate,
  requireUserProfile,
  validate({
    body: z.object({
      fullName: z.string().trim().min(2, "Full name is required").max(120),
      profileImage: imageValueSchema.optional(),
      address: profileAddressSchema.optional(),
    }),
  }),
  userController.completeProfile,
);

router.delete("/me", authenticate, requireUserProfile, userController.deleteMe);

router.get("/", authenticate, requireRole("admin"), userController.listAllUsers);

router.get(
  "/:userId",
  authenticate,
  requireSelfOrAdmin("userId"),
  userController.getUserById,
);

router.patch(
  "/:userId/role",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      role: z.enum(["user", "admin", "delivery-agent"]),
    }),
  }),
  userController.updateRole,
);

router.patch(
  "/:userId/block",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      block: z.boolean(),
    }),
  }),
  userController.blockUser,
);

router.post(
  "/:userId/addresses",
  authenticate,
  requireSelfOrAdmin("userId"),
  requireNotBlocked,
  validate({ body: addressBodySchema }),
  userController.addAddress,
);

router.patch(
  "/:userId/addresses/:addressId",
  authenticate,
  requireSelfOrAdmin("userId"),
  requireNotBlocked,
  validate({
    body: z.object({
      updates: addressBodySchema.partial(),
      setAsDefault: z.boolean().optional(),
    }),
  }),
  userController.editAddress,
);

router.delete(
  "/:userId/addresses/:addressId",
  authenticate,
  requireSelfOrAdmin("userId"),
  requireNotBlocked,
  userController.deleteAddress,
);

router.patch(
  "/:userId/addresses/:addressId/default",
  authenticate,
  requireSelfOrAdmin("userId"),
  requireNotBlocked,
  userController.setDefaultAddress,
);

router.get(
  "/:userId/addresses/:addressId/approval-prices",
  authenticate,
  requireRole("admin"),
  userController.getApprovalPrices,
);

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

router.patch(
  "/:userId/addresses/:addressId/pricing",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      litrePrices: z.array(z.object({
        productId: z.string().min(1).max(128),
        price: z.number().positive().max(1000000)
          .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6),
      })).min(1).max(100),
      effectiveDate: z.string().regex(dateRegex).optional(),
    }),
  }),
  userController.updateAddressPricing,
);

router.patch(
  "/:userId/addresses/:addressId/agent",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      agentId: z.string().min(1).max(128).nullable(),
    }),
  }),
  userController.assignAddressAgent,
);

router.post(
  "/:userId/addresses/:addressId/approval",
  authenticate,
  requireRole("admin"),
  validate({
    body: z.object({
      isApproved: z.enum(["pending", "approved", "declined"]),
      orderIds: z.array(z.string()).default([]),
      declineReasonCode: z
        .enum(["outside_zone", "incomplete_address", "duplicate_request", "unreachable_location", "other"])
        .optional(),
      declineNote: z.string().trim().max(400).optional(),
      routeId: z.string().min(1).max(128).nullable().optional(),
      deliveryGroupId: z.string().min(1).max(128).nullable().optional(),
      litrePrices: z.array(z.object({
        productId: z.string().min(1).max(128),
        price: z.number().positive().max(1000000)
          .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6),
      })).max(100).optional(),
      overrides: z.array(z.object({
        productId: z.string().min(1).max(128),
        quantityKey: z.string().min(1).max(128),
        price: z.number().positive().max(1000000)
          .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6),
      })).max(100).optional(),
    }),
  }),
  userController.reviewAddressApproval,
);

export default router;
