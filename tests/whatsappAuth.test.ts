import { mockMongoFromLegacyFixtures } from "./helpers/mongoStore";
import crypto from "node:crypto";
import { SSMClient } from "@aws-sdk/client-ssm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { getWhatsAppConfig, resetWhatsAppConfigCache } from "../src/config/ssmConfig";
import * as baseRepo from "../scripts/dynamodb/legacy/baseRepository";
import { generateOtpCode } from "../src/utils/tokens";

function createStrictDynamoStore() {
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
    if (cond.includes("attribute_exists(PK) AND challengeId = :challengeId")) {
      return Boolean(
        existing && existing.challengeId === values?.[":challengeId"],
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
      if (
        values?.[":maxAttempts"] !== undefined &&
        Number(existing.attempts ?? 0) >= Number(values[":maxAttempts"])
      ) {
        return false;
      }
      if (
        values?.[":challengeId"] !== undefined &&
        existing.challengeId !== values[":challengeId"]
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
      const prefix =
        params.ExpressionAttributeValues?.[":addr"] ??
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
      const snapshot = new Map(
        [...table.entries()].map(([k, v]) => [k, clone(v)]),
      );
      try {
        for (const op of items) {
          if (op.Put) {
            const item = op.Put.Item as Record<string, unknown>;
            const k = keyStr(item as baseRepo.DynamoKey);
            const existing = table.get(k);
            if (
              !checkCondition(
                existing,
                op.Put.ConditionExpression,
                op.Put.ExpressionAttributeValues,
                op.Put.ExpressionAttributeNames,
              )
            ) {
              const err = new Error("TransactionCanceledException");
              err.name = "TransactionCanceledException";
              throw err;
            }
            table.set(k, clone(item));
          } else if (op.Update) {
            const k = keyStr(op.Update.Key as baseRepo.DynamoKey);
            const existing = table.get(k);
            if (
              !checkCondition(
                existing,
                op.Update.ConditionExpression,
                op.Update.ExpressionAttributeValues,
                op.Update.ExpressionAttributeNames,
              )
            ) {
              const err = new Error("TransactionCanceledException");
              err.name = "TransactionCanceledException";
              throw err;
            }
            const updated = clone(existing!);
            applyUpdate(
              updated,
              op.Update.UpdateExpression ?? "",
              op.Update.ExpressionAttributeValues,
              op.Update.ExpressionAttributeNames,
            );
            table.set(k, updated);
          } else if (op.Delete) {
            const k = keyStr(op.Delete.Key as baseRepo.DynamoKey);
            const existing = table.get(k);
            if (
              !checkCondition(
                existing,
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
        for (const [k, v] of snapshot.entries()) {
          table.set(k, v);
        }
        throw err;
      }
    });
  }

  return { table, wireMocks };
}

function signWebhookPayload(payload: string, appSecret: string): string {
  const hex = crypto
    .createHmac("sha256", appSecret)
    .update(Buffer.from(payload, "utf8"))
    .digest("hex");
  return `sha256=${hex}`;
}

describe("Meta WhatsApp Cloud API OTP Integration & AWS SSM Config", () => {
  const app = createApp();
  let store: ReturnType<typeof createStrictDynamoStore>;
  let savedEnv: NodeJS.ProcessEnv;
  let capturedPayloads: Array<{ url: string; headers: Record<string, string>; body: any }>;
  let wamidCounter = 1;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetWhatsAppConfigCache();
    savedEnv = { ...process.env };
    wamidCounter = 1;
    capturedPayloads = [];

    process.env.SMS_PROVIDER = "whatsapp";
    process.env.WHATSAPP_SSM_PARAM_NAME = "";
    process.env.META_GRAPH_API_VERSION = "v21.0";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789012345";
    process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = "987654321098765";
    process.env.WHATSAPP_ACCESS_TOKEN = "EAAG_TEST_SYSTEM_USER_TOKEN";
    process.env.WHATSAPP_TEMPLATE_NAME = "otp_auth";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en";
    process.env.WHATSAPP_TEMPLATE_BUTTON_TYPE = "copy_code";
    process.env.META_APP_SECRET = "test_meta_app_secret_1234567890";
    process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = "mahaas_verify_secret_987";

    store = createStrictDynamoStore();
    store.wireMocks();

    vi.spyOn(firebaseAdmin, "createFirebaseCustomToken").mockImplementation(
      async (uid) => `custom-token-${uid}`,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedPayloads.push({ url, headers, body });

      const wamid = `wamid.HBgMOTE5NjAwOTAw${wamidCounter++}`;
      return new Response(
        JSON.stringify({
          messaging_product: "whatsapp",
          contacts: [{ input: body?.to, wa_id: body?.to }],
          messages: [{ id: wamid, message_status: "accepted" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetWhatsAppConfigCache();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  function extractLastOtpSent(): string {
    const last = capturedPayloads.at(-1);
    const bodyComp = last?.body?.template?.components?.find(
      (c: any) => c.type === "body",
    );
    return bodyComp?.parameters?.[0]?.text ?? "";
  }

  it("loads and caches consolidated Meta credentials from AWS SSM Parameter Store SecureString", async () => {
    process.env.WHATSAPP_SSM_PARAM_NAME = "/mahaas/production/whatsapp";
    const ssmSpy = vi.spyOn(SSMClient.prototype, "send").mockResolvedValue({
      Parameter: {
        Value: JSON.stringify({
          phoneNumberId: "999888777",
          businessAccountId: "111222333",
          accessToken: "EAAG_FROM_SSM_SECRET",
          templateName: "otp_auth",
          templateLanguage: "en",
          templateButtonType: "copy_code",
          appSecret: "ssm_app_secret_123456",
          webhookVerifyToken: "ssm_verify_tok_123",
        }),
      },
    } as never);

    const first = await getWhatsAppConfig({ requireSendCredentials: true });
    const second = await getWhatsAppConfig({ requireSendCredentials: true });

    expect(first.phoneNumberId).toBe("999888777");
    expect(first.accessToken).toBe("EAAG_FROM_SSM_SECRET");
    expect(second.accessToken).toBe("EAAG_FROM_SSM_SECRET");
    expect(ssmSpy).toHaveBeenCalledTimes(1);
    expect((ssmSpy.mock.calls[0][0] as any).input).toEqual({
      Name: "/mahaas/production/whatsapp",
      WithDecryption: true,
    });
  });

  it("generates CSPRNG 6-digit OTPs in whatsapp mode instead of hardcoded 000000", () => {
    const codes = new Set(Array.from({ length: 12 }, () => generateOtpCode("whatsapp")));
    for (const code of codes) {
      expect(code).toMatch(/^\d{6}$/);
    }
    expect(codes.size).toBeGreaterThan(1);
  });

  it("sends otp_auth + copy_code via Meta Cloud API, verifies OTP -> requires a password before issuing a session, and allows password-only subsequent logins", async () => {
    const sendRes = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9600900258", countryCode: "+91" });

    expect(sendRes.status).toBe(200);
    expect(sendRes.body.data).toMatchObject({
      phoneNumber: "+919600900258",
      provider: "whatsapp",
      channel: "whatsapp",
      deliveryStatus: "accepted",
      cooldownSeconds: 60,
      expiresInSeconds: 600,
    });
    expect(sendRes.body.data.challengeId).toBeTruthy();

    // Inspect Meta API payload & Bearer auth
    expect(capturedPayloads).toHaveLength(1);
    expect(capturedPayloads[0].url).toBe(
      "https://graph.facebook.com/v21.0/123456789012345/messages",
    );
    expect(capturedPayloads[0].headers.Authorization).toBe(
      "Bearer EAAG_TEST_SYSTEM_USER_TOKEN",
    );
    expect(capturedPayloads[0].body).toMatchObject({
      messaging_product: "whatsapp",
      to: "919600900258",
      type: "template",
      template: {
        name: "otp_auth",
        language: { code: "en" },
      },
    });

    const otp = extractLastOtpSent();
    expect(otp).toMatch(/^\d{6}$/);
    expect(capturedPayloads[0].body.template.components).toEqual([
      { type: "body", parameters: [{ type: "text", text: otp }] },
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: otp }],
      },
    ]);

    // Raw OTP is never stored plaintext in DynamoDB
    const storedChallenge = store.table.get("OTP#signup#+919600900258|ACTIVE");
    expect(storedChallenge).toBeTruthy();
    expect(storedChallenge!.otpHash).toBeTruthy();
    expect(JSON.stringify(storedChallenge)).not.toContain(otp);

    const challenge = {
      phoneNumber: "9600900258", countryCode: "+91", otp,
      challengeId: sendRes.body.data.challengeId,
    };
    const verify = (body = challenge) => request(app).post("/api/auth/signup/verify-otp").send(body);
    const stale = await verify({ ...challenge, challengeId: "outdated-challenge" });
    expect(stale.body.error.code).toBe("OTP_CHALLENGE_MISMATCH");

    const results = await Promise.all([verify(), verify()]);
    expect(results.filter(result => result.status === 200)).toHaveLength(1);
    const proof = results.find(result => result.status === 200)!.body.data;
    expect(proof).toEqual({
      phoneNumber: "+919600900258", maskedPhone: expect.any(String),
      phoneVerified: true, expiresInSeconds: 600, verificationToken: expect.any(String),
    });
    expect([...store.table.keys()].some(key => /^(USER|PHONE)#/.test(key))).toBe(false);

    const complete = () => request(app).post("/api/auth/signup/complete").send({
      phoneNumber: proof.phoneNumber, verificationToken: proof.verificationToken,
      password: "Dairy@2026!", confirmPassword: "Dairy@2026!",
    });
    const completed = await complete();
    expect(completed.status).toBe(201);
    const { accessToken, refreshToken, user } = completed.body.data;
    expect(accessToken).toBeTruthy();
    expect(refreshToken).toBeTruthy();
    expect(user).toMatchObject({
      phoneVerified: true, hasPassword: true, profileCompleted: false, phoneNumber: proof.phoneNumber,
    });
    expect((await complete()).status).toBe(409);
    for (const route of ["one-time", "recurring"]) {
      const order = await request(app).post("/api/orders/" + route)
        .set("Authorization", "Bearer " + accessToken).send({});
      expect(order.status).toBe(403);
      expect(order.body.error.code).toBe("PROFILE_INCOMPLETE");
    }

    // Already-registered user trying signup OTP gets 409 without calling Meta API
    const dupRes = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9600900258" });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe("PHONE_ALREADY_REGISTERED");
    expect(capturedPayloads).toHaveLength(1);

    // Password login succeeds with zero extra WhatsApp calls
    const loginRes = await request(app)
      .post("/api/auth/login/phone")
      .send({ phoneNumber: "9600900258", password: "Dairy@2026!" });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.uid).toBe(user.uid);
    expect(capturedPayloads).toHaveLength(1);
  });

  it("can retire the legacy endpoint without consuming the OTP or granting a session", async () => {
    const phoneNumber = "9876501234";
    const sent = await request(app).post("/api/auth/whatsapp/send-otp").send({ phoneNumber });
    const challenge = { phoneNumber, challengeId: sent.body.data.challengeId, otp: extractLastOtpSent() };
    const before = env.ALLOW_LEGACY_WHATSAPP_SIGNUP;
    try {
      env.ALLOW_LEGACY_WHATSAPP_SIGNUP = "false";
      const legacy = await request(app).post("/api/auth/whatsapp/verify-otp").send(challenge);
      expect(legacy.status).toBe(426);
      const verified = await request(app).post("/api/auth/signup/verify-otp").send(challenge);
      expect(verified.body.data.verificationToken).toBeTruthy();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 601_000);
      const expired = await request(app).post("/api/auth/signup/complete").send({
        phoneNumber, verificationToken: verified.body.data.verificationToken,
        password: "Dairy@2026!", confirmPassword: "Dairy@2026!",
      });
      expect(expired.body.error.code).toBe("INVALID_OR_EXPIRED_VERIFICATION");
      expect([...store.table.keys()].some(key => /^(USER|PHONE)#/.test(key))).toBe(false);
    } finally {
      env.ALLOW_LEGACY_WHATSAPP_SIGNUP = before;
    }
  });

  it("requires password recovery before legacy phone-only customers can finish setup", async () => {
    const phoneNumber = "9876501234";
    const sent = await request(app).post("/api/auth/whatsapp/send-otp").send({ phoneNumber });
    const legacy = await request(app).post("/api/auth/whatsapp/verify-otp").send({
      phoneNumber, challengeId: sent.body.data.challengeId, otp: extractLastOtpSent(),
    });
    const bearer = "Bearer " + legacy.body.data.accessToken;
    const profile = {
      fullName: "Test Customer",
      address: { houseNumber: "23", street: "Main", locality: "Town", city: "Coimbatore",
        district: "Coimbatore", state: "Tamil Nadu", country: "India", postalCode: "641018" },
    };
    const save = () => request(app).put("/api/users/me/profile").set("Authorization", bearer).send(profile);
    expect((await save()).body.error.code).toBe("PASSWORD_REQUIRED");
    const recovery = await request(app).post("/api/auth/password/set").set("Authorization", bearer)
      .send({ password: "Dairy@2026!", confirmPassword: "Dairy@2026!" });
    expect(recovery.body.data.hasPassword).toBe(true);
    expect((await save()).body.data.profileCompleted).toBe(true);
  });

  it("keeps OTP valid until 10 minutes and rejects expired OTP after 10 minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T10:00:00.000Z"));

    await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9811122233" });
    const otp = extractLastOtpSent();

    // Advance 9 minutes 59 seconds -> still within 10 minutes -> valid
    vi.setSystemTime(new Date("2026-12-18T10:09:59.000Z"));
    const beforeExpiryRes = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({ phoneNumber: "9811122233", otp });
    expect(beforeExpiryRes.status).toBe(200);

    // Fresh challenge that expires after 10m + 1s
    await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9811122244" });
    const secondOtp = extractLastOtpSent();
    vi.setSystemTime(new Date("2026-12-18T10:20:01.000Z"));

    const expiredRes = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({ phoneNumber: "9811122244", otp: secondOtp });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.error.code).toBe("OTP_EXPIRED");
  });

  it("enforces max 5 incorrect OTP attempts atomically and prevents concurrent replay", async () => {
    const sendRes = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9700112233" });
    const validOtp = extractLastOtpSent();
    const wrongOtp = validOtp === "111111" ? "222222" : "111111";

    for (let i = 1; i <= 4; i += 1) {
      const badRes = await request(app)
        .post("/api/auth/whatsapp/verify-otp")
        .send({ phoneNumber: "9700112233", otp: wrongOtp });
      expect(badRes.status).toBe(400);
      expect(badRes.body.error.code).toBe("INVALID_OTP");
      expect(badRes.body.error.details.remainingAttempts).toBe(5 - i);
    }

    const lockRes = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({ phoneNumber: "9700112233", otp: wrongOtp });
    expect(lockRes.status).toBe(429);
    expect(lockRes.body.error.code).toBe("OTP_MAX_ATTEMPTS");

    const blockedValid = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({ phoneNumber: "9700112233", otp: validOtp });
    expect(blockedValid.status).toBe(429);

    // Concurrent replay test on a clean phone number
    const sendRes2 = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9700112244" });
    const otp2 = extractLastOtpSent();

    const [r1, r2] = await Promise.all([
      request(app).post("/api/auth/whatsapp/verify-otp").send({
        phoneNumber: "9700112244",
        otp: otp2,
        challengeId: sendRes2.body.data.challengeId,
      }),
      request(app).post("/api/auth/whatsapp/verify-otp").send({
        phoneNumber: "9700112244",
        otp: otp2,
        challengeId: sendRes2.body.data.challengeId,
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(sendRes.body.data.challengeId).not.toBe(sendRes2.body.data.challengeId);
  });

  it("enforces resend 60s cooldown, phone/IP rate limits, and retries transient Meta API errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T11:00:00.000Z"));

    const first = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9655544433" });
    expect(first.status).toBe(200);

    // Immediate resend blocked by 60s cooldown
    const tooSoon = await request(app)
      .post("/api/auth/whatsapp/resend-otp")
      .send({ phoneNumber: "9655544433" });
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error.code).toBe("OTP_COOLDOWN");

    // Advance past 60s -> resend works & invalidates first challengeId
    vi.setSystemTime(new Date("2026-12-18T11:01:02.000Z"));
    const second = await request(app)
      .post("/api/auth/whatsapp/resend-otp")
      .send({ phoneNumber: "9655544433" });
    expect(second.status).toBe(200);
    expect(second.body.data.challengeId).not.toBe(first.body.data.challengeId);

    // Transient 503 followed by 200 retries once and succeeds
    let callNum = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Temporary error", code: 2 } }),
          { status: 503 },
        );
      }
      return new Response(
        JSON.stringify({
          messaging_product: "whatsapp",
          messages: [{ id: "wamid.RETRY_OK", message_status: "accepted" }],
        }),
        { status: 200 },
      );
    });

    vi.useRealTimers();
    const retryRes = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9655544499" });
    expect(retryRes.status).toBe(200);
    expect(callNum).toBe(2);

    // Non-WhatsApp / undeliverable Meta error 131026 -> 400 WHATSAPP_UNDELIVERABLE
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { message: "Message undeliverable", code: 131026 },
        }),
        { status: 400 },
      ),
    );
    const undeliverable = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9655544488" });
    expect(undeliverable.status).toBe(400);
    expect(undeliverable.body.error.code).toBe("WHATSAPP_UNDELIVERABLE");
  });

  it("verifies Meta GET webhook challenge and signed POST X-Hub-Signature-256 delivery statuses", async () => {
    const badVerify = await request(app).get(
      "/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345",
    );
    expect(badVerify.status).toBe(403);

    const goodVerify = await request(app).get(
      "/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=mahaas_verify_secret_987&hub.challenge=99887766",
    );
    expect(goodVerify.status).toBe(200);
    expect(goodVerify.text).toBe("99887766");

    // Dispatch OTP to generate challengeId + wamid
    const sendRes = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9888877766" });
    const challengeId = sendRes.body.data.challengeId;
    const msgEntry = [...store.table.values()].find((r) =>
      String(r.PK).startsWith("WA_MSG#"),
    );
    const wamid = String(msgEntry!.messageId);

    const webhookBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                statuses: [
                  {
                    id: wamid,
                    status: "delivered",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    // Rejects tampered signature
    const badSigRes = await request(app)
      .post("/api/webhooks/whatsapp")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", "sha256=deadbeef")
      .send(webhookBody);
    expect(badSigRes.status).toBe(403);

    // Accepts valid signature and updates delivery status
    const validSig = signWebhookPayload(
      webhookBody,
      process.env.META_APP_SECRET!,
    );
    const goodWebhook = await request(app)
      .post("/api/webhooks/whatsapp")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", validSig)
      .send(webhookBody);
    expect(goodWebhook.status).toBe(200);
    expect(goodWebhook.body.processed).toBe(1);

    const statusRes = await request(app).get(
      `/api/auth/whatsapp/status/${encodeURIComponent(challengeId)}?phoneNumber=9888877766&countryCode=%2B91`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.deliveryStatus).toBe("delivered");
  });

  it("preserves Google authentication and delivers Google mobile verification OTP via WhatsApp", async () => {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "google_user_99",
      email: "customer@example.com",
      name: "Maha Customer",
    } as never);

    const googleRes = await request(app)
      .post("/api/auth/google")
      .set("Authorization", "Bearer fake-google-id-token")
      .send({
        name: "Maha Customer",
        email: "customer@example.com",
      });
    expect(googleRes.status).toBe(200);
    expect(googleRes.body.data.phoneVerified).toBe(false);

    // Google user independently verifies their phone via WhatsApp OTP
    const sendVerifyRes = await request(app)
      .post("/api/auth/phone-verify/send-otp")
      .set("Authorization", "Bearer fake-google-id-token")
      .send({ phoneNumber: "9111222333", countryCode: "+91" });
    expect(sendVerifyRes.status).toBe(200);
    expect(sendVerifyRes.body.data.provider).toBe("whatsapp");

    const confirmRes = await request(app)
      .post("/api/auth/phone-verify/confirm")
      .set("Authorization", "Bearer fake-google-id-token")
      .send({
        phoneNumber: "9111222333",
        countryCode: "+91",
        otp: extractLastOtpSent(),
      });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.data.phoneVerified).toBe(true);
    expect(confirmRes.body.data.authProviders).toEqual(["google"]);
  });

  it("cleanly deletes account and re-registers the same phone, blocks ghost bootstrap resurrection, and recovers orphaned phone indexes", async () => {
    vi.spyOn(firebaseAdmin, "deleteFirebaseAuthUser").mockResolvedValue(
      undefined as never,
    );

    // 1. Register first account via WhatsApp OTP + set password
    const send1 = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9345579707" });
    expect(send1.status).toBe(200);

    const verify1 = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({
        phoneNumber: "9345579707",
        otp: extractLastOtpSent(),
        challengeId: send1.body.data.challengeId,
      });
    expect(verify1.status).toBe(200);
    const uid1 = verify1.body.data.user.uid;
    const tok1 = verify1.body.data.accessToken;

    const pw1 = await request(app)
      .post("/api/auth/password/set")
      .set("Authorization", `Bearer ${tok1}`)
      .send({ password: "Password@123", confirmPassword: "Password@123" });
    expect(pw1.status).toBe(200);

    // 2. Delete account -> clears USER# and PHONE# index
    const delRes = await request(app)
      .delete("/api/users/me")
      .set("Authorization", `Bearer ${tok1}`);
    expect(delRes.status).toBe(200);
    expect(store.table.has("PHONE#+919345579707|OWNER")).toBe(false);

    // 3. Stale token calling /bootstrap after deletion must NOT resurrect ghost unverified phone user
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: uid1,
      phone_number: "",
    } as never);
    const zombieBootstrap = await request(app)
      .post("/api/users/bootstrap")
      .set("Authorization", "Bearer stale-custom-token")
      .send({ provider: "phone" });
    expect(zombieBootstrap.status).toBe(404);
    expect(store.table.has(`USER#${uid1}|PROFILE`)).toBe(false);

    // 4. Simulate pre-fix corrupted orphan PHONE# pointing to a zombie unverified user
    store.table.set(`USER#${uid1}|PROFILE`, {
      PK: `USER#${uid1}`,
      SK: "PROFILE",
      id: uid1,
      uid: uid1,
      phoneNumber: "",
      phoneVerified: false,
      passwordHash: null,
      profileCompleted: false,
      authProviders: ["phone"],
      role: "user",
    });
    store.table.set("PHONE#+919345579707|OWNER", {
      PK: "PHONE#+919345579707",
      SK: "OWNER",
      entityType: "PHONE_INDEX",
      phoneNumber: "+919345579707",
      uid: uid1,
      verified: true,
    });

    // Phone check treats orphaned/zombie record as available instead of forcing Forgot Password
    const checkRes = await request(app)
      .post("/api/auth/phone/check")
      .send({ phoneNumber: "9345579707" });
    expect(checkRes.status).toBe(200);
    expect(checkRes.body.data.status).toBe("available");
    expect(checkRes.body.data.hasPassword).toBe(false);

    // Forgot password must reject cleanly instead of issuing a resetToken doomed to fail
    const forgotBlocked = await request(app)
      .post("/api/auth/forgot-password/send-otp")
      .send({ phoneNumber: "9345579707" });
    expect(forgotBlocked.status).toBe(404);

    // New WhatsApp signup reclaims PHONE# index cleanly and allows setting password
    const send2 = await request(app)
      .post("/api/auth/whatsapp/send-otp")
      .send({ phoneNumber: "9345579707" });
    expect(send2.status).toBe(200);

    const verify2 = await request(app)
      .post("/api/auth/whatsapp/verify-otp")
      .send({
        phoneNumber: "9345579707",
        otp: extractLastOtpSent(),
        challengeId: send2.body.data.challengeId,
      });
    expect(verify2.status).toBe(200);
    expect(verify2.body.data.user.uid).not.toBe(uid1);
    expect(verify2.body.data.user.phoneVerified).toBe(true);

    const pw2 = await request(app)
      .post("/api/auth/password/set")
      .set("Authorization", `Bearer ${verify2.body.data.accessToken}`)
      .send({ password: "Password@456", confirmPassword: "Password@456" });
    expect(pw2.status).toBe(200);
    expect(pw2.body.data.hasPassword).toBe(true);
  });
});
