import { AppError } from "../middleware/errorHandler";

/**
 * Normalizes mobile phone numbers to strict E.164 format.
 * Defaults to India (+91) when a 10-digit local mobile number is provided.
 */
export function normalizePhoneToE164(
  rawPhone: string,
  defaultCountryCode = "+91",
): string {
  const cleaned = rawPhone.trim().replace(/[\s\-().]/g, "");
  if (!cleaned) {
    throw new AppError("Phone number is required", 400, "INVALID_PHONE_NUMBER");
  }

  let candidate = cleaned;
  if (candidate.startsWith("00")) {
    candidate = `+${candidate.slice(2)}`;
  }

  if (candidate.startsWith("+")) {
    const digits = candidate.slice(1);
    if (!/^[1-9]\d{7,14}$/.test(digits)) {
      throw new AppError(
        "Enter a valid phone number with country code",
        400,
        "INVALID_PHONE_NUMBER",
      );
    }
    if (candidate.startsWith("+91")) {
      const localDigits = digits.slice(2);
      if (!/^[6-9]\d{9}$/.test(localDigits)) {
        throw new AppError(
          "Enter a valid 10-digit Indian mobile number",
          400,
          "INVALID_PHONE_NUMBER",
        );
      }
    }
    return candidate;
  }

  const digitsOnly = candidate.replace(/\D/g, "");
  if (digitsOnly !== candidate) {
    throw new AppError(
      "Phone number contains invalid characters",
      400,
      "INVALID_PHONE_NUMBER",
    );
  }

  const normalizedCc = defaultCountryCode.startsWith("+")
    ? defaultCountryCode
    : `+${defaultCountryCode.replace(/\D/g, "")}`;

  if (normalizedCc === "+91") {
    if (/^[6-9]\d{9}$/.test(digitsOnly)) {
      return `+91${digitsOnly}`;
    }
    if (/^0[6-9]\d{9}$/.test(digitsOnly)) {
      return `+91${digitsOnly.slice(1)}`;
    }
    if (/^91[6-9]\d{9}$/.test(digitsOnly)) {
      return `+${digitsOnly}`;
    }
    throw new AppError(
      "Enter a valid 10-digit Indian mobile number",
      400,
      "INVALID_PHONE_NUMBER",
    );
  }

  const ccDigits = normalizedCc.slice(1);
  const localWithoutZero = digitsOnly.replace(/^0+/, "");
  const combined = `${ccDigits}${localWithoutZero}`;
  if (!/^[1-9]\d{7,14}$/.test(combined)) {
    throw new AppError(
      "Enter a valid phone number",
      400,
      "INVALID_PHONE_NUMBER",
    );
  }
  return `+${combined}`;
}

export function tryNormalizePhoneToE164(
  rawPhone?: string | null,
  defaultCountryCode = "+91",
): string | null {
  if (!rawPhone || !rawPhone.trim()) return null;
  try {
    return normalizePhoneToE164(rawPhone, defaultCountryCode);
  } catch {
    return null;
  }
}

export function maskPhoneNumber(e164: string): string {
  const trimmed = e164.trim();
  if (trimmed.length <= 4) return "****";
  // Preserve 1-to-3 digit calling code when length suggests a full E.164 number
  const ccLen =
    trimmed.startsWith("+") && trimmed.length >= 12
      ? trimmed.length - 10
      : trimmed.startsWith("+")
        ? Math.min(3, trimmed.length - 4)
        : 0;
  const prefix = ccLen > 0 ? trimmed.slice(0, ccLen) : "";
  const rest = trimmed.slice(prefix.length);
  if (rest.length <= 4) {
    return `${prefix} ****`.trim();
  }
  const visibleTail = rest.slice(-4);
  const maskedBody = "*".repeat(rest.length - 4);
  return `${prefix ? `${prefix} ` : ""}${maskedBody}${visibleTail}`;
}
