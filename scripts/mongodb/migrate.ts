import "dotenv/config";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DynamoDBClient, ScanCommand, AttributeValue } from "@aws-sdk/client-dynamodb";
import { MongoClient, Document } from "mongodb";
import { canonical, transform } from "./transform";
const args = process.argv.slice(2);
const argument = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const apply = args.includes("--apply");
const verify = args.includes("--verify");
const source = argument("--source-table");
const target = argument("--target-db");
const uri = process.env.MONGODB_URI;
const size = Number(argument("--batch-size") ?? 100);
const checkpointPath = resolve(argument("--checkpoint") ?? ".aws-sam/mongodb-migration/checkpoint.json");
type Checkpoint = {
    version: 1;
    source: string;
    target: string; cluster: string;
    now: number;
    lastKey?: Record<string, AttributeValue>;
    read: number;
    skipped: number;
    written: number;
    complete: boolean;
};
async function retry<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0;; attempt++)
        try {
            return await operation();
        }
        catch (error) {
            const code = (error as {
                code?: number;
            })?.code;
            if (attempt >= 5 || [11000, 121, 13, 18].includes(code ?? 0))
                throw error;
            await new Promise(done => setTimeout(done, Math.min(5000, 100 * 2 ** attempt) + Math.random() * 100));
        }
}
function checkpoint(value: Checkpoint) {
    mkdirSync(dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath + ".tmp", JSON.stringify(value), { mode: 0o600 });
    renameSync(checkpointPath + ".tmp", checkpointPath);
}
async function main() {
    if (!source || !target || !/^[A-Za-z0-9_-]+$/.test(target))
        throw new Error("Explicit --source-table and --target-db are required");
    if (!Number.isInteger(size) || size < 1 || size > 1000)
        throw new Error("Batch size must be 1 through 1000");
    if (apply && /prod/i.test(source + target) && !args.includes("--approved-production-migration"))
        throw new Error("Production migration requires separate approval");
    if ((apply || verify) && !uri)
        throw new Error("MONGODB_URI is required for writes");
    if ((apply || verify) && !args.includes("--source-writes-frozen"))
        throw new Error("Freeze source writes before an import so the scan can be reconciled");
    const dbClient = (apply || verify) ? new MongoClient(uri!, { maxPoolSize: 3, serverSelectionTimeoutMS: 10000, ignoreUndefined: true }) : undefined;
    const dynamo = new DynamoDBClient({ region: process.env.AWS_REGION ?? "ap-south-1", ...(process.env.MIGRATION_DYNAMODB_ENDPOINT ? { endpoint: process.env.MIGRATION_DYNAMODB_ENDPOINT } : {}) });
    let state: Checkpoint = { version: 1, source, target, cluster: createHash("sha256").update(uri ?? "dry-run").digest("hex"), now: Date.now(), read: 0, skipped: 0, written: 0, complete: false };
    if (apply && existsSync(checkpointPath)) {
        state = JSON.parse(readFileSync(checkpointPath, "utf8"));
        if (state.version !== 1 || state.source !== source || state.target !== target || state.cluster !== createHash("sha256").update(uri ?? "dry-run").digest("hex"))
            throw new Error("Checkpoint belongs to a different migration");
        if (state.complete)
            throw new Error("Migration already finished. Use a new checkpoint for a fresh verification scan");
    }
    try {
        const db = dbClient ? (await dbClient.connect()).db(target) : undefined;
        // Setup is explicit and separate. Missing unique indexes must block an import.
        if (db) {
            const { collectionDefinitions } = await import("../../src/models/mongoSchema");
            for (const [name, definition] of Object.entries(collectionDefinitions)) {
                const indexes = await db.collection(name).indexes();
                for (const index of definition.indexes.filter(index => index.unique)) {
                    if (!indexes.some(existing => existing.unique && canonical(existing.key) === canonical(index.key)))
                        throw new Error("Required unique indexes are missing. Run mongodb:setup first");
                }
            }
        }
        const counts = new Map<string, number>();
        let lastKey = state.lastKey;
        do {
            const page = await retry(() => dynamo.send(new ScanCommand({ TableName: source, Limit: size, ExclusiveStartKey: lastKey, ConsistentRead: true })));
            const records = [];
            let skipped = 0;
            for (const item of page.Items ?? []) {
                try {
                    const result = transform(item, state.now);
                    if (result) {
                        records.push(result);
                        counts.set(result.collection, (counts.get(result.collection) ?? 0) + 1);
                    }
                    else
                        skipped++;
                }
                catch {
                    const fingerprint = createHash("sha256").update(canonical({ PK: item.PK, SK: item.SK })).digest("hex");
                    console.error("Invalid record blocks migration", { fingerprint });
                    throw new Error("Investigate the rejected record before resuming");
                }
            }
            if (db) {
                const grouped = new Map<string, typeof records>();
                for (const row of records) {
                    const group = grouped.get(row.collection) ?? [];
                    group.push(row);
                    grouped.set(row.collection, group);
                }
                for (const [name, group] of grouped) {
                    if (apply)
                        await retry(() => db.collection(name).bulkWrite(group.map(row => ({ replaceOne: { filter: row.filter, replacement: row.document, upsert: true } })), { ordered: true }));
                    for (const row of group) {
                        const result = await retry(() => db.collection(name).findOne(row.filter));
                        if (!result)
                            throw new Error("Verification found a missing document");
                        const { _id, ...value } = result;
                        if (canonical(value) !== canonical(row.document))
                            throw new Error("Field-level verification failed");
                    }
                }
            }
            state.read += (page.Items ?? []).length;
            state.skipped += skipped;
            state.written += records.length;
            lastKey = page.LastEvaluatedKey;
            state.lastKey = lastKey;
            state.complete = !lastKey;
            if (apply)
                checkpoint(state);
            console.log("Migration progress", { mode: apply ? "apply" : verify ? "verify" : "dry-run", read: state.read, expiredSkipped: state.skipped, eligible: state.written, complete: state.complete });
        } while (lastKey);
        if (verify && db) {
            const { collectionDefinitions } = await import("../../src/models/mongoSchema");
            for (const name of Object.keys(collectionDefinitions)) {
                const expected = counts.get(name) ?? 0, actual = await db.collection(name).countDocuments({});
                if (actual !== expected)
                    throw new Error("Source and destination counts differ");
                console.log("Verified collection counts", { collection: name, count: actual });
            }
            const checks = [
                { collection: "orders", field: "paymentId", foreign: "payments", foreignField: "id" },
                { collection: "addresses", field: "userId", foreign: "users", foreignField: "uid" },
                { collection: "deliverySlots", field: "orderId", foreign: "orders", foreignField: "id" },
                { collection: "phoneOwners", field: "uid", foreign: "users", foreignField: "uid" }
            ];
            for (const check of checks) {
                const invalid = await db.collection(check.collection).aggregate([
                    { $lookup: { from: check.foreign, localField: check.field, foreignField: check.foreignField, as: "matched" } },
                    { $match: { "matched.0": { $exists: false } } }, { $count: "count" }
                ]).toArray();
                if (invalid.length)
                    throw new Error("Relationship verification failed");
            }
            console.log("All collection counts, fields and relationships verified");
        }
    }
    finally {
        await dbClient?.close();
        dynamo.destroy();
    }
}
void main().catch(error => {
    // Never print provider errors that might include credentials or customer fields.
    console.error("Migration failed. The last successful checkpoint is retained.");
    process.exitCode = 1;
});
