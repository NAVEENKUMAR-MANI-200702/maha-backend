import { env } from "../../config/env";
import { AppError } from "../../middleware/errorHandler";
import { OtpPurpose } from "../../models/domain";
import { maskPhoneNumber } from "../../utils/phone";

export interface SendOtpSmsParams {
  phoneNumber: string;
  otp: string;
  purpose: OtpPurpose;
  expiresInMinutes: number;
}

export interface SendOtpSmsResult {
  provider: string;
  messageId?: string;
}

export interface SmsProvider {
  sendOtp(params: SendOtpSmsParams): Promise<SendOtpSmsResult>;
}

/**
 * Temporary test-mode OTP provider used until a production SMS provider
 * (e.g., AWS End User Messaging, MSG91, Twilio) is chosen and wired in.
 */
export class TestFixedOtpSmsProvider implements SmsProvider {
  async sendOtp(params: SendOtpSmsParams): Promise<SendOtpSmsResult> {
    const masked = maskPhoneNumber(params.phoneNumber);
    console.info(
      `[OTP:${env.NODE_ENV}] Issued test OTP challenge for ${masked} (purpose=${params.purpose})`,
    );
    return {
      provider: "test-fixed",
      messageId: `test-otp-${Date.now()}`,
    };
  }
}

export const smsProviderRegistry = {
  getProvider(): SmsProvider {
    if (env.SMS_PROVIDER === "disabled") {
      throw new AppError(
        "OTP verification is currently disabled on this server",
        503,
        "SMS_DISABLED",
      );
    }

    return new TestFixedOtpSmsProvider();
  },
};
