import { randomUUID } from "node:crypto";
import { env } from "../config/env";
import { createFirebaseCustomToken } from "../config/firebaseAdmin";
import { AppError } from "../middleware/errorHandler";
import {
  AuthProvider,
  OtpPurpose,
  PublicUser,
  User,
} from "../models/domain";
import { authRepository } from "../repositories/authRepository";
import { accountLinkRepository } from "../repositories/accountLinkRepository";
import { userRepository } from "../repositories/userRepository";
import { assertPasswordStrength, hashPassword, verifyPassword } from "../utils/password";
import { maskPhoneNumber, normalizePhoneToE164 } from "../utils/phone";
import {
  generateOpaqueToken,
  generateOtpCode,
  generateSalt,
  hashOpaqueToken,
  hashOtpCode,
  signAccessToken,
  timingSafeHexEquals,
} from "../utils/tokens";
import { smsProviderRegistry } from "./sms/smsProvider";

const OTP_EXPIRY_MINUTES = env.OTP_EXPIRY_MINUTES ?? 10;
const OTP_EXPIRY_MS = OTP_EXPIRY_MINUTES * 60 * 1000; // 10 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const OTP_MAX_ATTEMPTS = 5;
const OTP_PROOF_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

async function enforceRateLimit(params: {
  scope: string;
  identifier: string;
  limit: number;
  windowMs: number;
  errorMessage?: string;
}) {
  const result = await authRepository.consumeRateLimit(params);
  if (!result.allowed) {
    throw new AppError(
      params.errorMessage ??
        `Too many attempts. Please try again in ${result.retryAfterSeconds} seconds.`,
      429,
      "RATE_LIMITED",
      { retryAfterSeconds: result.retryAfterSeconds },
    );
  }
}

async function issueOtpForPhone(params: {
  purpose: OtpPurpose;
  phoneNumber: string;
  uid?: string | null;
  targetUid?: string;
  clientIp: string;
}) {
  await enforceRateLimit({
    scope: "ip_otp",
    identifier: params.clientIp || "unknown",
    limit: 20,
    windowMs: 15 * 60 * 1000,
    errorMessage: "Too many OTP requests from this network. Please wait a few minutes.",
  });

  await enforceRateLimit({
    scope: `otp_send_${params.purpose}`,
    identifier: params.phoneNumber,
    limit: 5,
    windowMs: 15 * 60 * 1000,
    errorMessage: "OTP send limit reached for this number. Please try again later.",
  });

  const existing = await authRepository.getOtpChallenge(
    params.purpose,
    params.phoneNumber,
  );
  const now = Date.now();
  if (existing && !existing.consumedAt && existing.cooldownUntil > now) {
    const retryAfterSeconds = Math.ceil((existing.cooldownUntil - now) / 1000);
    throw new AppError(
      `Please wait ${retryAfterSeconds} seconds before requesting another OTP.`,
      429,
      "OTP_COOLDOWN",
      { retryAfterSeconds },
    );
  }

  const challengeId = randomUUID();
  const createdAt = new Date(now).toISOString();
  const otp = generateOtpCode();
  const salt = generateSalt();
  const expiresAt = now + OTP_EXPIRY_MS;
  const otpHash = hashOtpCode({
    otp,
    salt,
    purpose: params.purpose,
    phoneNumber: params.phoneNumber,
  });

  const providerResult = await smsProviderRegistry.getProvider().sendOtp({
    phoneNumber: params.phoneNumber,
    otp,
    purpose: params.purpose,
    expiresInMinutes: OTP_EXPIRY_MINUTES,
  });

  const resolvedChannel =
    providerResult.channel ??
    (providerResult.provider === "whatsapp" ? "whatsapp" : "test-fixed");
  const resolvedDeliveryStatus = providerResult.deliveryStatus ?? "accepted";

  await authRepository.saveOtpChallenge({
    challengeId,
    purpose: params.purpose,
    phoneNumber: params.phoneNumber,
    uid: params.uid ?? null,
    targetUid: params.targetUid,
    salt,
    otpHash,
    expiresAt,
    ttl: Math.ceil(expiresAt / 1000) + 60,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    resendCount: (existing?.resendCount ?? 0) + 1,
    lastSentAt: now,
    cooldownUntil: now + OTP_RESEND_COOLDOWN_MS,
    consumedAt: null,
    channel: resolvedChannel,
    messageId: providerResult.messageId ?? null,
    deliveryStatus: resolvedDeliveryStatus,
    deliveryErrorCode: null,
    deliveryUpdatedAt: createdAt,
    createdAt,
  });

  return {
    challengeId,
    phoneNumber: params.phoneNumber,
    maskedPhone: maskPhoneNumber(params.phoneNumber),
    cooldownSeconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
    expiresInSeconds: Math.round(OTP_EXPIRY_MS / 1000),
    provider: providerResult.provider,
    channel: resolvedChannel,
    deliveryStatus: resolvedDeliveryStatus,
  };
}

