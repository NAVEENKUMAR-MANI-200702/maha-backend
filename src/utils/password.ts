import bcrypt from "bcryptjs";
import { AppError } from "../middleware/errorHandler";

const BCRYPT_COST = 12;

export interface PasswordValidationResult {
  valid: boolean;
  errors: string[];
}

export function validatePasswordStrength(
  password: string,
): PasswordValidationResult {
  const errors: string[] = [];

  if (typeof password !== "string" || password.length < 8) {
    errors.push("Password must be at least 8 characters long.");
  }
  if (password.length > 128) {
    errors.push("Password must be 128 characters or fewer.");
  }
  if (!/[a-z]/.test(password)) {
    errors.push("Include at least one lowercase letter.");
  }
  if (!/[A-Z]/.test(password)) {
    errors.push("Include at least one uppercase letter.");
  }
  if (!/\d/.test(password)) {
    errors.push("Include at least one number.");
  }
  if (!/[^A-Za-z0-9\s]/.test(password)) {
    errors.push("Include at least one special character.");
  }

  return { valid: errors.length === 0, errors };
}

export function assertPasswordStrength(password: string): void {
  const check = validatePasswordStrength(password);
  if (!check.valid) {
    throw new AppError(check.errors[0], 400, "WEAK_PASSWORD", {
      requirements: check.errors,
    });
  }
}

export async function hashPassword(password: string): Promise<string> {
  assertPasswordStrength(password);
  return bcrypt.hash(password, BCRYPT_COST);
}

export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  if (!password || !hash) return false;
  return bcrypt.compare(password, hash);
}
