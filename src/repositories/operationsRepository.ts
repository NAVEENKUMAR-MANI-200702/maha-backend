import { Document, Filter } from "mongodb";
import { collection } from "../config/mongodb";
import {
  AgentAvailabilityRecord,
  DeliverySlot,
  InventoryReconciliation,
  PackagingTransaction,
} from "../models/domain";
import { clean, many, one } from "./mongoRepository";

export const operationsRepository = {
  /* ---------- Agent Availability ---------- */
  listAvailability: (date: string, slot: DeliverySlot) =>
    many<AgentAvailabilityRecord>("agentAvailability", { date, slot }, { agentId: 1 }),
  listAvailabilityRange: (from: string, to: string) =>
    many<AgentAvailabilityRecord>(
      "agentAvailability",
      { date: { $gte: from, $lte: to } },
      { date: -1, slot: 1, agentId: 1 },
    ),
  async upsertAvailability(record: AgentAvailabilityRecord) {
    await (await collection("agentAvailability")).replaceOne(
      { agentId: record.agentId, date: record.date, slot: record.slot },
      { ...record },
      { upsert: true },
    );
    return record;
  },

  /* ---------- Inventory Reconciliations ---------- */
  getReconciliationById: (id: string) =>
    one<InventoryReconciliation>("inventoryReconciliations", { id }),
  getReconciliationByKey: (date: string, slot: DeliverySlot, routeId: string) =>
    one<InventoryReconciliation>("inventoryReconciliations", { date, slot, routeId }),
  listReconciliations: (filter: { date?: string; slot?: DeliverySlot; routeId?: string; status?: string }) => {
    const where: Filter<Document> = {};
    if (filter.date) where.date = filter.date;
    if (filter.slot) where.slot = filter.slot;
    if (filter.routeId) where.routeId = filter.routeId;
    if (filter.status) where.status = filter.status;
    return many<InventoryReconciliation>("inventoryReconciliations", where, { date: -1, slot: 1, routeCode: 1 });
  },
  listReconciliationsRange: (from: string, to: string) =>
    many<InventoryReconciliation>(
      "inventoryReconciliations",
      { date: { $gte: from, $lte: to } },
      { date: -1, slot: 1, routeCode: 1 },
    ),
  async saveReconciliation(doc: InventoryReconciliation) {
    await (await collection("inventoryReconciliations")).replaceOne(
      { date: doc.date, slot: doc.slot, routeId: doc.routeId },
      { ...doc },
      { upsert: true },
    );
    return doc;
  },

  /* ---------- Packaging Transactions ---------- */
  async insertPackagingTx(tx: PackagingTransaction) {
    await (await collection("packagingTransactions")).insertOne({ ...tx });
    return tx;
  },
  async listPackagingTx(filter: {
    routeId?: string;
    userId?: string;
    agentId?: string;
    itemType?: string;
    limit?: number;
  }) {
    const where: Filter<Document> = {};
    if (filter.routeId) where.routeId = filter.routeId;
    if (filter.userId) where.userId = filter.userId;
    if (filter.agentId) where.agentId = filter.agentId;
    if (filter.itemType) where.itemType = filter.itemType;
    const rows = await (await collection("packagingTransactions"))
      .find(where)
      .sort({ createdAt: -1, id: -1 })
      .limit(Math.max(1, Math.min(200, filter.limit ?? 100)))
      .toArray();
    return rows.map((r) => clean<PackagingTransaction>(r)!);
  },
  listPackagingTxRange: (from: string, to: string) =>
    many<PackagingTransaction>(
      "packagingTransactions",
      { date: { $gte: from, $lte: to } },
      { date: -1, createdAt: -1 },
    ),
};