async function verifyChallengeCode(params: {
  purpose: OtpPurpose;
  phoneNumber: string;
  otp: string;
  expectedUid?: string;
  challengeId?: string;
}) {
  const challenge = await authRepository.getOtpChallenge(
    params.purpose,
    params.phoneNumber,
  );
  if (!challenge) {
    throw new AppError(
      "Verification code not found. Please request a new OTP.",
      400,
      "OTP_NOT_FOUND",
    );
  }
  if (
    params.challengeId &&
    challenge.challengeId &&
    challenge.challengeId !== params.challengeId
  ) {
    throw new AppError(
      "This verification session is outdated. Please request a new OTP.",
      400,
      "OTP_CHALLENGE_MISMATCH",
    );
  }
  if (challenge.consumedAt) {
    throw new AppError(
      "This verification code has already been used. Please request a new OTP.",
      400,
      "OTP_ALREADY_USED",
    );
  }
  if (Date.now() > challenge.expiresAt) {
    throw new AppError(
      "Verification code has expired. Please request a new OTP.",
      400,
      "OTP_EXPIRED",
    );
  }
  if (
    params.expectedUid &&
    challenge.uid &&
    challenge.uid !== params.expectedUid
  ) {
    throw new AppError(
      "This verification code belongs to a different session. Please request a new OTP.",
      403,
      "OTP_SESSION_MISMATCH",
    );
  }
  if (challenge.attempts >= challenge.maxAttempts) {
    throw new AppError(
      "Too many incorrect OTP attempts. Please request a new OTP.",
      429,
      "OTP_MAX_ATTEMPTS",
    );
  }

  const submittedHash = hashOtpCode({
    otp: params.otp.trim(),
    salt: challenge.salt,
    purpose: params.purpose,
    phoneNumber: params.phoneNumber,
  });

  if (!timingSafeHexEquals(submittedHash, challenge.otpHash)) {
    const nextAttempts = await authRepository.incrementOtpAttempts({
      purpose: params.purpose,
      phoneNumber: params.phoneNumber,
      challengeId: challenge.challengeId ?? params.challengeId ?? null,
      maxAttempts: challenge.maxAttempts,
      nowMs: Date.now(),
    });
    const remaining = Math.max(0, challenge.maxAttempts - nextAttempts);
    if (remaining === 0) {
      throw new AppError(
        "Maximum OTP verification attempts exceeded. Please request a new code.",
        429,
        "OTP_MAX_ATTEMPTS",
        { remainingAttempts: 0 },
      );
    }
    throw new AppError(
      `Incorrect verification code. ${remaining} attempt(s) remaining.`,
      400,
      "INVALID_OTP",
      { remainingAttempts: remaining },
    );
  }

  return challenge;
}

async function createSessionBundle(user: PublicUser) {
  const { token: accessToken, expiresIn } = signAccessToken({
    uid: user.uid,
    role: user.role,
    phoneVerified: user.phoneVerified === true,
  });

  const rawSecret = generateOpaqueToken();
  const refreshTokenHash = hashOpaqueToken(rawSecret);
  const now = Date.now();
  const expiresAt = now + REFRESH_TOKEN_TTL_MS;

  await authRepository.saveRefreshSession({
    uid: user.uid,
    tokenHash: refreshTokenHash,
    expiresAt,
    ttl: Math.ceil(expiresAt / 1000) + 60,
    revokedAt: null,
    createdAt: new Date(now).toISOString(),
  });

  const customToken = await createFirebaseCustomToken(user.uid);
  const addresses =
    user.addresses ?? (await userRepository.getAddresses(user.uid));

  return {
    customToken,
    accessToken,
    refreshToken: `${user.uid}.${rawSecret}`,
    expiresIn,
    user: {
      ...user,
      addresses,
    },
  };
}

