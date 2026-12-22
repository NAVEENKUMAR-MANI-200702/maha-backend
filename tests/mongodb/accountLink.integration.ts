import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { env } from "../../src/config/env";
import { collection, closeDatabase, getDatabase } from "../../src/config/mongodb";
import { initializeMongoSchema } from "../../src/models/mongoSchema";
import { userRepository } from "../../src/repositories/userRepository";
import { authRepository } from "../../src/repositories/authRepository";
import { accountLinkRepository } from "../../src/repositories/accountLinkRepository";
import { authService } from "../../src/services/authService";
import { userService } from "../../src/services/userService";
import { smsProviderRegistry } from "../../src/services/sms/smsProvider";
import * as firebase from "../../src/config/firebaseAdmin";
import { authenticate } from "../../src/middleware/auth";
import { hashPassword } from "../../src/utils/password";
import { User } from "../../src/models/domain";

const testName = "maha_link_test_" + process.pid + "_" + Date.now();
const password = "Synthetic@Test2026";
const phoneNumber = "+919876543210";
const request = { currentUid: "google-new", googleUid: "google-new", phoneNumber, password, clientIp: "synthetic-network" };
let passwordHash: string;
let otp = "";
beforeAll(async () => {
  if (!env.MONGODB_URI) throw new Error("Configure MONGODB_URI before integration tests");
  env.MONGODB_DB_NAME = testName;
  await initializeMongoSchema();
  passwordHash = await hashPassword(password);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  for (const row of await (await getDatabase()).listCollections().toArray()) await (await collection(row.name)).deleteMany({});
  vi.spyOn(firebase, "createFirebaseCustomToken").mockResolvedValue("synthetic-custom-token");
  vi.spyOn(smsProviderRegistry, "getProvider").mockReturnValue({ sendOtp: async params => {
    otp = params.otp;
    return { provider: "whatsapp", channel: "whatsapp", deliveryStatus: "accepted" };
  } });
  const common = { name: "Original Customer", email: "", notificationToken: "", role: "user" as const, photoURL: "", isBlocked: false };
  await userRepository.createUser({ ...common, uid: "phone-original", id: "phone-original", phoneNumber, phoneVerified: true, passwordHash, authProviders: ["phone"], profileCompleted: true, address: { houseNumber: "42", street: "Main", locality: "Central", city: "Coimbatore", district: "Coimbatore", state: "Tamil Nadu", postalCode: "641001", country: "India" } });
  await userRepository.createUser({ ...common, uid: request.googleUid, id: request.googleUid, name: "Google Name", email: "synthetic@example.com", phoneNumber: "", phoneVerified: false, profileCompleted: false, authProviders: ["google"] });
  await (await collection("phoneOwners")).insertOne({ phoneNumber, uid: "phone-original", verified: true });
});
afterAll(async () => {
  vi.restoreAllMocks();
  try { if (env.MONGODB_DB_NAME === testName) await (await getDatabase()).dropDatabase(); }
  finally { await closeDatabase(); }
});
async function pendingLink() {
  const sent = await authService.sendLinkPhoneOtp(request);
  return { ...request, googleEmail: "synthetic@example.com", challengeId: sent.challengeId, otp };
}
async function authenticateToken(token: string) {
  const req = { headers: { authorization: "Bearer " + token } } as any;
  await new Promise<void>((resolve, reject) => authenticate(req, {} as any, error => error ? reject(error) : resolve()));
  return req.auth;
}
describe("Permanent customer linking with Atlas transactions", () => {
  it("preserves original profile, order, subscription, payment and address history across both login methods", async () => {
    await (await collection("orders")).insertOne({ id: "subscription", userId: "phone-original", orderDate: "2026-01-01", status: "pending", recurrenceType: "daily" });
    await (await collection("payments")).insertOne({ id: "payment", userId: "phone-original", amount: 100 });
    await (await collection("addresses")).insertOne({ id: "home", userId: "phone-original", city: "Coimbatore" });
    const original = await userRepository.getRawProfileById("phone-original");
    const linked = await authService.linkExistingPhoneAccount(await pendingLink());
    expect(linked.user).toMatchObject({ uid: "phone-original", name: "Original Customer", profileCompleted: true, phoneVerified: true, address: original!.address, authProviders: ["phone", "google"], addresses: [{ id: "home" }] });
    expect(linked.user).not.toHaveProperty("linkedToUid");
    expect(await userRepository.listAllUsers()).toHaveLength(1);
    for (const name of ["orders", "payments", "addresses"]) expect(await (await collection(name)).countDocuments({ userId: "phone-original" })).toBe(1);
    expect((await userRepository.getRawProfileById("phone-original"))?.passwordHash).toBe(passwordHash);
    expect((await authService.loginWithPhone({ phoneNumber, password, countryCode: "+91", clientIp: "synthetic-network" })).user.uid).toBe("phone-original");
    vi.spyOn(firebase, "verifyFirebaseIdToken").mockResolvedValue({ uid: request.googleUid, email: "synthetic@example.com", email_verified: true, firebase: { sign_in_provider: "google.com" } } as never);
    const identity = await authenticateToken("synthetic-google-token");
    expect(identity).toMatchObject({ uid: "phone-original", firebaseUid: request.googleUid });
    const again = await userService.bootstrapOrGetMe({ uid: identity.uid, email: identity.email, name: "Google Name", phoneNumber: "", photoURL: "", provider: "google" });
    expect(again).toMatchObject({ uid: "phone-original", name: "Original Customer", profileCompleted: true });
    expect((await authenticateToken(linked.accessToken)).uid).toBe("phone-original");
  });
  it("requires the correct password before sending or confirming an OTP", async () => {
    await expect(authService.sendLinkPhoneOtp({ ...request, password: "Wrong@2026" })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(await (await collection("otpChallenges")).countDocuments({})).toBe(0);
    const pending = await pendingLink();
    await expect(authService.linkExistingPhoneAccount({ ...pending, password: "Wrong@2026" })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(await userRepository.resolveAccountUid(request.googleUid)).toBe(request.googleUid);
  });
  it("rejects an incorrect OTP and leaves both accounts unchanged", async () => {
    const pending = await pendingLink();
    await expect(authService.linkExistingPhoneAccount({ ...pending, otp: otp === "000000" ? "111111" : "000000" })).rejects.toMatchObject({ code: "INVALID_OTP" });
    expect((await authRepository.getOtpChallenge("link_phone", phoneNumber))?.attempts).toBe(1);
    expect(await userRepository.resolveAccountUid(request.googleUid)).toBe(request.googleUid);
  });
  it.each(["expired", "consumed", "other-google", "other-target", "outdated"])("rejects a %s linking challenge", async reason => {
    const pending = await pendingLink();
    const patch = reason === "expired" ? { expiresAt: Date.now() - 1000 } : reason === "consumed" ? { consumedAt: new Date().toISOString() } : reason === "other-google" ? { uid: "someone-else" } : reason === "other-target" ? { targetUid: "someone-else" } : { challengeId: "replaced-challenge" };
    await (await collection("otpChallenges")).updateOne({ purpose: "link_phone", phoneNumber }, { $set: patch });
    await expect(authService.linkExistingPhoneAccount(pending)).rejects.toBeTruthy();
    expect(await userRepository.resolveAccountUid(request.googleUid)).toBe(request.googleUid);
  });
  it("does not accept an ordinary phone-verification challenge for linking", async () => {
    const pending = await pendingLink();
    await (await collection("otpChallenges")).updateOne({ purpose: "link_phone", phoneNumber }, { $set: { purpose: "verify_phone" } });
    await expect(authService.linkExistingPhoneAccount(pending)).rejects.toMatchObject({ code: "OTP_NOT_FOUND" });
  });
  it.each(["orders", "payments", "addresses"])("refuses automatic linking when the Google customer already has %s", async name => {
    const pending = await pendingLink();
    await (await collection(name)).insertOne({ id: "separate-history", userId: request.googleUid, orderDate: "2026-01-01", status: "pending" });
    await expect(authService.linkExistingPhoneAccount(pending)).rejects.toMatchObject({ code: "ACCOUNT_LINK_CONFLICT" });
    expect((await authRepository.getOtpChallenge("link_phone", phoneNumber))?.consumedAt).toBeNull();
    expect(await userRepository.resolveAccountUid(request.googleUid)).toBe(request.googleUid);
  });
  it("commits only one concurrent linking attempt and rejects replay", async () => {
    const pending = await pendingLink();
    const results = await Promise.allSettled([authService.linkExistingPhoneAccount(pending), authService.linkExistingPhoneAccount(pending)]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    await expect(authService.linkExistingPhoneAccount(pending)).rejects.toBeTruthy();
    expect(await userRepository.resolveAccountUid(request.googleUid)).toBe("phone-original");
  });
  it("rechecks password and phone ownership inside the transaction", async () => {
    const pending = await pendingLink();
    await (await collection("users")).updateOne({ uid: "phone-original" }, { $set: { passwordHash: "changed-password" } });
    await expect(accountLinkRepository.link({ googleUid: request.googleUid, targetUid: "phone-original", phoneNumber, passwordHash, googleEmail: pending.googleEmail, challengeId: pending.challengeId, nowMs: Date.now() })).rejects.toMatchObject({ code: "ACCOUNT_LINK_CONFLICT" });
    expect((await authRepository.getOtpChallenge("link_phone", phoneNumber))?.consumedAt).toBeNull();
  });
  it.each([{ isBlocked: true }, { role: "admin" }, { profileCompleted: true }])("protects established, blocked or privileged source accounts: %j", async patch => {
    await (await collection("users")).updateOne({ uid: request.googleUid }, { $set: patch });
    await expect(authService.sendLinkPhoneOtp(request)).rejects.toMatchObject({ code: "ACCOUNT_LINK_CONFLICT" });
  });
  it("removes alias mappings when the canonical customer is deleted", async () => {
    await authService.linkExistingPhoneAccount(await pendingLink());
    await userRepository.deleteUserAndRelatedItems("phone-original");
    expect(await (await collection("users")).countDocuments({})).toBe(0);
    expect(await authRepository.getPhoneOwner(phoneNumber)).toBeNull();
  });
});
