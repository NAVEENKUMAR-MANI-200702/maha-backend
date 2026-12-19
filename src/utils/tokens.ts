import crypto from "node:crypto";
import { env } from "../config/env";
import { AppError } from "../middleware/errorHandler";
import { OtpPurpose, UserRole } from "../models/domain";

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const ISSUER = "mahaas-backend";

let ephemeralDevSecret: string | null = null;
function getFallbackDevSecret(): string {
  if (!ephemeralDevSecret) {
    // Non-production convenience fallback when env secrets are omitted locally/in tests
    ephemeralDevSecret = crypto
      .createHash("sha256")
      .update(`${env.DYNAMODB_TABLE_NAME}:${env.AWS_REGION}:${env.FIREBASE_PROJECT_ID ?? "dev"}`)
      .digest("hex");
  }
  return ephemeralDevSecret;
}

function resolveSecret(configured: string | undefined, name: string): string {
  if (configured && configured.trim().length >= 16) {
    return configured.trim();
  }
  if (env.NODE_ENV === "production") {
    throw new AppError(
      `${name} must be configured in production`,
      500,
      "SERVER_MISCONFIGURED",
    );
  }
  return getFallbackDevSecret();
}

export const TEST_FIXED_OTP = "000000";

export function generateOtpCode(providerOverride?: string): string {
  const activeProvider =
    providerOverride ?? process.env.SMS_PROVIDER ?? env.SMS_PROVIDER;
  const activeNodeEnv = process.env.NODE_ENV ?? env.NODE_ENV;

  if (activeProvider === "test-fixed" && activeNodeEnv !== "production") {
    return TEST_FIXED_OTP;
  }

  return String(crypto.randomInt(100000, 1000000));
}

export function generateSalt(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function hashOtpCode(params: {
  otp: string;
  salt: string;
  purpose: OtpPurpose;
  phoneNumber: string;
}): string {
  const secret = resolveSecret(env.OTP_HMAC_SECRET, "OTP_HMAC_SECRET");
  return crypto
    .createHmac("sha256", secret)
    .update(`${params.salt}:${params.purpose}:${params.phoneNumber}:${params.otp}`)
    .digest("hex");
}

export function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function timingSafeUtf8Equals(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashOpaqueToken(token: string): string {
  const secret = resolveSecret(env.AUTH_TOKEN_SECRET, "AUTH_TOKEN_SECRET");
  return crypto.createHmac("sha256", secret).update(token).digest("hex");
}

export interface BackendAccessTokenPayload {
  iss: string;
  sub: string;
  role: UserRole;
  phoneVerified: boolean;
  iat: number;
  exp: number;
}

function base64UrlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

export function signAccessToken(params: {
  uid: string;
  role: UserRole;
  phoneVerified: boolean;
  ttlSeconds?: number;
}): { token: string; expiresIn: number } {
  const secret = resolveSecret(env.AUTH_TOKEN_SECRET, "AUTH_TOKEN_SECRET");
  const now = Math.floor(Date.now() / 1000);
  const ttlSeconds = params.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
  const header = base64UrlEncodeJson({ alg: "HS256", typ: "JWT" });
  const payload = base64UrlEncodeJson({
    iss: ISSUER,
    sub: params.uid,
    role: params.role,
    phoneVerified: params.phoneVerified,
    iat: now,
    exp: now + ttlSeconds,
  } satisfies BackendAccessTokenPayload);

  const signingInput = `${header}.${payload}`;
  const signature = crypto
    .createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");

  return { token: `${signingInput}.${signature}`, expiresIn: ttlSeconds };
}

export function isBackendIssuedToken(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as { iss?: unknown };
    return payload?.iss === ISSUER;
  } catch {
    return false;
  }
}

export function verifyBackendAccessToken(
  token: string,
): BackendAccessTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerPart, payloadPart, signaturePart] = parts;
  const secret = resolveSecret(env.AUTH_TOKEN_SECRET, "AUTH_TOKEN_SECRET");
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest("base64url");

  const sigBuf = Buffer.from(signaturePart, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerPart, "base64url").toString("utf8"),
    ) as { alg?: string; typ?: string };
    if (header.alg !== "HS256") return null;

    const payload = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8"),
    ) as BackendAccessTokenPayload;
    const now = Math.floor(Date.now() / 1000);
    if (
      payload.iss !== ISSUER ||
      !payload.sub ||
      typeof payload.exp !== "number" ||
      payload.exp <= now
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