async function resolvePhoneOwnerState(phoneNumber: string): Promise<{
  owner: Awaited<ReturnType<typeof authRepository.getPhoneOwner>>;
  user: User | null;
  isActiveVerified: boolean;
  staleOwnerUid: string | null;
}> {
  const owner = await authRepository.getPhoneOwner(phoneNumber);
  if (!owner) {
    return {
      owner: null,
      user: null,
      isActiveVerified: false,
      staleOwnerUid: null,
    };
  }
  if (!owner.verified) {
    return {
      owner,
      user: null,
      isActiveVerified: false,
      staleOwnerUid: owner.uid ?? null,
    };
  }

  const user = await authRepository.getInternalUserById(owner.uid);
  const isOrphanOrZombie =
    !user ||
    (user.phoneVerified !== true &&
      !user.phoneNumber &&
      !user.passwordHash &&
      user.profileCompleted !== true) ||
    (user.phoneVerified === true &&
      Boolean(user.phoneNumber) &&
      user.phoneNumber !== phoneNumber);

  if (isOrphanOrZombie) {
    return {
      owner,
      user: null,
      isActiveVerified: false,
      staleOwnerUid: owner.uid,
    };
  }

  return {
    owner,
    user,
    isActiveVerified: true,
    staleOwnerUid: null,
  };
}

async function verifyLinkPassword(params: {
  currentUid: string; googleUid: string; phoneNumber: string; password: string; clientIp?: string;
}): Promise<User> {
  if (params.currentUid !== params.googleUid) {
    throw new AppError("This Google account is already linked.", 409, "ACCOUNT_ALREADY_LINKED");
  }
  const source = await userRepository.getRawProfileById(params.googleUid);
  if (!source || source.role !== "user" || source.isBlocked || source.linkedToUid ||
      !source.authProviders?.includes("google") || source.profileCompleted || source.phoneVerified || source.passwordHash || source.address) {
    throw new AppError("These accounts cannot be linked automatically. Sign in to the existing account.", 409, "ACCOUNT_LINK_CONFLICT");
  }
  await enforceRateLimit({ scope: "link_password", identifier: params.googleUid + ":" + params.phoneNumber, limit: 10, windowMs: 15 * 60 * 1000 });
  await enforceRateLimit({ scope: "ip_link_password", identifier: params.clientIp || "unknown", limit: 30, windowMs: 15 * 60 * 1000 });
  const { isActiveVerified, user: target } = await resolvePhoneOwnerState(params.phoneNumber);
  if (!isActiveVerified || !target || target.uid === source.uid || target.role !== "user" || target.isBlocked || target.linkedToUid || !target.phoneVerified) {
    throw new AppError("No available verified customer account owns this mobile number.", 409, "ACCOUNT_LINK_CONFLICT");
  }
  if (!target.passwordHash) throw new AppError("Set a password on the existing phone account before linking.", 400, "PASSWORD_NOT_SET");
  if (!await verifyPassword(params.password, target.passwordHash)) {
    throw new AppError("Incorrect password for the existing phone account.", 401, "INVALID_CREDENTIALS");
  }
  return target;
}

