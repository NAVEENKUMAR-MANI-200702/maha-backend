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
  DYNAMODB_TABLE_NAME: z.string().min(1).default("maha-stagingDb"),
  DYNAMODB_ENDPOINT: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  SMS_PROVIDER: z.enum(["test-fixed", "disabled"]).default("test-fixed"),
  OTP_HMAC_SECRET: z.string().optional(),
  AUTH_TOKEN_SECRET: z.string().optional(),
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
