import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { env } from "../../src/config/env";
import { closeDatabase, getDatabase, collection } from "../../src/config/mongodb";
import { initializeMongoSchema } from "../../src/models/mongoSchema";
import { authRepository } from "../../src/repositories/authRepository";
import { userRepository } from "../../src/repositories/userRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { page } from "../../src/repositories/mongoRepository";
import { User } from "../../src/models/domain";
// Never clean the configured staging database. Only a newly named test database is writable.
const testName = "maha_migration_test_" + process.pid + "_" + Date.now();
const user: User = { uid: "u1", id: "u1", name: "Test", email: "", notificationToken: "", role: "user", phoneNumber: "+919876543210", phoneVerified: true, passwordHash: "preserved-hash", authProviders: ["phone"], photoURL: "", isBlocked: false };
beforeAll(async () => {
    if (!env.MONGODB_URI)
        throw new Error("Configure MONGODB_URI in the ignored backend .env before MongoDB integration verification");
    env.MONGODB_DB_NAME = testName;
    const topology = await (await getDatabase()).command({ hello: 1 });
    if (!topology.setName && topology.msg !== "isdbgrid")
        throw new Error("Tests require real replica-set transactions");
    await initializeMongoSchema();
});
beforeEach(async () => {
    const db = await getDatabase();
    for (const row of await db.listCollections().toArray())
        await db.collection(row.name).deleteMany({});
});
afterAll(async () => {
    try {
        if (env.MONGODB_URI && env.MONGODB_DB_NAME === testName)
            await (await getDatabase()).dropDatabase();
    }
    finally {
        await closeDatabase();
    }
});
describe("MongoDB repository integration", () => {
    it("reuses the connected database", async () => { expect(await getDatabase()).toBe(await getDatabase()); });
    it("retains internal hashes while returning sanitized profiles", async () => {
        await userRepository.createUser(user);
        expect((await userRepository.getRawProfileById("u1"))?.passwordHash).toBe("preserved-hash");
        const publicUser = await userRepository.getProfileById("u1");
        expect(publicUser).toMatchObject({ uid: "u1", hasPassword: true });
        expect(publicUser).not.toHaveProperty("_id");
        expect(publicUser).not.toHaveProperty("passwordHash");
    });
    it("prevents duplicate user identities", async () => {
        const result = await Promise.allSettled([userRepository.createUser(user), userRepository.createUser(user)]);
        expect(result.filter(value => value.status === "fulfilled")).toHaveLength(1);
    });
    it("consumes a challenge only once under concurrent verification", async () => {
        const now = Date.now();
        await authRepository.saveOtpChallenge({ purpose: "signup", phoneNumber: user.phoneNumber, challengeId: "challenge-1", salt: "salt", otpHash: "hashed", expiresAt: now + 60000, ttl: Math.ceil((now + 60000) / 1000), attempts: 0, maxAttempts: 5, resendCount: 0, lastSentAt: now, cooldownUntil: now + 60000 });
        const params = { purpose: "signup" as const, phoneNumber: user.phoneNumber, challengeId: "challenge-1", maxAttempts: 5, nowMs: now, proofTokenHash: "proof", proofExpiresAt: now + 60000, proofTtl: Math.ceil((now + 60000) / 1000), nowIso: new Date(now).toISOString() };
        const result = await Promise.allSettled([authRepository.consumeOtpAndCreateProof(params), authRepository.consumeOtpAndCreateProof({ ...params, proofTokenHash: "proof-2" })]);
        expect(result.filter(value => value.status === "fulfilled")).toHaveLength(1);
        expect(await (await collection("otpProofs")).countDocuments({})).toBe(1);
    });
    it("rejects expired proof without relying on TTL cleanup", async () => {
        await (await collection("otpProofs")).insertOne({ tokenHash: "expired", purpose: "signup", phoneNumber: user.phoneNumber, consumedAt: null, expiresAt: Date.now() - 1 });
        await expect(authRepository.createPhoneUserTransaction({ user, proofTokenHash: "expired", nowMs: Date.now(), nowIso: new Date().toISOString() })).rejects.toMatchObject({ code: "INVALID_OR_EXPIRED_VERIFICATION" });
        expect(await userRepository.getProfileById(user.uid)).toBeNull();
    });
    it("limits concurrent requests atomically", async () => {
        const results = await Promise.all(Array.from({ length: 12 }, () => authRepository.consumeRateLimit({ scope: "test", identifier: "synthetic", limit: 5, windowMs: 60000 })));
        expect(results.filter(row => row.allowed)).toHaveLength(5);
    });
    it("rolls back order writes when the payment update cannot be applied", async () => {
        const order = { id: "o1", userId: "u1", orderDate: new Date().toISOString(), status: "pending" } as any;
        await expect(orderRepository.saveOrderWithPaymentAmount(order, "missing-payment", 10)).rejects.toBeTruthy();
        expect(await orderRepository.getById("o1")).toBeNull();
    });
    it("paginates identical timestamps without duplicates and rejects cross-customer cursors", async () => {
        await (await collection("orders")).insertMany(["1", "2", "3"].map(id => ({ id, userId: "u1", orderDate: "2026-01-01", status: "pending" })));
        const first = await orderRepository.listByUserPaginated("u1", 2);
        const next = await orderRepository.listByUserPaginated("u1", 2, first.nextCursor);
        expect([...first.items, ...next.items].map(row => row.id)).toEqual(["3", "2", "1"]);
        await expect(orderRepository.listByUserPaginated("u2", 2, first.nextCursor)).rejects.toMatchObject({ code: "INVALID_CURSOR" });
    });
});
