import { ClientSession, Document, Filter } from "mongodb";
import { collection } from "../config/mongodb";
import {
  Address,
  AlertSeverity,
  AlertStatus,
  DailyDispatch,
  DEFAULT_WORKLOAD_WEIGHTS,
  DeliveryGroup,
  DeliverySlot,
  OperationalAlert,
  Route,
  RouteAssignment,
  RouteSlotScope,
  RouteWorkloadWeights,
} from "../models/domain";
import { clean, many, one } from "./mongoRepository";

export type StoredAddress = Address & { userId: string };

export const routeRepository = {
  /* ---------- Routes ---------- */
  listRoutes: (includeArchived = false) =>
    many<Route>("routes", includeArchived ? {} : { isActive: true }, { sortOrder: 1, code: 1 }),
  getRouteById: (id: string) => one<Route>("routes", { id }),
  getRouteByCode: (code: string) => one<Route>("routes", { code: code.toUpperCase() }),
  async createRoute(route: Route, session?: ClientSession) {
    await (await collection("routes")).insertOne({ ...route }, { session });
    return route;
  },
  async updateRoute(id: string, updates: Partial<Route>, session?: ClientSession) {
    const { id: _id, createdAt: _createdAt, ...patch } = updates;
    return clean<Route>(
      await (await collection("routes")).findOneAndUpdate(
        { id },
        { $set: patch },
        { returnDocument: "after", session },
      ),
    );
  },

  /* ---------- Workload weights config ---------- */
  async getWorkloadWeights(): Promise<RouteWorkloadWeights> {
    const doc = await one<{ name: string; weights: Partial<RouteWorkloadWeights> }>(
      "configuration",
      { name: "routeWorkloadWeights" },
    );
    return { ...DEFAULT_WORKLOAD_WEIGHTS, ...(doc?.weights ?? {}) };
  },
  async setWorkloadWeights(weights: Partial<RouteWorkloadWeights>): Promise<RouteWorkloadWeights> {
    const merged: RouteWorkloadWeights = { ...DEFAULT_WORKLOAD_WEIGHTS, ...weights };
    await (await collection("configuration")).replaceOne(
      { name: "routeWorkloadWeights" },
      { name: "routeWorkloadWeights", weights: merged, updatedAt: new Date().toISOString() },
      { upsert: true },
    );
    return merged;
  },

  /* ---------- Delivery Groups ---------- */
  listGroups: (includeInactive = false) =>
    many<DeliveryGroup>("deliveryGroups", includeInactive ? {} : { isActive: true }, { locality: 1, name: 1 }),
  getGroupById: (id: string) => one<DeliveryGroup>("deliveryGroups", { id }),
  async createGroup(group: DeliveryGroup, session?: ClientSession) {
    await (await collection("deliveryGroups")).insertOne({ ...group }, { session });
    return group;
  },
  async updateGroup(id: string, updates: Partial<DeliveryGroup>, session?: ClientSession) {
    const { id: _id, createdAt: _createdAt, ...patch } = updates;
    return clean<DeliveryGroup>(
      await (await collection("deliveryGroups")).findOneAndUpdate(
        { id },
        { $set: patch },
        { returnDocument: "after", session },
      ),
    );
  },

  /* ---------- Addresses (admin / internal ops queries) ---------- */
  async listApprovedAddresses(): Promise<StoredAddress[]> {
    return many<StoredAddress>("addresses", { isApproved: "approved" }, { routeId: 1, stopOrder: 1, id: 1 });
  },
  async listAddressesByRoute(routeId: string): Promise<StoredAddress[]> {
    return many<StoredAddress>(
      "addresses",
      { isApproved: "approved", $or: [{ routeId }, { eveningRouteId: routeId }] },
      { stopOrder: 1, locality: 1, id: 1 },
    );
  },
  async listAddressesByGroup(groupId: string): Promise<StoredAddress[]> {
    return many<StoredAddress>("addresses", { deliveryGroupId: groupId }, { floorNumber: 1, doorNumber: 1, id: 1 });
  },
  async countApprovedByRoute(routeId: string): Promise<number> {
    return (await collection("addresses")).countDocuments({
      isApproved: "approved",
      $or: [{ routeId }, { eveningRouteId: routeId }],
    });
  },
  async patchAddressInternal(
    userId: string,
    addressId: string,
    patch: Partial<Address>,
    session?: ClientSession,
  ): Promise<void> {
    await (await collection("addresses")).updateOne(
      { userId, id: addressId },
      { $set: patch },
      { session },
    );
  },

  /* ---------- Effective-Dated Route Assignments ---------- */
  async insertAssignment(assignment: RouteAssignment, session?: ClientSession) {
    await (await collection("routeAssignments")).insertOne({ ...assignment }, { session });
    return assignment;
  },
  getAssignmentById: (id: string) => one<RouteAssignment>("routeAssignments", { id }),
  findByRequestId: (requestId: string, addressId: string, slotScope: RouteSlotScope) =>
    one<RouteAssignment>("routeAssignments", { requestId, addressId, slotScope }),
  listAssignmentsForAddress: (addressId: string) =>
    many<RouteAssignment>("routeAssignments", { addressId }, { effectiveFrom: -1, createdAt: -1 }),
  listAssignmentsForAddresses: (addressIds: string[]) =>
    addressIds.length === 0
      ? Promise.resolve([])
      : many<RouteAssignment>(
          "routeAssignments",
          { addressId: { $in: [...new Set(addressIds)] }, status: { $ne: "cancelled" } },
          { effectiveFrom: -1, createdAt: -1 },
        ),
  listPendingAssignments: (todayIst: string) =>
    many<RouteAssignment>(
      "routeAssignments",
      { status: "scheduled", effectiveFrom: { $gt: todayIst } },
      { effectiveFrom: 1, createdAt: 1 },
    ),
  listActiveAssignmentsForDate: (date: string) =>
    many<RouteAssignment>(
      "routeAssignments",
      {
        status: { $in: ["active", "scheduled", "ended"] },
        effectiveFrom: { $lte: date },
        $or: [{ effectiveTo: null }, { effectiveTo: { $gte: date } }],
      },
      { effectiveFrom: -1, createdAt: -1 },
    ),
  async updateAssignment(id: string, patch: Partial<RouteAssignment>, session?: ClientSession) {
    const { id: _id, ...rest } = patch;
    return clean<RouteAssignment>(
      await (await collection("routeAssignments")).findOneAndUpdate(
        { id },
        { $set: rest },
        { returnDocument: "after", session },
      ),
    );
  },
  async endOpenAssignments(
    addressId: string,
    slotScope: RouteSlotScope,
    effectiveTo: string,
    session?: ClientSession,
  ) {
    const matchScopes: RouteSlotScope[] = slotScope === "both" ? ["both", "morning", "evening"] : [slotScope];
    await (await collection("routeAssignments")).updateMany(
      {
        addressId,
        slotScope: { $in: matchScopes },
        status: { $in: ["active", "scheduled"] },
        effectiveTo: null,
      },
      { $set: { effectiveTo, status: "ended", updatedAt: new Date().toISOString() } },
      { session },
    );
  },

  /* ---------- Daily Dispatches ---------- */
  getDispatchById: (id: string) => one<DailyDispatch>("dailyDispatches", { id }),
  getDispatchByKey: (date: string, slot: DeliverySlot, routeId: string) =>
    one<DailyDispatch>("dailyDispatches", { date, slot, routeId }),
  async listDispatches(filter: {
    date?: string;
    slot?: DeliverySlot;
    routeId?: string;
    status?: string;
  }) {
    const where: Filter<Document> = {};
    if (filter.date) where.date = filter.date;
    if (filter.slot) where.slot = filter.slot;
    if (filter.routeId) where.routeId = filter.routeId;
    if (filter.status) where.status = filter.status;
    return many<DailyDispatch>("dailyDispatches", where, { date: -1, slot: 1, routeCode: 1 });
  },
  async saveDispatch(dispatch: DailyDispatch, session?: ClientSession) {
    await (await collection("dailyDispatches")).replaceOne(
      { id: dispatch.id },
      { ...dispatch },
      { upsert: true, session },
    );
    return dispatch;
  },

  /* ---------- Operational Alerts ---------- */
  getAlertById: (id: string) => one<OperationalAlert>("operationalAlerts", { id }),
  async listAlerts(filter: { status?: AlertStatus; severity?: AlertSeverity; limit?: number }) {
    const where: Filter<Document> = {};
    if (filter.status) where.status = filter.status;
    if (filter.severity) where.severity = filter.severity;
    const rows = await (await collection("operationalAlerts"))
      .find(where)
      .sort({ createdAt: -1, id: -1 })
      .limit(Math.max(1, Math.min(200, filter.limit ?? 100)))
      .toArray();
    return rows.map((r) => clean<OperationalAlert>(r)!);
  },
  async upsertAlert(alert: OperationalAlert): Promise<OperationalAlert> {
    if (alert.dedupeKey) {
      const existing = await one<OperationalAlert>("operationalAlerts", {
        dedupeKey: alert.dedupeKey,
        status: { $in: ["open", "acknowledged"] },
      });
      if (existing) {
        const updated = clean<OperationalAlert>(
          await (await collection("operationalAlerts")).findOneAndUpdate(
            { id: existing.id },
            { $set: { body: alert.body, severity: alert.severity, updatedAt: new Date().toISOString() } },
            { returnDocument: "after" },
          ),
        );
        return updated ?? existing;
      }
    }
    await (await collection("operationalAlerts")).insertOne({ ...alert });
    return alert;
  },
  async updateAlert(id: string, patch: Partial<OperationalAlert>) {
    const { id: _id, ...rest } = patch;
    return clean<OperationalAlert>(
      await (await collection("operationalAlerts")).findOneAndUpdate(
        { id },
        { $set: rest },
        { returnDocument: "after" },
      ),
    );
  },
  async countOpenAlerts(): Promise<{ total: number; critical: number }> {
    const col = await collection("operationalAlerts");
    const [total, critical] = await Promise.all([
      col.countDocuments({ status: { $in: ["open", "acknowledged"] } }),
      col.countDocuments({ status: { $in: ["open", "acknowledged"] }, severity: "critical" }),
    ]);
    return { total, critical };
  },
};

/** Resolve authoritative routeId for `(addressId, date, slot)` from assignment history. */
export function resolveAssignmentFromList(
  assignments: RouteAssignment[],
  date: string,
  slot: DeliverySlot,
): RouteAssignment | null {
  let exactBest: RouteAssignment | null = null;
  let bothBest: RouteAssignment | null = null;
  for (const a of assignments) {
    if (a.status === "cancelled") continue;
    if (a.effectiveFrom > date) continue;
    if (a.effectiveTo !== null && a.effectiveTo < date) continue;
    if (a.slotScope === slot) {
      if (
        !exactBest ||
        a.effectiveFrom > exactBest.effectiveFrom ||
        (a.effectiveFrom === exactBest.effectiveFrom && a.createdAt > exactBest.createdAt)
      ) {
        exactBest = a;
      }
    } else if (a.slotScope === "both") {
      if (
        !bothBest ||
        a.effectiveFrom > bothBest.effectiveFrom ||
        (a.effectiveFrom === bothBest.effectiveFrom && a.createdAt > bothBest.createdAt)
      ) {
        bothBest = a;
      }
    }
  }
  return exactBest ?? bothBest;
}
