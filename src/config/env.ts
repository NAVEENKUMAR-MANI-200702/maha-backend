import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z
    .enum(["development", "staging", "test", "production"])
    .default("development"),
  CORS_ORIGIN: z.string().default("*"),
  AWS_REGION: z.string().min(1).default("ap-south-1"),
  MONGODB_URI: z.string().trim().min(1).optional(),
  MONGODB_DB_NAME: z.string().regex(/^[A-Za-z0-9_-]+$/).default("maha_dairy_development"),
  MONGODB_MAX_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(5),
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  SMS_PROVIDER: z.enum(["whatsapp", "test-fixed", "disabled"]).default("test-fixed"),
  ALLOW_LEGACY_WHATSAPP_SIGNUP: z.enum(["true", "false"]).default("true"),
  OTP_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(30).default(10),
  WHATSAPP_SSM_PARAM_NAME: z.string().optional(),
  META_GRAPH_API_VERSION: z.string().trim().min(1).default("v21.0"),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_TEMPLATE_NAME: z.string().trim().min(1).default("otp_auth"),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().trim().min(1).default("en"),
  WHATSAPP_TEMPLATE_BUTTON_TYPE: z
    .enum(["copy_code", "none"])
    .default("copy_code"),
  META_APP_SECRET: z.string().optional(),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  ENABLE_SMS_FALLBACK: z.enum(["true", "false"]).default("false"),
  OTP_HMAC_SECRET: z.string().optional(),
  AUTH_TOKEN_SECRET: z.string().optional(),
  MEDIA_S3_BUCKET: z.string().trim().optional(),
  MEDIA_PUBLIC_BASE_URL: z.string().trim().optional(),
  // Optional self-hosted routing adapters (disabled by default; never auto-calls public demo servers).
  OSRM_BASE_URL: z.string().trim().optional(),
  VROOM_BASE_URL: z.string().trim().optional(),
  ALLOW_PUBLIC_ROUTING_SERVERS: z.enum(["true", "false"]).default("false"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(
    "Invalid environment variables:",
    parsed.error.flatten().fieldErrors,
  );
  throw new Error("Invalid environment configuration");
}

export const env = parsed.data;
