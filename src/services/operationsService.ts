import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  AgentAvailabilityRecord,
  AgentAvailabilityStatus,
  DeliverySlot,
  InventoryReconciliation,
  PackagingDirection,
  PackagingItemType,
  PackagingTransaction,
  ReconciliationItem,
} from "../models/domain";
import { collection } from "../config/mongodb";
import { operationsRepository } from "../repositories/operationsRepository";
import { routeRepository } from "../repositories/routeRepository";
import { userRepository } from "../repositories/userRepository";
import { businessToday } from "../utils/schedule";
import { alertService } from "./alertService";
import { deliveryService } from "./deliveryService";
import { routeService } from "./routeService";

export const operationsService = {
  /* ---------- Centralized Dispatch Control Centre ---------- */
  async getControlCentre(params: {
    date?: string;
    slot?: DeliverySlot;
    routeId?: string;
    agentId?: string;
  }) {
    const date = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : businessToday();
    const slot: DeliverySlot = params.slot === "evening" ? "evening" : "morning";

    const [routeSummary, dispatches, deliveryStats, availability, agents, alerts, reconciliations] =
      await Promise.all([
        routeService.listRoutesSummary({ date }),
        routeRepository.listDispatches({ date, slot }),
        deliveryService.getDeliveryStats(date, slot),
        operationsRepository.listAvailability(date, slot),
        userRepository.listDeliveryAgents(),
        alertService.countOpen(),
        operationsRepository.listReconciliations({ date, slot }),
      ]);

    const dispatchByRoute = new Map(dispatches.map((d) => [d.routeId, d]));
    const availByAgent = new Map(availability.map((a) => [a.agentId, a]));
    const reconByRoute = new Map(reconciliations.map((r) => [r.routeId, r]));

    // Separate cow milk, buffalo milk, and other products strictly (never mix incompatible units!).
    let cowMilkMl = 0;
    let buffaloMilkMl = 0;
    let otherMilkMl = 0;
    let otherWeightG = 0;
    let otherUnits = 0;

    let routes = routeSummary.routes;
    if (params.routeId) routes = routes.filter((r) => r.id === params.routeId);
    if (params.agentId) routes = routes.filter((r) => r.assignedAgentId === params.agentId);

    for (const r of routes) {
      const items = slot === "evening" ? r.scheduledToday.packingEvening : r.scheduledToday.packingMorning;
      for (const item of items) {
        if (item.unit === "ml") {
          const lower = item.productName.toLowerCase();
          if (lower.includes("cow")) cowMilkMl += item.totalQuantity;
          else if (lower.includes("buffalo")) buffaloMilkMl += item.totalQuantity;
          else otherMilkMl += item.totalQuantity;
        } else if (item.unit === "g") {
          otherWeightG += item.totalQuantity;
        } else {
          otherUnits += item.totalQuantity;
        }
      }
    }

    const absentAgentIds = new Set(
      availability
        .filter((a) => a.status === "absent" || a.status === "on_leave" || a.status === "unavailable")
        .map((a) => a.agentId),
    );

    const routeCards = routes.map((r) => {
      const d = dispatchByRoute.get(r.id) ?? null;
      const effectiveAgentId = d?.assignedAgentId ?? r.assignedAgentId;
      const avail = effectiveAgentId ? availByAgent.get(effectiveAgentId) ?? null : null;
      return {
        routeId: r.id,
        code: r.code,
        name: r.name,
        color: r.color,
        addressCount: r.addressCount,
        physicalStopCount: r.physicalStopCount,
        targetCapacity: r.targetCapacity,
        loadStatus: r.workload.loadStatus,
        scorePct: r.workload.scorePct,
        scheduledCount: slot === "evening" ? r.scheduledToday.eveningCount : r.scheduledToday.morningCount,
        milkLitres: slot === "evening" ? r.scheduledToday.milkLitresEvening : r.scheduledToday.milkLitresMorning,
        plannedAgentId: r.assignedAgentId,
        plannedAgentName: r.assignedAgent?.name ?? null,
        effectiveAgentId,
        effectiveAgentName: d?.assignedAgentName ?? r.assignedAgent?.name ?? null,
        agentAbsent: Boolean(effectiveAgentId && absentAgentIds.has(effectiveAgentId)),
        agentStatus: avail?.status ?? (effectiveAgentId ? "available" : "unassigned"),
        dispatchId: d?.id ?? null,
        dispatchStatus: d?.status ?? "not_generated",
        reconciliationStatus: reconByRoute.get(r.id)?.status ?? null,
      };
    });

    const readyCount = routeCards.filter((r) => r.dispatchStatus === "ready").length;
    const dispatchedCount = routeCards.filter((r) =>
      ["dispatched", "in_progress"].includes(r.dispatchStatus),
    ).length;
    const completedCount = routeCards.filter((r) =>
      ["completed", "reconciled"].includes(r.dispatchStatus),
    ).length;

    return {
      date,
      slot,
      totals: {
        activeRoutes: routes.length,
        scheduledCustomers: routeCards.reduce((s, r) => s + r.scheduledCount, 0),
        physicalStops: routeCards.reduce((s, r) => s + r.physicalStopCount, 0),
        cowMilkLitres: Math.round((cowMilkMl / 1000) * 100) / 100,
        buffaloMilkLitres: Math.round((buffaloMilkMl / 1000) * 100) / 100,
        otherMilkLitres: Math.round((otherMilkMl / 1000) * 100) / 100,
        otherWeightKg: Math.round((otherWeightG / 1000) * 100) / 100,
        otherUnits,
        readyRoutes: readyCount,
        dispatchedRoutes: dispatchedCount,
        completedRoutes: completedCount,
        overloadedRoutes: routeCards.filter((r) => r.loadStatus === "over_capacity").length,
        unassignedAddresses: routeSummary.unassignedApprovedCount,
        invalidCoordinates: routeSummary.invalidCoordinatesCount,
        absentAgents: absentAgentIds.size,
        totalAgents: agents.length,
        openAlerts: alerts.total,
        criticalAlerts: alerts.critical,
      },
      deliveries: deliveryStats,
      routes: routeCards,
    };
  },

  /* ---------- Agent Attendance & Emergency Replacement ---------- */
  async listAttendance(date: string, slot: DeliverySlot) {
    const [agents, records, routeSummary] = await Promise.all([
      userRepository.listDeliveryAgents(),
      operationsRepository.listAvailability(date, slot),
      routeService.listRoutesSummary({ date }),
    ]);
    const recMap = new Map(records.map((r) => [r.agentId, r]));

    const agentRows = agents.map((agent) => {
      const assignedRoutes = routeSummary.routes.filter((r) => r.assignedAgentId === agent.uid);
      const rec = recMap.get(agent.uid);
      return {
        agentId: agent.uid,
        name: agent.fullName || agent.name || agent.email,
        phoneNumber: agent.phoneNumber,
        status: (rec?.status ?? (assignedRoutes.length > 0 ? "assigned" : "available")) as AgentAvailabilityStatus,
        note: rec?.note ?? null,
        routeCount: assignedRoutes.length,
        homesCount: assignedRoutes.reduce((s, r) => s + r.addressCount, 0),
        routes: assignedRoutes.map((r) => ({ id: r.id, code: r.code, name: r.name, homes: r.addressCount })),
      };
    });

    const absentIds = new Set(
      agentRows
        .filter((a) => a.status === "absent" || a.status === "on_leave" || a.status === "unavailable")
        .map((a) => a.agentId),
    );
    const affectedRoutes = routeSummary.routes
      .filter((r) => r.assignedAgentId && absentIds.has(r.assignedAgentId))
      .map((r) => ({
        routeId: r.id,
        code: r.code,
        name: r.name,
        plannedAgentId: r.assignedAgentId,
        plannedAgentName: r.assignedAgent?.name ?? "Agent",
        backupAgentId: r.backupAgentId ?? null,
        homes: r.addressCount,
        scheduledCount: slot === "evening" ? r.scheduledToday.eveningCount : r.scheduledToday.morningCount,
      }));

    const availableReplacements = agentRows
      .filter((a) => !absentIds.has(a.agentId))
      .sort((a, b) => a.homesCount - b.homesCount);

    return { date, slot, agents: agentRows, affectedRoutes, availableReplacements };
  },

  async setAttendance(params: {
    agentId: string;
    date: string;
    slot: DeliverySlot;
    status: AgentAvailabilityStatus;
    note?: string | null;
    actorUid: string;
  }) {
    const agent = await userRepository.getProfileById(params.agentId);
    if (!agent || agent.role !== "delivery-agent") {
      throw new AppError("Selected user is not a delivery agent.", 400, "INVALID_DELIVERY_AGENT");
    }
    const now = new Date().toISOString();
    const record: AgentAvailabilityRecord = {
      id: `${params.agentId}:${params.date}:${params.slot}`,
      agentId: params.agentId,
      date: params.date,
      slot: params.slot,
      status: params.status,
      note: params.note?.trim() || null,
      updatedBy: params.actorUid,
      updatedAt: now,
    };
    await operationsRepository.upsertAvailability(record);

    if (params.status === "absent" || params.status === "on_leave" || params.status === "unavailable") {
      void alertService.emit({
        type: "agent.absent",
        severity: "critical",
        title: `Agent ${agent.fullName || agent.name} marked ${params.status.replace("_", " ")}`,
        body: `Date ${params.date} (${params.slot}). Assign emergency replacement from Agent Attendance.`,
        dedupeKey: `agent.absent:${params.agentId}:${params.date}:${params.slot}`,
      });
    }
    return record;
  },

  /**
   * Temporary whole-route emergency swap OR split remaining deliveries across multiple agents.
   * NEVER modifies permanent Route.assignedAgentId!
   */
  async emergencyReassign(params: {
    date: string;
    slot: DeliverySlot;
    routeId: string;
    replacementAgentId?: string | null;
    splits?: { agentId: string; orderIds: string[] }[];
    note?: string;
    actorUid: string;
    actorName: string;
  }) {
    const route = await routeRepository.getRouteById(params.routeId);
    if (!route) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const now = new Date().toISOString();

    if (params.replacementAgentId) {
      const replacement = await userRepository.getProfileById(params.replacementAgentId);
      if (!replacement || replacement.role !== "delivery-agent") {
        throw new AppError("Invalid replacement delivery agent.", 400, "INVALID_DELIVERY_AGENT");
      }
      const dispatch = await routeService.generateDispatch({
        date: params.date,
        slot: params.slot,
        routeId: params.routeId,
      });
      const updated = await routeRepository.saveDispatch({
        ...dispatch,
        assignedAgentId: replacement.uid,
        assignedAgentName: replacement.fullName || replacement.name || replacement.email,
        amendments: [
          ...(dispatch.amendments ?? []),
          {
            id: randomUUID(),
            at: now,
            byUid: params.actorUid,
            byName: params.actorName,
            note: params.note?.trim() || `Emergency temp replacement (planned: ${dispatch.assignedAgentName ?? "unassigned"} → actual: ${replacement.fullName || replacement.name})`,
          },
        ],
        version: (dispatch.version ?? 1) + 1,
        updatedAt: now,
      });

      // Also apply 1-day override to pending orders in that dispatch.
      if (dispatch.orderIds.length > 0) {
        for (let i = 0; i < dispatch.orderIds.length; i += 30) {
          await deliveryService.assignAgentBatch({
            orderIds: dispatch.orderIds.slice(i, i + 30),
            date: params.date,
            slot: params.slot,
            agentId: replacement.uid,
          });
        }
      }
      return { mode: "whole_route", dispatch: updated, assignedCount: dispatch.orderIds.length };
    }

    if (params.splits && params.splits.length > 0) {
      let totalAssigned = 0;
      for (const s of params.splits) {
        if (!s.orderIds.length) continue;
        const res = await deliveryService.assignAgentBatch({
          orderIds: s.orderIds.slice(0, 30),
          date: params.date,
          slot: params.slot,
          agentId: s.agentId,
        });
        totalAssigned += res.updatedIds.length;
      }
      return { mode: "split", assignedCount: totalAssigned };
    }

    throw new AppError("Provide replacementAgentId or splits.", 400, "INVALID_REASSIGNMENT");
  },

  /* ---------- Milk Inventory & Crate Reconciliation ---------- */
  async listReconciliations(params: { date: string; slot: DeliverySlot; routeId?: string }) {
    const [existing, routeSummary] = await Promise.all([
      operationsRepository.listReconciliations(params),
      routeService.listRoutesSummary({ date: params.date }),
    ]);
    const existingByRoute = new Map(existing.map((r) => [r.routeId, r]));
    const rows = routeSummary.routes
      .filter((r) => !params.routeId || r.id === params.routeId)
      .map((r) => {
        const saved = existingByRoute.get(r.id);
        if (saved) return saved;
        const packing =
          params.slot === "evening" ? r.scheduledToday.packingEvening : r.scheduledToday.packingMorning;
        const prefilledItems: ReconciliationItem[] = packing.map((p) => ({
          productId: p.productId,
          productName: p.productName,
          unit: p.unit,
          scheduledQty: p.totalQuantity,
          loadedQty: p.totalQuantity,
          bufferQty: 0,
          deliveredQty: 0,
          returnedQty: 0,
          damagedQty: 0,
          spillageQty: 0,
          adjustmentQty: 0,
          adjustmentReason: null,
          variance: 0,
        }));
        return {
          id: `${params.date}:${params.slot}:${r.id}`,
          date: params.date,
          slot: params.slot,
          routeId: r.id,
          routeCode: r.code,
          routeName: r.name,
          agentId: r.assignedAgentId,
          items: prefilledItems,
          status: "draft" as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      });
    return rows;
  },

  async saveReconciliation(params: {
    date: string;
    slot: DeliverySlot;
    routeId: string;
    items: Omit<ReconciliationItem, "variance">[];
    status?: "draft" | "submitted";
    actorUid: string;
  }) {
    const route = await routeRepository.getRouteById(params.routeId);
    if (!route) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const existing = await operationsRepository.getReconciliationByKey(params.date, params.slot, params.routeId);
    if (existing?.status === "approved") {
      throw new AppError("Approved reconciliations are locked.", 409, "RECONCILIATION_LOCKED");
    }

    const items: ReconciliationItem[] = params.items.map((item) => {
      const expected = item.loadedQty + item.bufferQty;
      const accounted =
        item.deliveredQty + item.returnedQty + item.damagedQty + item.spillageQty + item.adjustmentQty;
      return {
        ...item,
        variance: Math.round((expected - accounted) * 100) / 100,
      };
    });

    const now = new Date().toISOString();
    const doc: InventoryReconciliation = {
      id: existing?.id ?? randomUUID(),
      date: params.date,
      slot: params.slot,
      routeId: route.id,
      routeCode: route.code,
      routeName: route.name,
      agentId: route.assignedAgentId,
      items,
      status: params.status ?? "submitted",
      submittedBy: params.actorUid,
      approvedBy: null,
      approvedAt: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await operationsRepository.saveReconciliation(doc);

    const hasVariance = items.some((i) => Math.abs(i.variance) > 0.01);
    if (hasVariance) {
      void alertService.emit({
        type: "inventory.variance",
        severity: "warning",
        title: `Stock variance on ${route.code} (${params.slot})`,
        body: items
          .filter((i) => Math.abs(i.variance) > 0.01)
          .map((i) => `${i.productName}: ${i.variance} ${i.unit}`)
          .join(" · "),
        dedupeKey: `inventory.variance:${params.date}:${params.slot}:${route.id}`,
        routeId: route.id,
      });
    }
    return doc;
  },

  async approveReconciliation(id: string, actorUid: string) {
    const existing = await operationsRepository.getReconciliationById(id);
    if (!existing) throw new AppError("Reconciliation not found", 404, "RECONCILIATION_NOT_FOUND");
    const now = new Date().toISOString();
    return operationsRepository.saveReconciliation({
      ...existing,
      status: "approved",
      approvedBy: actorUid,
      approvedAt: now,
      updatedAt: now,
    });
  },

  /* ---------- Reusable Glass Bottle & Crate Tracking (zero auto charges) ---------- */
  async getPackagingSummary(filter: { routeId?: string; userId?: string }) {
    const tx = await operationsRepository.listPackagingTx({ ...filter, limit: 200 });
    const summary: Record<PackagingItemType, { issued: number; collected: number; damaged: number; lost: number; adjustment: number; pendingBalance: number }> = {
      glass_bottle: { issued: 0, collected: 0, damaged: 0, lost: 0, adjustment: 0, pendingBalance: 0 },
      crate: { issued: 0, collected: 0, damaged: 0, lost: 0, adjustment: 0, pendingBalance: 0 },
    };
    for (const row of tx) {
      summary[row.itemType][row.direction] += row.quantity;
    }
    for (const type of ["glass_bottle", "crate"] as PackagingItemType[]) {
      const s = summary[type];
      s.pendingBalance = s.issued - s.collected - s.damaged - s.lost + s.adjustment;
    }
    return { summary, recentTransactions: tx };
  },

  async recordPackagingTx(params: {
    date?: string;
    routeId?: string | null;
    userId?: string | null;
    addressId?: string | null;
    agentId?: string | null;
    itemType: PackagingItemType;
    direction: PackagingDirection;
    quantity: number;
    reason?: string | null;
    actorUid: string;
    actorName: string;
  }) {
    if (
      ["damaged", "lost", "adjustment"].includes(params.direction) &&
      !params.reason?.trim()
    ) {
      throw new AppError(
        `A reason is required when recording "${params.direction}".`,
        400,
        "REASON_REQUIRED",
      );
    }
    const tx: PackagingTransaction = {
      id: randomUUID(),
      date: params.date ?? businessToday(),
      routeId: params.routeId ?? null,
      userId: params.userId ?? null,
      addressId: params.addressId ?? null,
      agentId: params.agentId ?? null,
      itemType: params.itemType,
      direction: params.direction,
      quantity: params.quantity,
      reason: params.reason?.trim() || null,
      actorUid: params.actorUid,
      actorName: params.actorName,
      createdAt: new Date().toISOString(),
    };
    return operationsRepository.insertPackagingTx(tx);
  },

  /* ---------- Historical Route & Agent Analytics (from snapshots, not live routes!) ---------- */
  async getRouteAnalytics(params: { from?: string; to?: string }) {
    const to = params.to && /^\d{4}-\d{2}-\d{2}$/.test(params.to) ? params.to : businessToday();
    const from =
      params.from && /^\d{4}-\d{2}-\d{2}$/.test(params.from)
        ? params.from
        : dayjs(to).subtract(29, "day").format("YYYY-MM-DD");

    const [dispatches, reconciliations, attendance, packaging] = await Promise.all([
      (await collection<any>("dailyDispatches"))
        .find({ date: { $gte: from, $lte: to } })
        .sort({ date: -1 })
        .toArray(),
      operationsRepository.listReconciliationsRange(from, to),
      operationsRepository.listAvailabilityRange(from, to),
      operationsRepository.listPackagingTxRange(from, to),
    ]);

    const byRoute = new Map<string, {
      routeId: string;
      routeCode: string;
      routeName: string;
      dispatches: number;
      completedDispatches: number;
      totalStops: number;
      totalCustomers: number;
      scheduledMilkLitres: number;
      wastageLitres: number;
      varianceLitres: number;
    }>();

    for (const d of dispatches) {
      const key = d.routeId;
      const entry = byRoute.get(key) ?? {
        routeId: d.routeId,
        routeCode: d.routeCode,
        routeName: d.routeName,
        dispatches: 0,
        completedDispatches: 0,
        totalStops: 0,
        totalCustomers: 0,
        scheduledMilkLitres: 0,
        wastageLitres: 0,
        varianceLitres: 0,
      };
      entry.dispatches += 1;
      if (d.status === "completed" || d.status === "reconciled") entry.completedDispatches += 1;
      entry.totalStops += d.scheduledStops ?? 0;
      entry.totalCustomers += d.scheduledCustomerCount ?? 0;
      for (const p of d.packingSummary ?? []) {
        if (p.unit === "ml") entry.scheduledMilkLitres += p.totalQuantity / 1000;
      }
      byRoute.set(key, entry);
    }

    for (const r of reconciliations) {
      const entry = byRoute.get(r.routeId);
      if (!entry) continue;
      for (const item of r.items) {
        if (item.unit === "ml") {
          entry.wastageLitres += (item.damagedQty + item.spillageQty) / 1000;
          entry.varianceLitres += item.variance / 1000;
        }
      }
    }

    const byAgent = new Map<string, { agentId: string; dispatches: number; absentDays: number; leaveDays: number }>();
    for (const d of dispatches) {
      if (!d.assignedAgentId) continue;
      const e = byAgent.get(d.assignedAgentId) ?? { agentId: d.assignedAgentId, dispatches: 0, absentDays: 0, leaveDays: 0 };
      e.dispatches += 1;
      byAgent.set(d.assignedAgentId, e);
    }
    for (const a of attendance) {
      const e = byAgent.get(a.agentId) ?? { agentId: a.agentId, dispatches: 0, absentDays: 0, leaveDays: 0 };
      if (a.status === "absent") e.absentDays += 1;
      if (a.status === "on_leave") e.leaveDays += 1;
      byAgent.set(a.agentId, e);
    }

    const bottleIssued = packaging.filter((p) => p.itemType === "glass_bottle" && p.direction === "issued").reduce((s, p) => s + p.quantity, 0);
    const bottleCollected = packaging.filter((p) => p.itemType === "glass_bottle" && p.direction === "collected").reduce((s, p) => s + p.quantity, 0);

    return {
      from,
      to,
      dataSourceNote: "Historical metrics computed from frozen dailyDispatches & inventoryReconciliations snapshots.",
      routes: [...byRoute.values()].map((r) => ({
        ...r,
        completionPct: r.dispatches > 0 ? Math.round((r.completedDispatches / r.dispatches) * 100) : 0,
        scheduledMilkLitres: Math.round(r.scheduledMilkLitres * 100) / 100,
        wastageLitres: Math.round(r.wastageLitres * 100) / 100,
        varianceLitres: Math.round(r.varianceLitres * 100) / 100,
      })),
      agents: [...byAgent.values()],
      packaging: {
        bottleIssued,
        bottleCollected,
        bottleReturnPct: bottleIssued > 0 ? Math.round((bottleCollected / bottleIssued) * 100) : 0,
      },
    };
  },
};
