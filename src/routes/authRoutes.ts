import { Router } from "express";
import { z } from "zod";
import { authController } from "../controllers/authController";
import { userController } from "../controllers/userController";
import { authenticate } from "../middleware/auth";
import { requireUserProfile } from "../middleware/requireRole";
import { validate } from "../middleware/validate";

const router = Router();

const phoneBodySchema = z.object({
  phoneNumber: z.string().trim().min(6).max(24),
  countryCode: z.string().trim().min(1).max(6).default("+91"),
});

const otpVerifySchema = phoneBodySchema.extend({
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Please enter a valid 6-digit OTP"),
});

router.post(
  "/google",
  authenticate,
  validate({
    body: z
      .object({
        name: z.string().optional(),
        email: z.string().optional(),
        phoneNumber: z.string().optional(),
        photoURL: z.string().optional(),
        notificationToken: z.string().optional(),
        Version: z.string().optional(),
        provider: z.enum(["google", "apple", "phone"]).default("google"),
      })
      .optional(),
  }),
  (req, res, next) => {
    req.body = { provider: "google", ...(req.body ?? {}) };
    return userController.bootstrap(req, res, next);
  },
);

router.post(
  "/phone/check",
  validate({ body: phoneBodySchema }),
  authController.checkPhone,
);

router.post(
  "/signup/send-otp",
  validate({ body: phoneBodySchema }),
  authController.signupSendOtp,
);

router.post(
  "/whatsapp/send-otp",
  validate({ body: phoneBodySchema }),
  authController.whatsappSendOtp,
);

router.post(
  "/whatsapp/resend-otp",
  validate({ body: phoneBodySchema }),
  authController.whatsappResendOtp,
);

router.post(
  "/whatsapp/verify-otp",
  validate({
    body: otpVerifySchema.extend({
      challengeId: z.string().trim().min(8).max(128).optional(),
    }),
  }),
  authController.whatsappVerifyOtp,
);

router.get(
  "/whatsapp/status/:challengeId",
  validate({
    params: z.object({ challengeId: z.string().trim().min(8).max(128) }),
    query: phoneBodySchema,
  }),
  authController.whatsappChallengeStatus,
);

router.post(
  "/signup/verify-otp",
  validate({ body: otpVerifySchema.extend({
    challengeId: z.string().trim().min(8).max(128).optional(),
  }) }),
  authController.signupVerifyOtp,
);

router.post(
  "/signup/complete",
  validate({
    body: phoneBodySchema.extend({
      verificationToken: z.string().trim().min(16),
      password: z.string().min(8).max(128),
      confirmPassword: z.string().min(8).max(128),
    }),
  }),
  authController.signupComplete,
);

router.post(
  "/login/phone",
  validate({
    body: phoneBodySchema.extend({
      password: z.string().min(1).max(128),
    }),
  }),
  authController.loginWithPhone,
);

router.post(
  "/forgot-password/send-otp",
  validate({ body: phoneBodySchema }),
  authController.forgotPasswordSendOtp,
);

router.post(
  "/forgot-password/verify-otp",
  validate({ body: otpVerifySchema }),
  authController.forgotPasswordVerifyOtp,
);

router.post(
  "/forgot-password/reset",
  validate({
    body: phoneBodySchema.extend({
      resetToken: z.string().trim().min(16),
      password: z.string().min(8).max(128),
      confirmPassword: z.string().min(8).max(128),
    }),
  }),
  authController.resetPassword,
);

router.post(
  "/phone-verify/send-otp",
  authenticate,
  requireUserProfile,
  validate({ body: phoneBodySchema }),
  authController.verifyPhoneSendOtp,
);

router.post(
  "/phone-verify/confirm",
  authenticate,
  requireUserProfile,
  validate({
    body: otpVerifySchema.extend({
      password: z.string().min(8).max(128).optional(),
      confirmPassword: z.string().min(8).max(128).optional(),
    }),
  }),
  authController.verifyPhoneConfirm,
);

router.post(
  "/password/set",
  authenticate,
  requireUserProfile,
  validate({
    body: z.object({
      password: z.string().min(8).max(128),
      confirmPassword: z.string().min(8).max(128),
    }),
  }),
  authController.setPassword,
);

router.post(
  "/link/send-otp",
  authenticate,
  requireUserProfile,
  validate({
    body: phoneBodySchema.extend({
      password: z.string().min(1).max(128),
    }),
  }),
  authController.sendLinkPhoneOtp,
);

router.post(
  "/link/phone",
  authenticate,
  requireUserProfile,
  validate({
    body: otpVerifySchema.extend({
      challengeId: z.string().trim().min(8).max(128),
      password: z.string().min(1).max(128),
    }),
  }),
  authController.linkPhoneAccount,
);

router.post(
  "/session/refresh",
  validate({
    body: z.object({
      refreshToken: z.string().trim().min(16),
    }),
  }),
  authController.refreshSession,
);

router.post(
  "/session/logout",
  authenticate,
  validate({
    body: z
      .object({
        refreshToken: z.string().optional(),
      })
      .optional(),
  }),
  authController.logoutSession,
);

export default router;
