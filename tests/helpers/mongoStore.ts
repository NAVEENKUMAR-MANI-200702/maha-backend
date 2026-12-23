// Unit-test bridge for historical fixtures. Production code never imports this module.
// Real transaction/concurrency verification lives in tests/mongodb.
import { vi } from "vitest";
import { MongoServerError } from "mongodb";
import * as mongo from "../../src/config/mongodb";
import * as keys from "../../scripts/dynamodb/legacy/dynamoKeys";
import { transform } from "../../scripts/mongodb/transform";
const clone = <T>(value: T): T => structuredClone(value);
function attribute(value: any): any {
    if (value === null)
        return { NULL: true };
    if (typeof value === "string")
        return { S: value };
    if (typeof value === "number")
        return { N: String(value) };
    if (typeof value === "boolean")
        return { BOOL: value };
    if (Array.isArray(value))
        return { L: value.map(attribute) };
    return { M: Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([key, v]) => [key, attribute(v)])) };
}
function matches(row: any, filter: any): boolean {
    return Object.entries(filter).every(([key, value]: [
        string,
        any
    ]) => {
        if (key === "$or")
            return value.some((item: any) => matches(row, item));
        if (key === "$and")
            return value.every((item: any) => matches(row, item));
        const actual = row[key];
        if (value === null)
            return actual == null;
        if (value && typeof value === "object" && !(value instanceof Date))
            return Object.entries(value).every(([op, expected]: [
                string,
                any
            ]) => {
                if (op === "$gt")
                    return actual > expected;
                if (op === "$lt")
                    return actual < expected;
                if (op === "$in")
                    return expected.includes(actual);
                if (op === "$ne")
                    return actual !== expected;
                if (op === "$exists")
                    return (actual !== undefined) === expected;
                throw new Error("Unsupported test filter " + op);
            });
        return actual === value;
    });
}
function sourceKeys(name: string, doc: any): any {
    switch (name) {
        case "users": return keys.userKeys(doc.uid, doc.role, doc.createdAt ?? "", doc.phoneVerified ? doc.phoneNumber : undefined);
        case "addresses": return keys.addressKeys(doc.userId, doc.id);
        case "phoneOwners": return keys.phoneIndexKeys(doc.phoneNumber);
        case "otpChallenges": return keys.otpChallengeKeys(doc.purpose, doc.phoneNumber);
        case "otpProofs": return keys.otpProofKeys(doc.tokenHash);
        case "refreshSessions": return keys.refreshSessionKeys(doc.uid, doc.tokenHash);
        case "rateLimits": return keys.rateLimitKeys(doc.scope, doc.identifier);
        case "whatsappMessages": return keys.whatsappMessageStatusKeys(doc.messageId);
        case "products": return keys.productKeys(doc.id, doc.createdAt);
        case "orders": return keys.orderKeys(doc.id, doc.userId, doc.status, doc.orderDate);
        case "orderChanges": return keys.changeKeys(doc.orderId, doc.id);
        case "payments": return keys.paymentKeys(doc.id, doc.userId, doc.createdAt ?? "");
        case "deliverySlots": return keys.scheduleKeys(doc.date, doc.slot, doc.orderId, doc.slotStatus);
        case "notifications": return keys.notificationKeys(doc.userId, doc.createdAt, doc.id);
        case "configuration": return doc.name === "coverage" ? keys.coverageConfigKeys() : keys.locationConfigKeys();
        default: throw new Error("Unknown test collection " + name);
    }
}
export function mockMongoFromLegacyFixtures(table: Map<string, any>) {
    const rows = (name: string) => [...table.entries()].flatMap(([key, row]) => {
        // Stored fields can contain a Date-only MongoDB TTL value after a write.
        const { expiresOn, ...rest } = row;
        const parsed = transform(Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined).map(([k, v]) => [k, attribute(v)])), 0);
        return parsed?.collection === name ? [{ key, doc: { ...parsed.document, ...(expiresOn ? { expiresOn } : {}) } }] : [];
    });
    const put = (name: string, doc: any) => {
        const source = sourceKeys(name, doc);
        const key = source.PK + "|" + source.SK;
        table.set(key, clone({ ...doc, ...source }));
        return key;
    };
    vi.spyOn(mongo, "collection").mockImplementation(async (name: string) => ({
        findOne: async (filter: any) => clone(rows(name).find(row => matches(row.doc, filter))?.doc ?? null),
        find: (filter: any) => {
            let found: any[] = rows(name).filter(row => matches(row.doc, filter)).map(row => row.doc);
            const cursor = { sort: (sort: any) => { found.sort((a, b) => { for (const [field, dir] of Object.entries(sort)) {
                    if (a[field] < b[field])
                        return -Number(dir);
                    if (a[field] > b[field])
                        return Number(dir);
                } return 0; }); return cursor; }, limit: (count: number) => { found = found.slice(0, count); return cursor; }, toArray: async () => clone(found) };
            return cursor;
        },
        insertOne: async (doc: any) => {
            const source = sourceKeys(name, doc);
            if (table.has(source.PK + "|" + source.SK))
                throw new MongoServerError({ message: "duplicate", code: 11000 });
            put(name, doc);
            return { acknowledged: true };
        },
        insertMany: async (docs: any[]) => { for (const doc of docs)
            put(name, doc); },
        replaceOne: async (filter: any, doc: any, options: any = {}) => {
            const current = rows(name).find(row => matches(row.doc, filter));
            if (!current && !options.upsert)
                return { matchedCount: 0 };
            if (current)
                table.delete(current.key);
            put(name, doc);
            return { matchedCount: current ? 1 : 0, upsertedCount: current ? 0 : 1 };
        },
        updateOne: async (filter: any, update: any) => change(name, filter, update, false),
        updateMany: async (filter: any, update: any) => change(name, filter, update, true),
        findOneAndUpdate: async (filter: any, update: any) => {
            const current = rows(name).find(row => matches(row.doc, filter));
            if (!current)
                return null;
            change(name, filter, update, false);
            return clone(rows(name).find(row => row.key === current.key)?.doc ?? null);
        },
        deleteOne: async (filter: any) => { const row = rows(name).find(row => matches(row.doc, filter)); if (row)
            table.delete(row.key); return { deletedCount: row ? 1 : 0 }; },
        deleteMany: async (filter: any) => { const found = rows(name).filter(row => matches(row.doc, filter)); found.forEach(row => table.delete(row.key)); return { deletedCount: found.length }; },
        countDocuments: async (filter: any) => rows(name).filter(row => matches(row.doc, filter)).length,
        bulkWrite: async (ops: any[]) => { for (const op of ops) {
            if (op.replaceOne)
                put(name, op.replaceOne.replacement);
            if (op.deleteOne) {
                const found = rows(name).find(row => matches(row.doc, op.deleteOne.filter));
                if (found)
                    table.delete(found.key);
            }
        } },
    }) as any);
    function change(name: string, filter: any, update: any, all: boolean) {
        let found = rows(name).filter(row => matches(row.doc, filter));
        if (!all)
            found = found.slice(0, 1);
        for (const row of found) {
            const next = { ...row.doc, ...update.$set };
            for (const [k, v] of Object.entries(update.$inc ?? {}))
                next[k] = Number(next[k] ?? 0) + Number(v);
            for (const [k, v] of Object.entries(update.$addToSet ?? {})) next[k] = [...new Set([...(next[k] ?? []), v])];
            put(name, next);
        }
        return { matchedCount: found.length, modifiedCount: found.length };
    }
    let tail = Promise.resolve();
    vi.spyOn(mongo, "withTransaction").mockImplementation(((work: any) => {
        const next = tail.then(async () => { const snapshot = clone([...table]); try {
            return await work({});
        }
        catch (error) {
            table.clear();
            snapshot.forEach(([k, v]: any) => table.set(k, v));
            throw error;
        } });
        tail = next.then(() => undefined, () => undefined);
        return next;
    }) as any);
}
