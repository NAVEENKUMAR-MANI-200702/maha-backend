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
    addresses: {
        required: ["userId", "id"],
        indexes: [
            unique("userId", "id"),
            query("userId", "isDefault"),
            query("isApproved", "createdAt", "id"),
            query("routeId", "isApproved", "stopOrder", "id"),
            query("deliveryGroupId", "isApproved"),
            { key: { geoPoint: "2dsphere" }, sparse: true },
        ],
    },
    phoneOwners: { required: ["phoneNumber", "uid"], indexes: [unique("phoneNumber"), query("uid")] },
    otpChallenges: { required: ["purpose", "phoneNumber"], indexes: [unique("purpose", "phoneNumber"), ttl] },
    otpProofs: { required: ["tokenHash", "purpose", "phoneNumber"], indexes: [unique("tokenHash"), ttl] },
    whatsappMessages: { required: ["messageId", "challengeId"], indexes: [unique("messageId"), ttl] },
    refreshSessions: { required: ["uid", "tokenHash"], indexes: [unique("uid", "tokenHash"), query("uid"), ttl] },
    rateLimits: { required: ["scope", "identifier"], indexes: [unique("scope", "identifier"), ttl] },
    products: { required: ["id", "name"], indexes: [unique("id"), query("createdAt", "id")] },
    orders: { required: ["id", "userId", "orderDate", "status"], indexes: [unique("id"), query("userId", "orderDate", "id"), query("status", "orderDate", "id"), query("billingFromDeliveries", "billingClosedAt", "endDate", "id"), query("isRecurring", "status", "activationDate", "id"), query("orderDate", "id")] },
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
    routes: {
        required: ["id", "code", "name", "slotScope", "createdAt"],
        indexes: [
            unique("id"),
            unique("code"),
            query("isActive", "sortOrder", "id"),
            query("assignedAgentId", "isActive"),
        ],
    },
    deliveryGroups: {
        required: ["id", "name", "type", "locality", "createdAt"],
        indexes: [
            unique("id"),
            query("isActive", "locality", "name"),
            { key: { geoPoint: "2dsphere" }, sparse: true },
        ],
    },
    routeAssignments: {
        required: ["id", "addressId", "userId", "routeId", "slotScope", "effectiveFrom", "createdAt"],
        indexes: [
            unique("id"),
            { key: { requestId: 1, addressId: 1, slotScope: 1 }, unique: true, partialFilterExpression: { requestId: { $type: "string" } } },
            query("addressId", "slotScope", "effectiveFrom", "effectiveTo"),
            query("routeId", "effectiveTo", "slotScope", "stopOrder"),
            query("effectiveFrom", "status"),
        ],
    },
    dailyDispatches: {
        required: ["id", "date", "slot", "routeId", "status", "createdAt"],
        indexes: [
            unique("id"),
            unique("date", "slot", "routeId"),
            query("date", "slot", "status"),
            query("assignedAgentId", "date", "slot"),
        ],
    },
    operationalAlerts: {
        required: ["id", "type", "severity", "status", "title", "createdAt"],
        indexes: [
            unique("id"),
            { key: { dedupeKey: 1 }, unique: true, partialFilterExpression: { dedupeKey: { $type: "string" }, status: { $in: ["open", "acknowledged"] } } },
            query("status", "severity", "createdAt"),
            query("routeId", "status"),
        ],
    },
    agentAvailability: {
        required: ["id", "agentId", "date", "slot", "status", "updatedAt"],
        indexes: [
            unique("id"),
            unique("agentId", "date", "slot"),
            query("date", "slot", "status"),
        ],
    },
    inventoryReconciliations: {
        required: ["id", "date", "slot", "routeId", "status", "createdAt"],
        indexes: [
            unique("id"),
            unique("date", "slot", "routeId"),
            query("date", "slot", "status"),
            query("agentId", "date"),
        ],
    },
    packagingTransactions: {
        required: ["id", "date", "itemType", "direction", "actorUid", "createdAt"],
        indexes: [
            unique("id"),
            query("userId", "itemType", "createdAt"),
            query("routeId", "date"),
            query("agentId", "date"),
            query("date", "createdAt"),
        ],
    },
    vehicles: {
        required: ["id", "label", "type", "createdAt"],
        indexes: [
            unique("id"),
            unique("label"),
            query("isActive", "type"),
            query("assignedRouteId", "isActive"),
        ],
    },
    suppliers: {
        required: ["id", "name", "createdAt"],
        indexes: [
            unique("id"),
            query("isActive", "name"),
        ],
    },
    procurementOrders: {
        required: ["id", "supplierId", "date", "productName", "status", "createdAt"],
        indexes: [
            unique("id"),
            query("date", "status"),
            query("supplierId", "date"),
        ],
    },
    routeExpenses: {
        required: ["id", "routeId", "date", "category", "recordedBy", "createdAt"],
        indexes: [
            unique("id"),
            query("date", "routeId"),
            query("routeId", "date"),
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
