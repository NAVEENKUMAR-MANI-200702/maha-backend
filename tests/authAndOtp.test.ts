import { mockMongoFromLegacyFixtures } from "./helpers/mongoStore";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { authRepository } from "../src/repositories/authRepository";
import * as baseRepo from "../scripts/dynamodb/legacy/baseRepository";
import {
  smsProviderRegistry,
  TestFixedOtpSmsProvider,
} from "../src/services/sms/smsProvider";
import { TEST_FIXED_OTP, generateOtpCode } from "../src/utils/tokens";
import { normalizePhoneToE164, maskPhoneNumber } from "../src/utils/phone";

function invokeApp(
  app: ReturnType<typeof createApp>,
  options: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter() as any;
    req.method = options.method;
    req.url = options.url;
    req.originalUrl = options.url;
    req.ip = "127.0.0.1";
    req.headers = Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    req.connection = {};
    req.socket = {};

    if (options.body !== undefined) {
      req.headers["content-type"] = "application/json";
      req._body = true;
      req.body = JSON.parse(JSON.stringify(options.body));
    }

    const chunks: Buffer[] = [];
    const resHeaders: Record<string, string> = {};
    const res = new EventEmitter() as any;
    res.statusCode = 200;
    res.locals = {};
    res.setHeader = (name: string, value: string) => {
      resHeaders[name.toLowerCase()] = value;
    };
    res.getHeader = (name: string) => resHeaders[name.toLowerCase()];
    res.removeHeader = (name: string) => {
      delete resHeaders[name.toLowerCase()];
    };
    res.writeHead = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.write = (chunk: any) => {
      if (chunk)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk?: any) => {
      if (chunk)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: any = raw;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        // leave raw
      }
      resolve({ status: res.statusCode, body: parsed });
    };

    app(req, res, (err: any) => {
      if (err) reject(err);
    });

    process.nextTick(() => {
      if (options.body !== undefined) {
        req.emit("data", Buffer.from(JSON.stringify(options.body)));
      }
      req.emit("end");
    });
  });
}

