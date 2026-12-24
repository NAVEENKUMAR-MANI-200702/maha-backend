import type { IndexDescription } from "mongodb";
import { getDatabase } from "../config/mongodb";
type Definition = {
    required: string[];
    indexes: IndexDescription[];
};
const unique = (...fields: string[]): IndexDescription => ({ key: Object.fromEntries(fields.map(field => [field, 1])), unique: true });
const query = (...fields: string[]): IndexDescription => ({ key: Object.fromEntries(fields.map(field => [field, 1])) });
const ttl: IndexDescription = { key: { expiresOn: 1 }, expireAfterSeconds: 0 };
export const collectionDefinitions: Record<string, Definition> = {
    users: { required: ["uid", "id", "role"], indexes: [unique("uid"), unique("id"), query("role", "createdAt", "uid")] },
    addresses: { required: ["userId", "id"], indexes: [unique("userId", "id"), query("userId", "isDefault"), query("isApproved", "createdAt", "id")] },
    phoneOwners: { required: ["phoneNumber", "uid"], indexes: [unique("phoneNumber"), query("uid")] },
    otpChallenges: { required: ["purpose", "phoneNumber"], indexes: [unique("purpose", "phoneNumber"), ttl] },
    otpProofs: { required: ["tokenHash", "purpose", "phoneNumber"], indexes: [unique("tokenHash"), ttl] },
    whatsappMessages: { required: ["messageId", "challengeId"], indexes: [unique("messageId"), ttl] },
    refreshSessions: { required: ["uid", "tokenHash"], indexes: [unique("uid", "tokenHash"), query("uid"), ttl] },
    rateLimits: { required: ["scope", "identifier"], indexes: [unique("scope", "identifier"), ttl] },
    products: { required: ["id", "name"], indexes: [unique("id"), query("createdAt", "id")] },
    orders: { required: ["id", "userId", "orderDate", "status"], indexes: [unique("id"), query("userId", "orderDate", "id"), query("status", "orderDate", "id"), query("billingFromDeliveries", "billingClosedAt", "endDate", "id"), query("orderDate", "id")] },
    deliverySlots: { required: ["orderId", "userId", "date", "slot"], indexes: [unique("date", "slot", "orderId"), query("date", "slot", "slotStatus", "orderId"), query("orderId", "date", "slot")] },
    payments: { required: ["id", "userId"], indexes: [unique("id"), query("userId", "createdAt", "id"), query("createdAt", "id")] },
    notifications: { required: ["userId", "id", "createdAt"], indexes: [unique("userId", "id"), query("userId", "createdAt", "id"), query("userId", "read")] },
    configuration: { required: ["name"], indexes: [unique("name")] },
    orderChanges: { required: ["orderId", "id", "type", "at"], indexes: [unique("orderId", "id")] },
    auditLogs: {
        required: ["id", "action", "entityType", "entityId", "actorUid", "createdAt"],
        indexes: [
            unique("id"),
            query("createdAt", "id"),
            query("entityType", "createdAt", "id"),
            query("action", "createdAt", "id"),
            query("actorUid", "createdAt", "id"),
        ],
    },
};
// Explicit deployment step. Do not require schema-management privileges on the runtime user.
export async function initializeMongoSchema() {
    const db = await getDatabase();
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(value => value.name));
    for (const [name, definition] of Object.entries(collectionDefinitions)) {
        const validator = { $jsonSchema: {
                bsonType: "object", required: definition.required,
                properties: {
                    ...Object.fromEntries(definition.required.map(field => [field, { bsonType: "string", minLength: 1 }])),
                    expiresOn: { bsonType: "date" },
                },
            } };
        if (!existing.has(name))
            await db.createCollection(name, { validator });
        else
            await db.command({ collMod: name, validator, validationLevel: "strict", validationAction: "error" });
        await db.collection(name).createIndexes(definition.indexes);
    }
}
