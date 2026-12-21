import { ClientSession, Document, Filter, MongoServerError, Sort } from "mongodb";
import { collection } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
export function clean<T>(record: Document | null): T | null {
    if (!record)
        return null;
    const { _id, expiresOn, ...value } = record;
    return value as T;
}
export async function one<T>(name: string, filter: Filter<Document>, session?: ClientSession): Promise<T | null> {
    return clean<T>(await (await collection(name)).findOne(filter, { session }));
}
export async function many<T>(name: string, filter: Filter<Document>, sort: Sort, session?: ClientSession): Promise<T[]> {
    return (await (await collection(name)).find(filter, { session }).sort(sort).toArray()).map(row => clean<T>(row)!);
}
export async function save(name: string, filter: Filter<Document>, value: Document, session?: ClientSession) {
    await (await collection(name)).replaceOne(filter, value, { upsert: true, session });
}
export function isDuplicate(error: unknown): boolean {
    return error instanceof MongoServerError && error.code === 11000;
}
export function required(result: {
    matchedCount: number;
} | Document | null, code = "CONFLICT") {
    if (!result || ("matchedCount" in result && result.matchedCount === 0))
        throw new AppError("The record changed or no longer exists. Please retry.", 409, code);
}
export function expiring<T extends {
    ttl: number;
}>(record: T) {
    return { ...record, expiresOn: new Date(record.ttl * 1000) };
}
type Cursor = {
    v: 1;
    scope: string;
    values: unknown[];
};
export async function page<T>(name: string, filter: Filter<Document>, fields: string[], limit: number, direction: 1 | -1, scope: string, cursor?: string | null) {
    let where = filter;
    if (cursor) {
        let parsed: Cursor;
        try {
            parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
            if (parsed.v !== 1 || parsed.scope !== scope || parsed.values.length !== fields.length || !parsed.values.every(value => typeof value === "string"))
                throw new Error();
        }
        catch {
            throw new AppError("Invalid pagination cursor", 400, "INVALID_CURSOR");
        }
        const op = direction === 1 ? "$gt" : "$lt";
        where = { $and: [filter, { $or: fields.map((field, i) => ({ ...Object.fromEntries(fields.slice(0, i).map((key, j) => [key, parsed.values[j]])), [field]: { [op]: parsed.values[i] } })) }] };
    }
    const take = Math.max(1, Math.min(100, limit));
    const rows = await (await collection(name)).find(where).sort(Object.fromEntries(fields.map(field => [field, direction]))).limit(take + 1).toArray();
    const hasMore = rows.length > take;
    const items = rows.slice(0, take);
    const last = items.at(-1);
    const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ v: 1, scope, values: fields.map(field => last[field]) })).toString("base64url") : null;
    return { items: items.map(row => clean<T>(row)!), hasMore, nextCursor };
}
