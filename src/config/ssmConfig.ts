import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { env } from "./env";
import { AppError } from "../middleware/errorHandler";

export interface WhatsAppRuntimeConfig {
  graphApiVersion: string;
  phoneNumberId: string;
  businessAccountId: string;
  accessToken: string;
  templateName: string;
  templateLanguage: string;
  templateButtonType: "copy_code" | "none";
  appSecret: string;
  webhookVerifyToken: string;
}

interface RawSsmSecretPayload {
  graphApiVersion?: unknown;
  META_GRAPH_API_VERSION?: unknown;
  phoneNumberId?: unknown;
  WHATSAPP_PHONE_NUMBER_ID?: unknown;
  businessAccountId?: unknown;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: unknown;
  accessToken?: unknown;
  WHATSAPP_ACCESS_TOKEN?: unknown;
  templateName?: unknown;
  WHATSAPP_TEMPLATE_NAME?: unknown;
  templateLanguage?: unknown;
  WHATSAPP_TEMPLATE_LANGUAGE?: unknown;
  templateButtonType?: unknown;
  WHATSAPP_TEMPLATE_BUTTON_TYPE?: unknown;
  appSecret?: unknown;
  META_APP_SECRET?: unknown;
  webhookVerifyToken?: unknown;
  WHATSAPP_WEBHOOK_VERIFY_TOKEN?: unknown;
}

const SSM_CACHE_TTL_MS = 10 * 60 * 1000;

let ssmClient: SSMClient | null = null;
let cachedSsmPayload: RawSsmSecretPayload | null = null;
let cacheExpiresAt = 0;
let inFlightSsmFetch: Promise<RawSsmSecretPayload> | null = null;

function getSsmClient(): SSMClient {
  if (!ssmClient) {
    ssmClient = new SSMClient({ region: env.AWS_REGION });
  }
  return ssmClient;
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pickFirstString(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const cleaned = cleanString(candidate);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return "";
}

async function fetchSsmSecretPayload(paramName: string): Promise<RawSsmSecretPayload> {
  const now = Date.now();
  if (cachedSsmPayload && now < cacheExpiresAt) {
    return cachedSsmPayload;
  }

  if (inFlightSsmFetch) {
    return inFlightSsmFetch;
  }

  inFlightSsmFetch = (async () => {
    try {
      const result = await getSsmClient().send(
        new GetParameterCommand({
          Name: paramName,
          WithDecryption: true,
        }),
      );
      const rawValue = result.Parameter?.Value;
      if (!rawValue) {
        throw new AppError(
          "WhatsApp configuration parameter is empty",
          500,
          "WHATSAPP_MISCONFIGURED",
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawValue);
      } catch {
        throw new AppError(
          "WhatsApp configuration parameter is not valid JSON",
          500,
          "WHATSAPP_MISCONFIGURED",
        );
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AppError(
          "WhatsApp configuration parameter must be a JSON object",
          500,
          "WHATSAPP_MISCONFIGURED",
        );
      }

      cachedSsmPayload = parsed as RawSsmSecretPayload;
      cacheExpiresAt = Date.now() + SSM_CACHE_TTL_MS;
      return cachedSsmPayload;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      console.error("[WhatsAppConfig] Failed to load SSM parameter", {
        paramName,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      throw new AppError(
        "WhatsApp service credentials could not be loaded",
        503,
        "WHATSAPP_CONFIG_UNAVAILABLE",
      );
    } finally {
      inFlightSsmFetch = null;
    }
  })();

  return inFlightSsmFetch;
}

export function resetWhatsAppConfigCache(): void {
  cachedSsmPayload = null;
  cacheExpiresAt = 0;
  inFlightSsmFetch = null;
}

export async function getWhatsAppConfig(
  options: { requireSendCredentials?: boolean } = {},
): Promise<WhatsAppRuntimeConfig> {
  const paramName = pickFirstString(
    process.env.WHATSAPP_SSM_PARAM_NAME,
    env.WHATSAPP_SSM_PARAM_NAME,
  );
  const ssmData = paramName ? await fetchSsmSecretPayload(paramName) : {};

  const rawButtonType = pickFirstString(
    ssmData.templateButtonType,
    ssmData.WHATSAPP_TEMPLATE_BUTTON_TYPE,
    process.env.WHATSAPP_TEMPLATE_BUTTON_TYPE,
    env.WHATSAPP_TEMPLATE_BUTTON_TYPE,
    "copy_code",
  );

  const config: WhatsAppRuntimeConfig = {
    graphApiVersion: pickFirstString(
      ssmData.graphApiVersion,
      ssmData.META_GRAPH_API_VERSION,
      process.env.META_GRAPH_API_VERSION,
      env.META_GRAPH_API_VERSION,
      "v21.0",
    ),
    phoneNumberId: pickFirstString(
      ssmData.phoneNumberId,
      ssmData.WHATSAPP_PHONE_NUMBER_ID,
      process.env.WHATSAPP_PHONE_NUMBER_ID,
      env.WHATSAPP_PHONE_NUMBER_ID,
    ),
    businessAccountId: pickFirstString(
      ssmData.businessAccountId,
      ssmData.WHATSAPP_BUSINESS_ACCOUNT_ID,
      process.env.WHATSAPP_BUSINESS_ACCOUNT_ID,
      env.WHATSAPP_BUSINESS_ACCOUNT_ID,
    ),
    accessToken: pickFirstString(
      ssmData.accessToken,
      ssmData.WHATSAPP_ACCESS_TOKEN,
      process.env.WHATSAPP_ACCESS_TOKEN,
      env.WHATSAPP_ACCESS_TOKEN,
    ),
    templateName: pickFirstString(
      ssmData.templateName,
      ssmData.WHATSAPP_TEMPLATE_NAME,
      process.env.WHATSAPP_TEMPLATE_NAME,
      env.WHATSAPP_TEMPLATE_NAME,
      "otp_auth",
    ),
    templateLanguage: pickFirstString(
      ssmData.templateLanguage,
      ssmData.WHATSAPP_TEMPLATE_LANGUAGE,
      process.env.WHATSAPP_TEMPLATE_LANGUAGE,
      env.WHATSAPP_TEMPLATE_LANGUAGE,
      "en",
    ),
    templateButtonType: rawButtonType === "none" ? "none" : "copy_code",
    appSecret: pickFirstString(
      ssmData.appSecret,
      ssmData.META_APP_SECRET,
      process.env.META_APP_SECRET,
      env.META_APP_SECRET,
    ),
    webhookVerifyToken: pickFirstString(
      ssmData.webhookVerifyToken,
      ssmData.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
      env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
    ),
  };

  if (
    options.requireSendCredentials &&
    (!config.phoneNumberId || !config.accessToken || !config.templateName)
  ) {
    throw new AppError(
      "WhatsApp messaging service is not configured on this server",
      503,
      "WHATSAPP_MISCONFIGURED",
    );
  }

  return config;
}