function createInMemoryDynamoStore() {
  const table = new Map<string, Record<string, unknown>>();
  const keyStr = (k: { PK: string; SK: string }) => `${k.PK}|${k.SK}`;

  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  const strip = <T>(raw: Record<string, unknown>): T => {
    const out: Record<string, unknown> = {};
    const skip = new Set([
      "PK",
      "SK",
      "GSI1PK",
      "GSI1SK",
      "GSI2PK",
      "GSI2SK",
      "GSI3PK",
      "GSI3SK",
      "entityType",
      "ttl",
    ]);
    for (const [k, v] of Object.entries(raw)) {
      if (!skip.has(k)) out[k] = v;
    }
    return clone(out) as T;
  };

  function checkCondition(
    existing: Record<string, unknown> | undefined,
    cond?: string,
    values?: Record<string, unknown>,
    names?: Record<string, string>,
  ): boolean {
    if (!cond) return true;
    if (cond === "attribute_not_exists(PK)") return !existing;
    if (cond === "attribute_exists(PK)") return Boolean(existing);
    if (cond.startsWith("attribute_not_exists(PK) OR verified = :falseVal")) {
      if (!existing || existing.verified === values?.[":falseVal"]) {
        return true;
      }
      const ownerAttr = names?.["#ownerUid"] ?? "uid";
      return Object.entries(values ?? {}).some(
        ([k, v]) => k.startsWith(":allowedUid") && existing[ownerAttr] === v,
      );
    }
    if (cond === "#c < :limit") {
      const attr = names?.["#c"] ?? "count";
      return Boolean(
        existing && Number(existing[attr] ?? 0) < Number(values?.[":limit"] ?? 0),
      );
    }
    if (cond.includes("attribute_not_exists(consumedAt)")) {
      if (!existing) return false;
      const notConsumed =
        existing.consumedAt === undefined || existing.consumedAt === null;
      if (!notConsumed) return false;
      if (values?.[":purpose"] && existing.purpose !== values[":purpose"]) {
        return false;
      }
      if (values?.[":phone"] && existing.phoneNumber !== values[":phone"]) {
        return false;
      }
      if (
        values?.[":nowMs"] !== undefined &&
        Number(existing.expiresAt ?? 0) <= Number(values[":nowMs"])
      ) {
        return false;
      }
      return true;
    }
    if (
      cond ===
      "attribute_exists(PK) AND phoneNumber = :phone AND phoneVerified = :trueVal"
    ) {
      return Boolean(
        existing &&
          existing.phoneNumber === values?.[":phone"] &&
          existing.phoneVerified === values?.[":trueVal"],
      );
    }
    return true;
  }

  function applyUpdate(
    item: Record<string, unknown>,
    expr: string,
    values: Record<string, unknown> = {},
    names: Record<string, string> = {},
  ) {
    const [setPart, removePart] = expr.split(" REMOVE ");
    const cleanSet = setPart.replace(/^SET\s+/i, "").trim();
    if (cleanSet) {
      for (const clause of cleanSet.split(",")) {
        const trimmed = clause.trim();
        const incMatch = trimmed.match(/^([#\w]+)\s*=\s*\1\s*\+\s*(:\w+)$/);
        if (incMatch) {
          const attr = names[incMatch[1]] ?? incMatch[1];
          item[attr] = Number(item[attr] ?? 0) + Number(values[incMatch[2]] ?? 0);
          continue;
        }
        const assignMatch = trimmed.match(/^([#\w]+)\s*=\s*(:\w+)$/);
        if (assignMatch) {
          const attr = names[assignMatch[1]] ?? assignMatch[1];
          item[attr] = clone(values[assignMatch[2]]);
        }
      }
    }
    if (removePart) {
      for (const token of removePart.split(",")) {
        const attr = names[token.trim()] ?? token.trim();
        delete item[attr];
      }
    }
  }

  function wireMocks() {
    mockMongoFromLegacyFixtures(table);
    vi.spyOn(baseRepo, "getItem").mockImplementation(async <T>(key: baseRepo.DynamoKey) => {
      const found = table.get(keyStr(key));
      return found ? strip<T>(found) : null;
    });

    vi.spyOn(baseRepo, "getRawItem").mockImplementation(async (key) => {
      const found = table.get(keyStr(key));
      return found ? clone(found) : null;
    });

    vi.spyOn(baseRepo, "putItem").mockImplementation(async (item, cond) => {
      const k = keyStr(item as baseRepo.DynamoKey);
      const existing = table.get(k);
      if (!checkCondition(existing, cond)) {
        const err = new Error("ConditionalCheckFailedException");
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
      table.set(k, clone(item));
    });

    vi.spyOn(baseRepo, "updateItem").mockImplementation(async (params) => {
      const k = keyStr(params.Key as baseRepo.DynamoKey);
      const existing = table.get(k);
      if (
        !checkCondition(
          existing,
          params.ConditionExpression,
          params.ExpressionAttributeValues,
          params.ExpressionAttributeNames,
        )
      ) {
        const err = new Error("ConditionalCheckFailedException");
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
      if (!existing) return null;
      const updated = clone(existing);
      applyUpdate(
        updated,
        params.UpdateExpression ?? "",
        params.ExpressionAttributeValues,
        params.ExpressionAttributeNames,
      );
      table.set(k, updated);
      return clone(updated);
    });

    vi.spyOn(baseRepo, "queryAll").mockImplementation(async <T>(params: any, stripKeys = true) => {
      const pk = params.ExpressionAttributeValues?.[":pk"];
      const prefix = params.ExpressionAttributeValues?.[":addr"] ??
        params.ExpressionAttributeValues?.[":prefix"] ??
        "";
      const rows: T[] = [];
      for (const raw of table.values()) {
        if (pk && raw.PK === pk && (!prefix || String(raw.SK).startsWith(prefix))) {
          rows.push(stripKeys ? strip<T>(raw) : (clone(raw) as T));
        }
      }
      return rows;
    });

    vi.spyOn(baseRepo, "batchWriteAll").mockImplementation(async (requests) => {
      for (const req of requests) {
        if ("DeleteRequest" in req) {
          table.delete(keyStr(req.DeleteRequest.Key));
        } else if ("PutRequest" in req) {
          table.set(
            keyStr(req.PutRequest.Item as baseRepo.DynamoKey),
            clone(req.PutRequest.Item),
          );
        }
      }
    });

    vi.spyOn(baseRepo, "transactWrite").mockImplementation(async (items) => {
      const snapshot = new Map([...table.entries()].map(([k, v]) => [k, clone(v)]));
      try {
        for (const op of items) {
          if (op.Put) {
            const k = keyStr(op.Put.Item as baseRepo.DynamoKey);
            if (
              !checkCondition(
                table.get(k),
                op.Put.ConditionExpression,
                op.Put.ExpressionAttributeValues,
                op.Put.ExpressionAttributeNames,
              )
            ) {
              const err = new Error("TransactionCanceledException");
              err.name = "TransactionCanceledException";
              throw err;
            }
            if (op.Put.Item) {
              table.set(k, clone(op.Put.Item));
            }
          } else if (op.Update) {
            const k = keyStr(op.Update.Key as baseRepo.DynamoKey);
            const cur = table.get(k);
            if (
              !checkCondition(
                cur,
                op.Update.ConditionExpression,
                op.Update.ExpressionAttributeValues,
                op.Update.ExpressionAttributeNames,
              )
            ) {
              const err = new Error("TransactionCanceledException");
              err.name = "TransactionCanceledException";
              throw err;
            }
            if (op.Update.UpdateExpression && cur) {
              const updated = clone(cur);
              applyUpdate(
                updated,
                op.Update.UpdateExpression,
                op.Update.ExpressionAttributeValues,
                op.Update.ExpressionAttributeNames,
              );
              table.set(k, updated);
            }
          } else if (op.Delete && op.Delete.Key) {
            const k = keyStr(op.Delete.Key as baseRepo.DynamoKey);
            if (
              !checkCondition(
                table.get(k),
                op.Delete.ConditionExpression,
                op.Delete.ExpressionAttributeValues,
                op.Delete.ExpressionAttributeNames,
              )
            ) {
              const err = new Error("TransactionCanceledException");
              err.name = "TransactionCanceledException";
              throw err;
            }
            table.delete(k);
          }
        }
      } catch (err) {
        table.clear();
        for (const [k, v] of snapshot.entries()) table.set(k, v);
        throw err;
      }
    });
  }

  return { table, wireMocks };
}

describe("Phone & OTP Authentication, Password Security & Profile Completion", () => {
  const app = createApp();
  let capturedOtps: { phoneNumber: string; otp: string; purpose: string }[];
  let store: ReturnType<typeof createInMemoryDynamoStore>;
  let prevSmsProvider: string | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    prevSmsProvider = process.env.SMS_PROVIDER;
    process.env.SMS_PROVIDER = "test-fixed";
    capturedOtps = [];
    store = createInMemoryDynamoStore();
    store.wireMocks();

    vi.spyOn(smsProviderRegistry, "getProvider").mockReturnValue({
      sendOtp: async (params) => {
        capturedOtps.push({
          phoneNumber: params.phoneNumber,
          otp: params.otp,
          purpose: params.purpose,
        });
        return { provider: "test-sms", messageId: "msg-1" };
      },
    });
    vi.spyOn(firebaseAdmin, "createFirebaseCustomToken").mockImplementation(
      async (uid) => `custom-token-${uid}`,
    );
  });

  afterEach(() => {
    if (prevSmsProvider === undefined) {
      delete process.env.SMS_PROVIDER;
    } else {
      process.env.SMS_PROVIDER = prevSmsProvider;
    }
  });

  it("normalizes and masks E.164 phone numbers accurately", () => {
    expect(normalizePhoneToE164("9876543210")).toBe("+919876543210");
    expect(normalizePhoneToE164("+91 98765-43210")).toBe("+919876543210");
    expect(normalizePhoneToE164("09876543210")).toBe("+919876543210");
    expect(normalizePhoneToE164("+447911123456", "+44")).toBe("+447911123456");
    expect(maskPhoneNumber("+919876543210")).toBe("+91 ******3210");
    expect(() => normalizePhoneToE164("12345")).toThrow();
  });

  it("runs complete phone signup -> hashed OTP -> password -> login -> duplicate block", async () => {
    // 1. Availability check
    const avail = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/phone/check",
      body: { phoneNumber: "9876543210", countryCode: "+91" },
    });
    expect(avail.status).toBe(200);
    expect(avail.body.data.status).toBe("available");
    expect(avail.body.data.phoneNumber).toBe("+919876543210");

    // 2. Send signup OTP & assert OTP is NEVER stored in plaintext or returned
    const sent = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9876543210", countryCode: "+91" },
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data.otp).toBeUndefined();
    expect(capturedOtps).toHaveLength(1);
    const otp = capturedOtps[0].otp;
    expect(otp).toBe("000000");
    const rawChallenge = store.table.get("OTP#signup#+919876543210|ACTIVE") as
      | Record<string, unknown>
      | undefined;
    expect(rawChallenge?.otp).toBeUndefined();
    expect(String(rawChallenge?.otpHash ?? "")).toMatch(/^[0-9a-f]{64}$/);

    // 3. Cooldown enforcement prevents rapid resend
    const immediateResend = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9876543210", countryCode: "+91" },
    });
    expect(immediateResend.status).toBe(429);
    expect(immediateResend.body.error.code).toBe("OTP_COOLDOWN");

    // 4. Verify OTP & enforce single-use replay rejection
    const verified = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9876543210", countryCode: "+91", otp },
    });
    expect(verified.status).toBe(200);
    expect(verified.body.data.phoneVerified).toBe(true);
    const verificationToken = verified.body.data.verificationToken;

    const replayOtp = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9876543210", countryCode: "+91", otp },
    });
    expect(replayOtp.status).toBe(400);
    expect(replayOtp.body.error.code).toBe("OTP_ALREADY_USED");

    // 5. Weak password rejected
    const weakPw = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/complete",
      body: {
        phoneNumber: "9876543210",
        countryCode: "+91",
        verificationToken,
        password: "weak",
        confirmPassword: "weak",
      },
    });
    expect(weakPw.status).toBe(400);

    // 6. Complete signup with strong password -> never exposes passwordHash
    const completed = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/complete",
      body: {
        phoneNumber: "9876543210",
        countryCode: "+91",
        verificationToken,
        password: "Maha@Dairy123",
        confirmPassword: "Maha@Dairy123",
      },
    });
    expect(completed.status).toBe(201);
    expect(completed.body.data.customToken).toMatch(/^custom-token-phone_/);
    expect(completed.body.data.accessToken).toBeTruthy();
    expect(completed.body.data.refreshToken).toBeTruthy();
    expect(completed.body.data.user.phoneVerified).toBe(true);
    expect(completed.body.data.user.profileCompleted).toBe(false);
    expect(completed.body.data.user.passwordHash).toBeUndefined();
    expect(completed.body.data.user.hasPassword).toBe(true);

    // 7. Duplicate phone registration blocked
    const dupOtp = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9876543210", countryCode: "+91" },
    });
    expect(dupOtp.status).toBe(409);
    expect(dupOtp.body.error.code).toBe("PHONE_ALREADY_REGISTERED");

    // 8. Wrong password fails & does NOT create another user
    const userCountBefore = [...store.table.keys()].filter((k) =>
      k.startsWith("USER#") && k.endsWith("|PROFILE"),
    ).length;
    const badLogin = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/login/phone",
      body: { phoneNumber: "9876543210", password: "Wrong@Password9" },
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.error.code).toBe("INVALID_CREDENTIALS");
    const userCountAfter = [...store.table.keys()].filter((k) =>
      k.startsWith("USER#") && k.endsWith("|PROFILE"),
    ).length;
    expect(userCountAfter).toBe(userCountBefore);

    // 9. Correct password login succeeds + complete profile using backend JWT
    const loginRes = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/login/phone",
      body: { phoneNumber: "9876543210", password: "Maha@Dairy123" },
    });
    expect(loginRes.status).toBe(200);
    const accessToken = loginRes.body.data.accessToken;
    const refreshToken = loginRes.body.data.refreshToken;

    const saveProfile = await invokeApp(app, {
      method: "PUT",
      url: "/api/users/me/profile",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: {
        fullName: "Om Prakash",
        address: {
          houseNumber: "42A",
          street: "RS Puram Road",
          locality: "RS Puram",
          city: "Coimbatore",
          district: "Coimbatore",
          state: "Tamil Nadu",
          postalCode: "641002",
          country: "India",
        },
      },
    });
    expect(saveProfile.status).toBe(200);
    expect(saveProfile.body.data.profileCompleted).toBe(true);
    expect(saveProfile.body.data.fullName).toBe("Om Prakash");
    expect(saveProfile.body.data.passwordHash).toBeUndefined();

    // 10. Refresh session token rotation works and invalidates old refresh token
    const refreshed = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/session/refresh",
      body: { refreshToken },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.accessToken).toBeTruthy();

    const reuseOldRefresh = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/session/refresh",
      body: { refreshToken },
    });
    expect(reuseOldRefresh.status).toBe(401);
  });

  it("enforces OTP attempt limits and expiry", async () => {
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9123456789" },
    });

    // Wrong attempts up to 5 -> locks out at 5th
    for (let i = 1; i <= 4; i += 1) {
      const wrong = await invokeApp(app, {
        method: "POST",
        url: "/api/auth/signup/verify-otp",
        body: { phoneNumber: "9123456789", otp: "111111" },
      });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe("INVALID_OTP");
    }
    const fifth = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9123456789", otp: "111111" },
    });
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe("OTP_MAX_ATTEMPTS");

    // Expired OTP rejection
    const key = "OTP#signup#+919123456789|ACTIVE";
    const challenge = store.table.get(key)!;
    store.table.set(key, {
      ...challenge,
      attempts: 0,
      expiresAt: Date.now() - 1000,
    });
    const expired = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9123456789", otp: capturedOtps[0].otp },
    });
    expect(expired.status).toBe(400);
    expect(expired.body.error.code).toBe("OTP_EXPIRED");
  });

  it("keeps Google phone hints unverified until OTP confirmation and links only with proof of ownership", async () => {
    // Google user g-1 signs in with a Google-provided phone_number claim -> must remain phoneVerified: false
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "g-1",
      email: "google@example.com",
      name: "Google Customer",
      phone_number: "+919888877777",
    } as never);

    const googleLogin = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/google",
      headers: { Authorization: "Bearer google-tok-1" },
      body: { name: "Google Customer", email: "google@example.com" },
    });
    expect(googleLogin.status).toBe(200);
    expect(googleLogin.body.data.phoneVerified).toBe(false);
    expect(googleLogin.body.data.profileCompleted).toBe(false);

    // Completing profile before verifying OTP fails with 403
    const blockedProfile = await invokeApp(app, {
      method: "PUT",
      url: "/api/users/me/profile",
      headers: { Authorization: "Bearer google-tok-1" },
      body: {
        fullName: "Google Customer",
        address: {
          houseNumber: "1",
          street: "Main St",
          locality: "Race Course",
          city: "Coimbatore",
          district: "Coimbatore",
          state: "Tamil Nadu",
          postalCode: "641018",
          country: "India",
        },
      },
    });
    expect(blockedProfile.status).toBe(403);
    expect(blockedProfile.body.error.code).toBe("PHONE_VERIFICATION_REQUIRED");

    // Existing phone account owns +919888877777 -> cannot be stolen without proof of ownership
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9888877777" },
    });
    const sigVerify = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9888877777", otp: capturedOtps.at(-1)!.otp },
    });
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/complete",
      body: {
        phoneNumber: "9888877777",
        verificationToken: sigVerify.body.data.verificationToken,
        password: "Owner@Password1",
        confirmPassword: "Owner@Password1",
      },
    });

    const conflictSend = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/phone-verify/send-otp",
      headers: { Authorization: "Bearer google-tok-1" },
      body: { phoneNumber: "9888877777" },
    });
    expect(conflictSend.status).toBe(409);
    expect(conflictSend.body.error.code).toBe("PHONE_ALREADY_IN_USE");

    // Google user verifies their own unused phone number +919777766666 -> succeeds!
    const sendOwn = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/phone-verify/send-otp",
      headers: { Authorization: "Bearer google-tok-1" },
      body: { phoneNumber: "9777766666" },
    });
    expect(sendOwn.status).toBe(200);

    const confirmOwn = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/phone-verify/confirm",
      headers: { Authorization: "Bearer google-tok-1" },
      body: {
        phoneNumber: "9777766666",
        otp: capturedOtps.at(-1)!.otp,
      },
    });
    expect(confirmOwn.status).toBe(200);
    expect(confirmOwn.body.data.phoneVerified).toBe(true);
    expect(confirmOwn.body.data.phoneNumber).toBe("+919777766666");

    // Profile completion succeeds after OTP verification & subsequent Google login preserves profile
    const saveProfile = await invokeApp(app, {
      method: "PUT",
      url: "/api/users/me/profile",
      headers: { Authorization: "Bearer google-tok-1" },
      body: {
        fullName: "Verified Customer",
        address: {
          houseNumber: "8B",
          street: "Avinashi Rd",
          locality: "Peelamedu",
          city: "Coimbatore",
          district: "Coimbatore",
          state: "Tamil Nadu",
          postalCode: "641004",
          country: "India",
        },
      },
    });
    expect(saveProfile.status).toBe(200);
    expect(saveProfile.body.data.profileCompleted).toBe(true);

    const secondLogin = await invokeApp(app, {
      method: "POST",
      url: "/api/users/bootstrap",
      headers: { Authorization: "Bearer google-tok-1" },
      body: { name: "Overwrite Attempt", phoneNumber: "+911111111111" },
    });
    expect(secondLogin.status).toBe(200);
    expect(secondLogin.body.data.name).toBe("Verified Customer");
    expect(secondLogin.body.data.phoneNumber).toBe("+919777766666");
    expect(secondLogin.body.data.phoneVerified).toBe(true);
    expect(secondLogin.body.data.profileCompleted).toBe(true);
  });

  it("supports forgot password -> OTP verification -> reset password & login with new password", async () => {
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9666655555" },
    });
    const verifySignup = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9666655555", otp: capturedOtps.at(-1)!.otp },
    });
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/complete",
      body: {
        phoneNumber: "9666655555",
        verificationToken: verifySignup.body.data.verificationToken,
        password: "Old@Password1",
        confirmPassword: "Old@Password1",
      },
    });

    const forgotSend = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/forgot-password/send-otp",
      body: { phoneNumber: "9666655555" },
    });
    expect(forgotSend.status).toBe(200);

    const forgotVerify = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/forgot-password/verify-otp",
      body: { phoneNumber: "9666655555", otp: capturedOtps.at(-1)!.otp },
    });
    expect(forgotVerify.status).toBe(200);
    const resetToken = forgotVerify.body.data.resetToken;

    const resetRes = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/forgot-password/reset",
      body: {
        phoneNumber: "9666655555",
        resetToken,
        password: "New@Password2",
        confirmPassword: "New@Password2",
      },
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.data.reset).toBe(true);

    // Old password fails; new password succeeds
    const oldLogin = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/login/phone",
      body: { phoneNumber: "9666655555", password: "Old@Password1" },
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/login/phone",
      body: { phoneNumber: "9666655555", password: "New@Password2" },
    });
    expect(newLogin.status).toBe(200);
  });

  it("issues fixed 000000 test OTP with TestFixedOtpSmsProvider without external SMS credentials", async () => {
    expect(TEST_FIXED_OTP).toBe("000000");
    expect(generateOtpCode()).toBe("000000");

    const provider = new TestFixedOtpSmsProvider();
    const res = await provider.sendOtp({
      phoneNumber: "+919600900258",
      otp: generateOtpCode(),
      purpose: "signup",
      expiresInMinutes: 5,
    });

    expect(res.provider).toBe("test-fixed");
  });

  it("supports explicit account linking only with proof of ownership of both Google and phone+password", async () => {
    // 1. Existing phone user signs up with +919444433333
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/send-otp",
      body: { phoneNumber: "9444433333" },
    });
    const sigVerify = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/verify-otp",
      body: { phoneNumber: "9444433333", otp: capturedOtps.at(-1)!.otp },
    });
    const signupRes = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/signup/complete",
      body: {
        phoneNumber: "9444433333",
        verificationToken: sigVerify.body.data.verificationToken,
        password: "Link@Password1",
        confirmPassword: "Link@Password1",
      },
    });
    const phoneUid = signupRes.body.data.user.uid;

    // 2. Separate Google user g-2 signs in -> requests phone verify on +919444433333 -> 409 conflict
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "g-2",
      email_verified: true,
      firebase: { sign_in_provider: "google.com" },
      email: "linked@example.com",
      name: "Linked User",
    } as never);
    await invokeApp(app, {
      method: "POST",
      url: "/api/auth/google",
      headers: { Authorization: "Bearer google-tok-2" },
    });

    const conflict = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/phone-verify/send-otp",
      headers: { Authorization: "Bearer google-tok-2" },
      body: { phoneNumber: "9444433333" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.details.linkRequiresPassword).toBe(true);

    // Linking uses a separate challenge issued only after password verification.
    const badLink = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/link/phone",
      headers: { Authorization: "Bearer google-tok-2" },
      body: {
        phoneNumber: "9444433333",
        otp: "123456",
        password: "Wrong@Password1",
        challengeId: "unknown-challenge",
      },
    });
    expect(badLink.status).toBe(401);

    const backendSessionAttempt = await invokeApp(app, {
      method: "POST", url: "/api/auth/link/send-otp",
      headers: { Authorization: "Bearer " + signupRes.body.data.accessToken },
      body: { phoneNumber: "9444433333", password: "Link@Password1" },
    });
    expect(backendSessionAttempt.status).toBe(403);
    expect(backendSessionAttempt.body.error.code).toBe("GOOGLE_IDENTITY_REQUIRED");
    vi.mocked(firebaseAdmin.verifyFirebaseIdToken).mockResolvedValueOnce({ uid: "g-2", email: "linked@example.com", email_verified: false, firebase: { sign_in_provider: "google.com" } } as never);
    const unverifiedGoogleAttempt = await invokeApp(app, {
      method: "POST", url: "/api/auth/link/send-otp", headers: { Authorization: "Bearer google-tok-2" },
      body: { phoneNumber: "9444433333", password: "Link@Password1" },
    });
    expect(unverifiedGoogleAttempt.status).toBe(403);

    // Request link OTP after verifying existing password -> then confirm link
    const linkSend = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/link/send-otp",
      headers: { Authorization: "Bearer google-tok-2" },
      body: {
        phoneNumber: "9444433333",
        password: "Link@Password1",
      },
    });
    expect(linkSend.status).toBe(200);

    const linkedRes = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/link/phone",
      headers: { Authorization: "Bearer google-tok-2" },
      body: {
        phoneNumber: "9444433333",
        otp: capturedOtps.at(-1)!.otp,
        password: "Link@Password1",
        challengeId: linkSend.body.data.challengeId,
      },
    });
    expect(linkedRes.status).toBe(200);
    expect(linkedRes.body.data.user.uid).toBe(phoneUid);
    const futureGoogleLogin = await invokeApp(app, { method: "POST", url: "/api/users/bootstrap", headers: { Authorization: "Bearer google-tok-2" }, body: { provider: "google" } });
    expect(futureGoogleLogin.status).toBe(200);
    expect(futureGoogleLogin.body.data.uid).toBe(phoneUid);
    expect(futureGoogleLogin.body.data).not.toHaveProperty("linkedToUid");
    expect(linkedRes.body.data.user.authProviders).toEqual(
      expect.arrayContaining(["phone", "google"]),
    );
  });

  it("unregistered phone login returns 404 ACCOUNT_NOT_FOUND", async () => {
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/auth/login/phone",
      body: { phoneNumber: "9555544444", password: "Some@Password1" },
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ACCOUNT_NOT_FOUND");
  });
});
