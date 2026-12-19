import { getWhatsAppConfig, WhatsAppRuntimeConfig } from "../../config/ssmConfig";
import { AppError } from "../../middleware/errorHandler";
import { OtpPurpose } from "../../models/domain";
import { maskPhoneNumber } from "../../utils/phone";

export interface SendWhatsAppOtpParams {
  phoneNumber: string;
  otp: string;
  purpose: OtpPurpose;
  expiresInMinutes: number;
}

export interface SendWhatsAppOtpResult {
  provider: "whatsapp";
  channel: "whatsapp";
  messageId: string;
  deliveryStatus: "accepted";
}

interface MetaGraphSuccessResponse {
  messaging_product?: string;
  contacts?: Array<{ input?: string; wa_id?: string }>;
  messages?: Array<{ id?: string; message_status?: string }>;
}

interface MetaGraphErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

const REQUEST_TIMEOUT_MS = 8000;
const MAX_SEND_ATTEMPTS = 2;
const RETRY_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRecipientForMeta(e164Phone: string): string {
  return e164Phone.replace(/^\+/, "");
}

function isRetryableStatus(status: number, metaCode?: number): boolean {
  if (status === 429 || metaCode === 130429) return true;
  return status >= 500 && status <= 599;
}

function mapMetaApiError(
  status: number,
  metaError?: MetaGraphErrorPayload["error"],
): AppError {
  const code = metaError?.code;
  const subcode = metaError?.error_subcode;

  if (status === 429 || code === 130429 || code === 80007) {
    return new AppError(
      "WhatsApp service is temporarily busy. Please try again in a moment.",
      429,
      "WHATSAPP_RATE_LIMITED",
    );
  }

  if (code === 131026 || code === 131051 || code === 131047 || code === 131000) {
    return new AppError(
      "We could not deliver the OTP to this WhatsApp number. Please confirm WhatsApp is active on this number.",
      400,
      "WHATSAPP_UNDELIVERABLE",
      { metaCode: code },
    );
  }

  if (
    code === 132000 ||
    code === 132001 ||
    code === 132005 ||
    code === 132012 ||
    code === 132015 ||
    subcode === 2388093
  ) {
    return new AppError(
      "WhatsApp OTP template configuration is invalid or inactive.",
      502,
      "WHATSAPP_TEMPLATE_ERROR",
      { metaCode: code },
    );
  }

  if (status === 401 || status === 403 || code === 190 || code === 10) {
    return new AppError(
      "WhatsApp authentication service is temporarily unavailable.",
      503,
      "WHATSAPP_AUTH_ERROR",
    );
  }

  return new AppError(
    "Unable to send WhatsApp verification code right now. Please try again.",
    502,
    "WHATSAPP_API_ERROR",
  );
}

function buildTemplateRequestBody(
  phoneNumber: string,
  otp: string,
  config: WhatsAppRuntimeConfig,
) {
  const components: Array<Record<string, unknown>> = [
    {
      type: "body",
      parameters: [{ type: "text", text: otp }],
    },
  ];

  if (config.templateButtonType === "copy_code") {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: otp }],
    });
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formatRecipientForMeta(phoneNumber),
    type: "template",
    template: {
      name: config.templateName,
      language: { code: config.templateLanguage },
      components,
    },
  };
}

export const whatsappClient = {
  async sendAuthenticationOtp(
    params: SendWhatsAppOtpParams,
  ): Promise<SendWhatsAppOtpResult> {
    const config = await getWhatsAppConfig({ requireSendCredentials: true });
    const endpoint = `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
    const payload = buildTemplateRequestBody(params.phoneNumber, params.otp, config);
    const masked = maskPhoneNumber(params.phoneNumber);

    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        const isAbort =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        console.warn("[WhatsAppClient] Transport error dispatching OTP", {
          maskedPhone: masked,
          purpose: params.purpose,
          attempt,
          isTimeout: isAbort,
        });

        if (attempt < MAX_SEND_ATTEMPTS) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }

        throw new AppError(
          isAbort
            ? "WhatsApp service timed out while sending OTP. Please try again."
            : "Network error while contacting WhatsApp service. Please try again.",
          isAbort ? 504 : 502,
          isAbort ? "WHATSAPP_TIMEOUT" : "WHATSAPP_NETWORK_ERROR",
        );
      }

      const rawText = await response.text().catch(() => "");
      let parsedBody: unknown = null;
      if (rawText) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = null;
        }
      }

      if (!response.ok) {
        const errPayload = (parsedBody ?? {}) as MetaGraphErrorPayload;
        const metaCode = errPayload.error?.code;
        console.warn("[WhatsAppClient] Meta API returned non-OK status", {
          maskedPhone: masked,
          purpose: params.purpose,
          httpStatus: response.status,
          metaCode,
          fbtraceId: errPayload.error?.fbtrace_id,
          attempt,
        });

        if (
          attempt < MAX_SEND_ATTEMPTS &&
          isRetryableStatus(response.status, metaCode)
        ) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }

        throw mapMetaApiError(response.status, errPayload.error);
      }

      const successData = (parsedBody ?? {}) as MetaGraphSuccessResponse;
      const messageId = successData.messages?.[0]?.id;
      if (typeof messageId !== "string" || !messageId.trim()) {
        console.error("[WhatsAppClient] Meta API response missing messages[0].id", {
          maskedPhone: masked,
          purpose: params.purpose,
        });
        throw new AppError(
          "WhatsApp delivery could not be confirmed. Please try again.",
          502,
          "WHATSAPP_INVALID_RESPONSE",
        );
      }

      console.info("[WhatsAppClient] WhatsApp OTP accepted by Meta API", {
        maskedPhone: masked,
        purpose: params.purpose,
        messageStatus: successData.messages?.[0]?.message_status ?? "accepted",
      });

      return {
        provider: "whatsapp",
        channel: "whatsapp",
        messageId,
        deliveryStatus: "accepted",
      };
    }

    throw new AppError(
      "Unable to send WhatsApp verification code.",
      502,
      "WHATSAPP_API_ERROR",
    );
  },
};
