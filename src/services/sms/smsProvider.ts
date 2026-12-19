import { env } from "../../config/env";
import { AppError } from "../../middleware/errorHandler";
import {
  OtpDeliveryChannel,
  OtpDeliveryStatus,
  OtpPurpose,
} from "../../models/domain";
import { maskPhoneNumber } from "../../utils/phone";
import { whatsappClient } from "../whatsapp/whatsappClient";

export interface SendOtpSmsParams {
  phoneNumber: string;
  otp: string;
  purpose: OtpPurpose;
  expiresInMinutes: number;
}

export interface SendOtpSmsResult {
  provider: string;
  channel?: OtpDeliveryChannel;
  messageId?: string;
  deliveryStatus?: OtpDeliveryStatus;
}

export interface SmsProvider {
  sendOtp(params: SendOtpSmsParams): Promise<SendOtpSmsResult>;
}

/**
 * Non-production mock OTP provider used strictly for automated/offline tests.
 */
export class TestFixedOtpSmsProvider implements SmsProvider {
  async sendOtp(params: SendOtpSmsParams): Promise<SendOtpSmsResult> {
    const masked = maskPhoneNumber(params.phoneNumber);
    console.info(
      `[OTP:${env.NODE_ENV}] Issued test OTP challenge for ${masked} (purpose=${params.purpose})`,
    );
    return {
      provider: "test-fixed",
      channel: "test-fixed",
      messageId: `test-otp-${Date.now()}`,
      deliveryStatus: "accepted",
    };
  }
}

export class WhatsAppOtpProvider implements SmsProvider {
  async sendOtp(params: SendOtpSmsParams): Promise<SendOtpSmsResult> {
    return whatsappClient.sendAuthenticationOtp(params);
  }
}

export const smsProviderRegistry = {
  getProvider(): SmsProvider {
    const activeProvider = process.env.SMS_PROVIDER ?? env.SMS_PROVIDER;
    const activeNodeEnv = process.env.NODE_ENV ?? env.NODE_ENV;

    if (activeProvider === "disabled") {
      throw new AppError(
        "OTP verification is currently disabled on this server",
        503,
        "OTP_SERVICE_DISABLED",
      );
    }

    if (activeProvider === "whatsapp") {
      return new WhatsAppOtpProvider();
    }

    if (activeNodeEnv === "production") {
      throw new AppError(
        "WhatsApp OTP provider must be enabled in production",
        500,
        "SERVER_MISCONFIGURED",
      );
    }

    return new TestFixedOtpSmsProvider();
  },
};
