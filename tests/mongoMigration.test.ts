import { describe, expect, it } from "vitest";
import { canonical, decode, transform } from "../scripts/mongodb/transform";
import { collectionDefinitions } from "../src/models/mongoSchema";
describe("MongoDB data transformation", () => {
    it("preserves string identities and hashes while removing DynamoDB keys", () => {
        const result = transform({ PK: { S: "USER#u1" }, SK: { S: "PROFILE" }, uid: { S: "u1" }, id: { S: "u1" }, passwordHash: { S: "existing-hash" }, GSI1PK: { S: "ENTITY#USER" } }, 0)!;
        expect(result.collection).toBe("users");
        expect(result.document).toEqual({ uid: "u1", id: "u1", passwordHash: "existing-hash" });
    });
    it("extracts address ownership without replacing IDs", () => {
        expect(transform({ PK: { S: "USER#u1" }, SK: { S: "ADDRESS#a1" }, id: { S: "a1" } }, 0)?.filter).toEqual({ userId: "u1", id: "a1" });
    });
    it("rejects unsafe source numbers and unknown entities", () => {
        expect(() => decode({ N: "9007199254740993" })).toThrow("precision");
        expect(() => transform({ PK: { S: "UNKNOWN#1" }, SK: { S: "META" } }, 0)).toThrow("Unknown");
        expect(decode({ N: "12.5" })).toBe(12.5);
    });
    it("rejects an ID that differs from its source key", () => {
        expect(() => transform({ PK: { S: "ORDER#o1" }, SK: { S: "METADATA" }, id: { S: "o2" } }, 0)).toThrow("identity");
    });
    it("skips expired auth records but preserves active session expiry", () => {
        const value = { PK: { S: "USER#u1" }, SK: { S: "SESSION#hash" }, ttl: { N: "20" }, expiresAt: { N: "19000" } };
        expect(transform(value, 20000)).toBeNull();
        expect(transform(value, 0)?.document).toMatchObject({ uid: "u1", tokenHash: "hash", expiresOn: new Date(20000) });
    });
    it("canonical comparison is stable for nested field ordering", () => {
        expect(canonical({ a: 1, b: { c: 2, d: 3 } })).toBe(canonical({ b: { d: 3, c: 2 }, a: 1 }));
    });
    it("puts a history record of the old table into orderChanges", () => {
        const result = transform({ PK: { S: "ORDER#o1" }, SK: { S: "CHANGE#req-1" }, entityType: { S: "ORDER_CHANGE" }, id: { S: "req-1" }, orderId: { S: "o1" }, type: { S: "skip" }, at: { S: "2026-12-17T04:30:00.000Z" } }, 0)!;
        expect(result.collection).toBe("orderChanges");
        expect(result.filter).toEqual({ orderId: "o1", id: "req-1" });
        expect(result.document).toEqual({ id: "req-1", orderId: "o1", type: "skip", at: "2026-12-17T04:30:00.000Z" });
        expect(collectionDefinitions.orderChanges).toEqual({ required: ["orderId", "id", "type", "at"], indexes: [{ key: { orderId: 1, id: 1 }, unique: true }] });
    });
    it("defines unique identities and Date TTL indexes separately", () => {
        expect(collectionDefinitions.phoneOwners.indexes).toContainEqual({ key: { phoneNumber: 1 }, unique: true });
        expect(collectionDefinitions.otpChallenges.indexes).toContainEqual({ key: { expiresOn: 1 }, expireAfterSeconds: 0 });
        expect(collectionDefinitions.orders.indexes).toContainEqual({ key: { userId: 1, orderDate: 1, id: 1 } });
    });
});