export const authService = {
  async checkPhoneAvailability(rawPhone: string, countryCode = "+91") {
    const phoneNumber = normalizePhoneToE164(rawPhone, countryCode);
    const { owner, user, isActiveVerified } =
      await resolvePhoneOwnerState(phoneNumber);

    if (!owner || (!isActiveVerified && owner.verified)) {
      return {
        phoneNumber,
        maskedPhone: maskPhoneNumber(phoneNumber),
        status: "available" as const,
        hasPassword: false,
      };
    }

    if (!owner.verified) {
      return {
        phoneNumber,
        maskedPhone: maskPhoneNumber(phoneNumber),
        status: "unverified" as const,
        hasPassword: false,
      };
    }

    return {
      phoneNumber,
      maskedPhone: maskPhoneNumber(phoneNumber),
      status: "verified" as const,
      hasPassword: Boolean(user?.passwordHash),
    };
  },

  async signupSendOtp(rawPhone: string, countryCode = "+91", clientIp = "") {
    const phoneNumber = normalizePhoneToE164(rawPhone, countryCode);
    const { owner, isActiveVerified } =
      await resolvePhoneOwnerState(phoneNumber);

    if (isActiveVerified) {
      throw new AppError(
        "This mobile number is already registered. Please log in instead.",
        409,
        "PHONE_ALREADY_REGISTERED",
      );
    }

    return issueOtpForPhone({
      purpose: "signup",
      phoneNumber,
      uid: owner && !owner.verified ? owner.uid : null,
      clientIp,
    });
  },

  async whatsappSignupSendOtp(
    rawPhone: string,
    countryCode = "+91",
    clientIp = "",
  ) {
    return this.signupSendOtp(rawPhone, countryCode, clientIp);
  },

  // Compatibility for installed clients that set the password after signing in.
  // New clients use signupVerifyOtp followed by signupComplete.
  async whatsappSignupVerifyOtp(params: {
    phoneNumber: string;
    countryCode?: string;
    otp: string;
    challengeId?: string;
    clientIp?: string;
  }) {
    if (env.ALLOW_LEGACY_WHATSAPP_SIGNUP === "false") {
      throw new AppError("Please update Maha to finish signing up.", 426, "APP_UPDATE_REQUIRED");
    }
    await enforceRateLimit({
      scope: "ip_otp_verify",
      identifier: params.clientIp || "unknown",
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });

    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );
    const { isActiveVerified, staleOwnerUid } =
      await resolvePhoneOwnerState(phoneNumber);
    if (isActiveVerified) {
      throw new AppError(
        "This mobile number is already registered. Please log in instead.",
        409,
        "PHONE_ALREADY_REGISTERED",
      );
    }

    const challenge = await verifyChallengeCode({
      purpose: "signup",
      phoneNumber,
      otp: params.otp,
      challengeId: params.challengeId,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const uid = `phone_${randomUUID()}`;
    const newUser: User = {
      id: uid,
      uid,
      name: "",
      fullName: "",
      email: "",
      notificationToken: "",
      role: "user",
      phoneNumber,
      phoneVerified: true,
      phoneVerifiedAt: nowIso,
      authProviders: ["phone"],
      passwordHash: null,
      photoURL: "",
      profileImage: "",
      address: null,
      profileCompleted: false,
      isBlocked: false,
      notificationsEnabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await authRepository.verifySignupOtpAndCreateUserTransaction({
      user: newUser,
      challengeId: challenge.challengeId ?? params.challengeId ?? null,
      staleOwnerUid,
      maxAttempts: challenge.maxAttempts,
      nowMs,
      nowIso,
    });

    const createdProfile = await userRepository.getUserWithAddresses(uid);
    if (!createdProfile) {
      throw new AppError(
        "Account created but profile could not be loaded",
        500,
        "USER_CREATE_FAILED",
      );
    }

    return createSessionBundle(createdProfile);
  },

  async getWhatsappChallengeStatus(params: {
    challengeId: string;
    phoneNumber: string;
    countryCode?: string;
  }) {
    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );
    const challenge = await authRepository.getOtpChallenge("signup", phoneNumber);
    if (!challenge || challenge.challengeId !== params.challengeId) {
      return {
        challengeId: params.challengeId,
        channel: "whatsapp" as const,
        deliveryStatus: "unknown" as const,
        deliveryErrorCode: null,
        updatedAt: null,
      };
    }

    return {
      challengeId: challenge.challengeId,
      channel: challenge.channel ?? "whatsapp",
      deliveryStatus: challenge.deliveryStatus ?? "accepted",
      deliveryErrorCode: challenge.deliveryErrorCode ?? null,
      updatedAt: challenge.deliveryUpdatedAt ?? challenge.createdAt ?? null,
    };
  },

  async signupVerifyOtp(
    rawPhone: string,
    countryCode = "+91",
    otp: string,
    clientIp = "",
    challengeId?: string,
  ) {
    await enforceRateLimit({
      scope: "ip_otp_verify",
      identifier: clientIp || "unknown",
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });

    const phoneNumber = normalizePhoneToE164(rawPhone, countryCode);
    const { isActiveVerified } = await resolvePhoneOwnerState(phoneNumber);
    if (isActiveVerified) {
      throw new AppError(
        "This mobile number is already registered. Please log in instead.",
        409,
        "PHONE_ALREADY_REGISTERED",
      );
    }

    const challenge = await verifyChallengeCode({
      purpose: "signup",
      phoneNumber,
      challengeId,
      otp,
    });

    const rawProof = generateOpaqueToken();
    const proofTokenHash = hashOpaqueToken(rawProof);
    const now = Date.now();
    const expiresAt = now + OTP_PROOF_EXPIRY_MS;

    await authRepository.consumeOtpAndCreateProof({
      challengeId: challenge.challengeId,
      maxAttempts: challenge.maxAttempts,
      nowMs: now,
      purpose: "signup",
      phoneNumber,
      uid: null,
      proofTokenHash,
      proofExpiresAt: expiresAt,
      proofTtl: Math.ceil(expiresAt / 1000) + 60,
      nowIso: new Date(now).toISOString(),
    });

    return {
      phoneNumber,
      maskedPhone: maskPhoneNumber(phoneNumber),
      phoneVerified: true,
      verificationToken: rawProof,
      expiresInSeconds: Math.round(OTP_PROOF_EXPIRY_MS / 1000),
    };
  },

  async signupComplete(params: {
    verificationToken: string;
    phoneNumber: string;
    countryCode?: string;
    password: string;
    confirmPassword: string;
  }) {
    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );

    if (params.password !== params.confirmPassword) {
      throw new AppError(
        "Passwords do not match.",
        400,
        "PASSWORD_MISMATCH",
      );
    }
    assertPasswordStrength(params.password);
    const passwordHash = await hashPassword(params.password);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const uid = `phone_${randomUUID()}`;
    const newUser: User = {
      id: uid,
      uid,
      name: "",
      fullName: "",
      email: "",
      notificationToken: "",
      role: "user",
      phoneNumber,
      phoneVerified: true,
      phoneVerifiedAt: nowIso,
      authProviders: ["phone"],
      passwordHash,
      photoURL: "",
      profileImage: "",
      address: null,
      profileCompleted: false,
      isBlocked: false,
      notificationsEnabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const { isActiveVerified, staleOwnerUid } =
      await resolvePhoneOwnerState(phoneNumber);
    if (isActiveVerified) {
      throw new AppError(
        "This mobile number is already registered. Please log in instead.",
        409,
        "PHONE_ALREADY_REGISTERED",
      );
    }

    const proofTokenHash = hashOpaqueToken(params.verificationToken);
    await authRepository.createPhoneUserTransaction({
      user: newUser,
      proofTokenHash,
      staleOwnerUid,
      nowMs,
      nowIso,
    });

    const createdProfile = await userRepository.getUserWithAddresses(uid);
    if (!createdProfile) {
      throw new AppError(
        "Account created but profile could not be loaded",
        500,
        "USER_CREATE_FAILED",
      );
    }

    return createSessionBundle(createdProfile);
  },

  async loginWithPhone(params: {
    phoneNumber: string;
    countryCode?: string;
    password: string;
    clientIp?: string;
  }) {
    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );

    await enforceRateLimit({
      scope: "ip_login",
      identifier: params.clientIp || "unknown",
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });

    await enforceRateLimit({
      scope: "login_fail",
      identifier: phoneNumber,
      limit: 5,
      windowMs: 15 * 60 * 1000,
      errorMessage:
        "Too many failed login attempts. Try again in a few minutes or reset your password.",
    });

    const { isActiveVerified, user: userRecord } =
      await resolvePhoneOwnerState(phoneNumber);
    if (!isActiveVerified || !userRecord) {
      throw new AppError(
        "No account found with this mobile number. Please sign up to create one.",
        404,
        "ACCOUNT_NOT_FOUND",
      );
    }

    if (!userRecord.passwordHash) {
      throw new AppError(
        "This mobile number has no password configured. Sign in with Google or use Forgot Password to set a password.",
        400,
        "PASSWORD_NOT_SET",
      );
    }

    const passwordMatches = await verifyPassword(
      params.password,
      userRecord.passwordHash,
    );
    if (!passwordMatches) {
      throw new AppError(
        "Incorrect password. Please try again.",
        401,
        "INVALID_CREDENTIALS",
      );
    }

    await authRepository.clearRateLimit("login_fail", phoneNumber);

    const existingProviders = userRecord.authProviders ?? [];
    if (!existingProviders.includes("phone")) {
      await userRepository.updateUserFields(userRecord.uid, {
        authProviders: [...existingProviders, "phone"],
      });
    }

    const publicProfile = await userRepository.getUserWithAddresses(userRecord.uid);
    if (!publicProfile) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    return createSessionBundle(publicProfile);
  },

  async forgotPasswordSendOtp(
    rawPhone: string,
    countryCode = "+91",
    clientIp = "",
  ) {
    const phoneNumber = normalizePhoneToE164(rawPhone, countryCode);
    const { isActiveVerified, user } =
      await resolvePhoneOwnerState(phoneNumber);

    if (!isActiveVerified || !user || !user.phoneVerified || user.phoneNumber !== phoneNumber) {
      throw new AppError(
        "No verified account found for this mobile number.",
        404,
        "ACCOUNT_NOT_FOUND",
      );
    }

    return issueOtpForPhone({
      purpose: "forgot_password",
      phoneNumber,
      uid: user.uid,
      clientIp,
    });
  },

  async forgotPasswordVerifyOtp(
    rawPhone: string,
    countryCode = "+91",
    otp: string,
    clientIp = "",
  ) {
    await enforceRateLimit({
      scope: "ip_otp_verify",
      identifier: clientIp || "unknown",
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });

    const phoneNumber = normalizePhoneToE164(rawPhone, countryCode);
    const challenge = await verifyChallengeCode({
      purpose: "forgot_password",
      phoneNumber,
      otp,
    });

    const rawReset = generateOpaqueToken();
    const resetHash = hashOpaqueToken(rawReset);
    const now = Date.now();
    const expiresAt = now + OTP_PROOF_EXPIRY_MS;

    await authRepository.consumeOtpAndCreateProof({
      challengeId: challenge.challengeId,
      maxAttempts: challenge.maxAttempts,
      nowMs: now,
      purpose: "forgot_password",
      phoneNumber,
      uid: challenge.uid ?? null,
      proofTokenHash: resetHash,
      proofExpiresAt: expiresAt,
      proofTtl: Math.ceil(expiresAt / 1000) + 60,
      nowIso: new Date(now).toISOString(),
    });

    return {
      phoneNumber,
      maskedPhone: maskPhoneNumber(phoneNumber),
      resetToken: rawReset,
      expiresInSeconds: Math.round(OTP_PROOF_EXPIRY_MS / 1000),
    };
  },

  async resetPassword(params: {
    resetToken: string;
    phoneNumber: string;
    countryCode?: string;
    password: string;
    confirmPassword: string;
  }) {
    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );

    if (params.password !== params.confirmPassword) {
      throw new AppError(
        "Passwords do not match.",
        400,
        "PASSWORD_MISMATCH",
      );
    }
    assertPasswordStrength(params.password);

    const { isActiveVerified, user: ownerUser } =
      await resolvePhoneOwnerState(phoneNumber);
    if (
      !isActiveVerified ||
      !ownerUser ||
      !ownerUser.phoneVerified ||
      ownerUser.phoneNumber !== phoneNumber
    ) {
      throw new AppError(
        "No verified account found for this mobile number.",
        404,
        "ACCOUNT_NOT_FOUND",
      );
    }

    const existingUser = await userRepository.getProfileById(ownerUser.uid);
    if (!existingUser) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const passwordHash = await hashPassword(params.password);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const providers = existingUser.authProviders ?? [];
    const nextProviders: AuthProvider[] = providers.includes("phone")
      ? providers
      : [...providers, "phone"];

    await authRepository.resetPasswordTransaction({
      uid: ownerUser.uid,
      phoneNumber,
      passwordHash,
      authProviders: nextProviders,
      proofTokenHash: hashOpaqueToken(params.resetToken),
      nowMs,
      nowIso,
    });

    await authRepository.revokeAllRefreshSessions(ownerUser.uid);

    return { reset: true };
  },

  async verifyPhoneSendOtp(params: {
    uid: string;
    phoneNumber: string;
    countryCode?: string;
    clientIp?: string;
  }) {
    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );

    const { isActiveVerified, user: ownerUser } =
      await resolvePhoneOwnerState(phoneNumber);
    if (isActiveVerified && ownerUser && ownerUser.uid !== params.uid) {
      throw new AppError(
        "This mobile number is already registered with another account.",
        409,
        "PHONE_ALREADY_IN_USE",
        { linkRequiresPassword: Boolean(ownerUser.passwordHash) },
      );
    }

    return issueOtpForPhone({
      purpose: "verify_phone",
      phoneNumber,
      uid: params.uid,
      clientIp: params.clientIp ?? "",
    });
  },

  async verifyPhoneConfirm(params: {
    uid: string;
    phoneNumber: string;
    countryCode?: string;
    otp: string;
    password?: string;
    confirmPassword?: string;
    clientIp?: string;
  }) {
    await enforceRateLimit({
      scope: "ip_otp_verify",
      identifier: params.clientIp || "unknown",
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });

    const phoneNumber = normalizePhoneToE164(
      params.phoneNumber,
      params.countryCode ?? "+91",
    );

    const currentUser = await userRepository.getProfileById(params.uid);
    if (!currentUser) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const { isActiveVerified, user: ownerUser, staleOwnerUid } =
      await resolvePhoneOwnerState(phoneNumber);
    if (isActiveVerified && ownerUser && ownerUser.uid !== params.uid) {
      throw new AppError(
        "This mobile number is already linked to another account.",
        409,
        "PHONE_ALREADY_IN_USE",
      );
    }

    let passwordHash: string | undefined;
    if (params.password) {
      if (params.password !== params.confirmPassword) {
        throw new AppError(
          "Passwords do not match.",
          400,
          "PASSWORD_MISMATCH",
        );
      }
      assertPasswordStrength(params.password);
      passwordHash = await hashPassword(params.password);
    }

    const challenge = await verifyChallengeCode({
      purpose: "verify_phone",
      phoneNumber,
      otp: params.otp,
      expectedUid: params.uid,
    });

    const nowIso = new Date().toISOString();
    await authRepository.consumeOtpOnly({
      challengeId: challenge.challengeId,
      purpose: "verify_phone",
      phoneNumber,
      nowIso,
    });

    const providers = currentUser.authProviders ?? ["google"];
    const nextProviders: AuthProvider[] =
      passwordHash && !providers.includes("phone")
        ? [...providers, "phone"]
        : providers;

    await authRepository.claimVerifiedPhoneTransaction({
      uid: params.uid,
      phoneNumber,
      previousPhoneNumber:
        currentUser.phoneVerified && currentUser.phoneNumber
          ? currentUser.phoneNumber
          : undefined,
      staleOwnerUid,
      authProviders: nextProviders,
      passwordHash,
      nowIso,
    });

    const updated = await userRepository.getUserWithAddresses(params.uid);
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return updated;
  },

  async setPasswordForVerifiedUser(params: {
    uid: string;
    password: string;
    confirmPassword: string;
  }) {
    const user = await userRepository.getProfileById(params.uid);
    if (!user) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    if (!user.phoneVerified) {
      throw new AppError(
        "Verify your mobile number via OTP before enabling password login.",
        403,
        "PHONE_VERIFICATION_REQUIRED",
      );
    }
    if (params.password !== params.confirmPassword) {
      throw new AppError(
        "Passwords do not match.",
        400,
        "PASSWORD_MISMATCH",
      );
    }
    assertPasswordStrength(params.password);
    const passwordHash = await hashPassword(params.password);
    const providers = user.authProviders ?? [];
    const nextProviders: AuthProvider[] = providers.includes("phone")
      ? providers
      : [...providers, "phone"];

    await authRepository.setUserPassword({
      uid: params.uid,
      passwordHash,
      authProviders: nextProviders,
      nowIso: new Date().toISOString(),
    });

    const updated = await userRepository.getUserWithAddresses(params.uid);
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return updated;
  },

  async sendLinkPhoneOtp(params: {
    currentUid: string; googleUid: string; phoneNumber: string;
    countryCode?: string; password: string; clientIp?: string;
  }) {
    const phoneNumber = normalizePhoneToE164(params.phoneNumber, params.countryCode ?? "+91");
    const phoneAccount = await verifyLinkPassword({ ...params, phoneNumber });
    return issueOtpForPhone({
      purpose: "link_phone", phoneNumber, uid: params.googleUid,
      targetUid: phoneAccount.uid, clientIp: params.clientIp ?? "",
    });
  },

  async linkExistingPhoneAccount(params: {
    currentUid: string; googleUid: string; googleEmail: string;
    phoneNumber: string; countryCode?: string; otp: string; password: string;
    challengeId: string; clientIp?: string;
  }) {
    const phoneNumber = normalizePhoneToE164(params.phoneNumber, params.countryCode ?? "+91");
    const phoneAccount = await verifyLinkPassword({ ...params, phoneNumber });
    const challenge = await verifyChallengeCode({
      purpose: "link_phone", phoneNumber, otp: params.otp,
      expectedUid: params.googleUid, challengeId: params.challengeId,
    });
    if (challenge.uid !== params.googleUid || challenge.targetUid !== phoneAccount.uid || challenge.challengeId !== params.challengeId) {
      throw new AppError("This code belongs to a different linking session. Request another OTP.", 403, "OTP_SESSION_MISMATCH");
    }
    await accountLinkRepository.link({
      googleUid: params.googleUid, targetUid: phoneAccount.uid, phoneNumber,
      passwordHash: phoneAccount.passwordHash!, googleEmail: params.googleEmail,
      challengeId: params.challengeId, nowMs: Date.now(),
    });
    await authRepository.clearRateLimit("link_password", params.googleUid + ":" + phoneNumber);
    const linkedProfile = await userRepository.getUserWithAddresses(phoneAccount.uid);
    if (!linkedProfile) throw new AppError("User not found", 404, "USER_NOT_FOUND");
    return createSessionBundle(linkedProfile);
  },

  async refreshSession(rawRefreshToken: string) {
    const dotIndex = rawRefreshToken.indexOf(".");
    if (dotIndex <= 0 || dotIndex >= rawRefreshToken.length - 1) {
      throw new AppError("Invalid refresh token", 401, "INVALID_REFRESH_TOKEN");
    }

    const uid = rawRefreshToken.slice(0, dotIndex);
    const secret = rawRefreshToken.slice(dotIndex + 1);
    const tokenHash = hashOpaqueToken(secret);

    const session = await authRepository.getRefreshSession(uid, tokenHash);
    if (!session || session.revokedAt || Date.now() > session.expiresAt) {
      throw new AppError(
        "Session expired. Please log in again.",
        401,
        "SESSION_EXPIRED",
      );
    }

    const user = await userRepository.getUserWithAddresses(uid);
    if (!user) {
      throw new AppError("User account not found", 404, "USER_NOT_FOUND");
    }

    await authRepository.revokeRefreshSession(uid, tokenHash);
    return createSessionBundle(user);
  },

  async logoutSession(uid: string, rawRefreshToken?: string) {
    if (rawRefreshToken) {
      const dotIndex = rawRefreshToken.indexOf(".");
      if (dotIndex > 0) {
        const secret = rawRefreshToken.slice(dotIndex + 1);
        await authRepository.revokeRefreshSession(uid, hashOpaqueToken(secret));
      }
      return;
    }
    await authRepository.revokeAllRefreshSessions(uid);
  },
};
