import { Binary, Decimal128, BSON } from "mongodb";
import type { AttributeValue } from "@aws-sdk/client-dynamodb";
function numeric(text: string): number {
    const value = Number(text);
    const canonical = (s: string) => Decimal128.fromString(s).toString().replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || canonical(String(value)) !== canonical(text)) {
        throw new Error("Numeric value cannot be represented by the existing API without precision loss");
    }
    return value;
}
export function decode(value: AttributeValue): unknown {
    if (value.S !== undefined)
        return value.S;
    if (value.N !== undefined)
        return numeric(value.N);
    if (value.B !== undefined)
        return new Binary(value.B);
    if (value.BOOL !== undefined)
        return value.BOOL;
    if (value.NULL)
        return null;
    if (value.L)
        return value.L.map(decode);
    if (value.M)
        return Object.fromEntries(Object.entries(value.M).map(([key, item]) => [key, decode(item)]));
    if (value.SS)
        return [...value.SS].sort();
    if (value.NS)
        return value.NS.map(numeric).sort((a, b) => a - b);
    if (value.BS)
        return value.BS.map(item => new Binary(item));
    throw new Error("Unsupported DynamoDB attribute");
}
export type Transformed = {
    collection: string;
    filter: Record<string, unknown>;
    document: Record<string, unknown>;
};
export function transform(source: Record<string, AttributeValue>, now: number): Transformed | null {
    const raw = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, decode(value)]));
    const pk = String(raw.PK ?? ""), sk = String(raw.SK ?? "");
    const document = Object.fromEntries(Object.entries(raw).filter(([key]) => !/^(PK|SK|GSI[123][PS]K|entityType)$/.test(key)));
    const tail = (prefix: string) => pk.slice(prefix.length);
    let name: string, filter: Record<string, unknown>;
    if (pk.startsWith("USER#") && sk === "PROFILE") {
        name = "users";
        filter = { uid: tail("USER#") };
    }
    else if (pk.startsWith("USER#") && sk.startsWith("ADDRESS#")) {
        name = "addresses";
        document.userId = tail("USER#");
        filter = { userId: document.userId, id: sk.slice(8) };
    }
    else if (pk.startsWith("USER#") && sk.startsWith("NOTIF#")) {
        name = "notifications";
        document.userId = tail("USER#");
        filter = { userId: document.userId, id: document.id };
    }
    else if (pk.startsWith("USER#") && sk.startsWith("SESSION#")) {
        name = "refreshSessions";
        filter = { uid: tail("USER#"), tokenHash: sk.slice(8) };
    }
    else if (pk.startsWith("PHONE#")) {
        name = "phoneOwners";
        filter = { phoneNumber: tail("PHONE#") };
    }
    else if (pk.startsWith("OTP_PROOF#")) {
        name = "otpProofs";
        document.tokenHash = tail("OTP_PROOF#");
        filter = { tokenHash: document.tokenHash };
    }
    else if (pk.startsWith("OTP#")) {
        name = "otpChallenges";
        filter = { purpose: document.purpose, phoneNumber: document.phoneNumber };
    }
    else if (pk.startsWith("WA_MSG#")) {
        name = "whatsappMessages";
        filter = { messageId: tail("WA_MSG#") };
    }
    else if (pk.startsWith("RATELIMIT#")) {
        const remainder = tail("RATELIMIT#"), split = remainder.indexOf("#");
        if (split < 1)
            throw new Error("Invalid rate-limit identity");
        document.scope = remainder.slice(0, split);
        document.identifier = remainder.slice(split + 1);
        name = "rateLimits";
        filter = { scope: document.scope, identifier: document.identifier };
    }
    else if (pk.startsWith("PRODUCT#")) {
        name = "products";
        filter = { id: tail("PRODUCT#") };
    }
    else if (pk.startsWith("ORDER#") && sk.startsWith("CHANGE#")) {
        name = "orderChanges";
        filter = { orderId: tail("ORDER#"), id: sk.slice(7) };
    }
    else if (pk.startsWith("ORDER#")) {
        name = "orders";
        filter = { id: tail("ORDER#") };
    }
    else if (pk.startsWith("PAYMENT#")) {
        name = "payments";
        filter = { id: tail("PAYMENT#") };
    }
    else if (pk.startsWith("SCHEDULE#")) {
        name = "deliverySlots";
        filter = { date: document.date, slot: document.slot, orderId: document.orderId };
    }
    else if (pk === "CONFIG#LOCATION") {
        name = "configuration";
        document.name = "location";
        filter = { name: "location" };
    }
    else if (pk === "CONFIG#COVERAGE") {
        name = "configuration";
        document.name = "coverage";
        filter = { name: "coverage" };
    }
    else
        throw new Error("Unknown source entity");
    for (const [field, value] of Object.entries(filter)) {
        if (typeof value !== "string" || !value)
            throw new Error("Missing stable identity");
        if (document[field] !== undefined && document[field] !== value)
            throw new Error("Source identity does not match its key");
        document[field] = value;
    }
    const temporary = ["otpChallenges", "otpProofs", "whatsappMessages", "refreshSessions", "rateLimits"].includes(name);
    if (temporary) {
        if (typeof document.ttl !== "number")
            throw new Error("Temporary record has no valid TTL");
        const expires = typeof document.expiresAt === "number" ? document.expiresAt : document.ttl * 1000;
        if (expires <= now)
            return null;
        document.expiresOn = new Date(document.ttl * 1000);
    }
    return { collection: name, filter, document };
}
export function canonical(value: unknown): string {
    const sorted = (item: any): any => Array.isArray(item) ? item.map(sorted) : item && typeof item === "object" ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted(item[key])])) : item;
    return JSON.stringify(sorted(BSON.EJSON.serialize(value, { relaxed: false })));
}
