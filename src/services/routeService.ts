import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { withTransaction } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import {
  DailyDispatch,
  DeliverySlot,
  Order,
  Route,
  RouteAssignment,
  RouteBoundary,
  RouteSlotScope,
  RouteWorkloadWeights,
} from "../models/domain";
import { configService } from "./configService";
import { deliveryRepository } from "../repositories/deliveryRepository";
import { orderRepository } from "../repositories/orderRepository";
import {
  resolveAssignmentFromList,
  routeRepository,
  StoredAddress,
} from "../repositories/routeRepository";
import { userRepository } from "../repositories/userRepository";
import { oneTimeSlotOf, parseQuantityToMl, pieceCount } from "../utils/pricing";
import {
  aggregatePackingItems,
  ClusterAddressPoint,
  clusterAddressesBalanced,
  computePathDistanceKm,
  computeRouteWorkload,
  defaultRoutingProvider,
  detectProductUnit,
  haversineKm,
  OptimizableStop,
  OptimizedRouteOutput,
  parseValidLatLng,
  pointInRouteBoundary,
  ROUTE_PALETTE,
  suggestBorderStops,
  toValidGeoPoint,
} from "../utils/routeLogistics";
import { resolveRoutingProvider } from "../utils/routingProviders";
import { businessToday } from "../utils/schedule";
import { addressForSlot } from "../utils/subscriptionChange";
import { alertService } from "./alertService";
import { getDeliveryOutcome, getScheduledQuantity } from "./deliveryService";

const MAX_TX_CHUNK = 100;

function oneTimeOrderDateIst(order: Order): string | null {
  const ts = order.activationDate ?? order.requestedStartDate;
  if (ts !== null && ts !== undefined && Number.isFinite(ts)) {
    return businessToday(new Date(ts));
  }
  return null;
}

function estimateMilkLitresFromOrders(orders: Order[]): number {
  let ml = 0;
  for (const o of orders) {
    if (o.status === "cancelled" || o.status === "pending") continue;
    const item = o.orderItems?.[0];
    if (!item) continue;
    if (detectProductUnit(item.quantity) === "ml") {
      ml += parseQuantityToMl(item.quantity);
    }
  }
  return Math.round((ml / 1000) * 100) / 100;
}

function computeCentroid(addrs: StoredAddress[]): { lat: number; lng: number } | null {
  const valid = addrs
    .map((a) => parseValidLatLng(a.latitude, a.longitude))
    .filter((x): x is { lat: number; lng: number } => Boolean(x));
  if (!valid.length) return null;
  return {
    lat: valid.reduce((s, c) => s + c.lat, 0) / valid.length,
    lng: valid.reduce((s, c) => s + c.lng, 0) / valid.length,
  };
}

function countPhysicalStops(addrs: StoredAddress[]): number {
  const keys = new Set<string>();
  for (const a of addrs) {
    keys.add(a.deliveryGroupId ? `grp:${a.deliveryGroupId}` : `addr:${a.userId}:${a.id}`);
  }
  return keys.size;
}

async function assertValidAgent(agentId: string | null | undefined) {
  if (!agentId) return null;
  const user = await userRepository.getProfileById(agentId);
  if (!user || user.role !== "delivery-agent") {
    throw new AppError("Selected user is not a valid delivery agent.", 400, "INVALID_DELIVERY_AGENT");
  }
  return user;
}

export async function getScheduledOrdersForDateSlot(date: string, slot: DeliverySlot): Promise<Order[]> {
  const [slotEntries, allOrders] = await Promise.all([
    deliveryRepository.listByDateAndSlot(date, slot),
    orderRepository.listAll(),
  ]);
  const slotIds = new Set(slotEntries.map((e) => e.orderId));
  const scheduled = allOrders.filter((o) => {
    if (!(o.isRecurring || oneTimeSlotOf(o)) || !slotIds.has(o.id)) return false;
    const outcome = getDeliveryOutcome(o, date, slot);
    return outcome !== null && outcome !== "not_activated";
  });
  // Older one-time orders have no time of day: they go with the morning.
  const oneTime =
    slot === "morning"
      ? allOrders.filter(
          (o) =>
            !o.isRecurring &&
            !oneTimeSlotOf(o) &&
            o.status !== "cancelled" &&
            (o.address?.isApproved ?? "pending") === "approved" &&
            oneTimeOrderDateIst(o) === date,
        )
      : [];
  return [...scheduled, ...oneTime];
}

function packingEntriesForOrders(orders: Order[], date: string, slot: DeliverySlot) {
  const entries: {
    productId: string;
    productName: string;
    unit: "ml" | "g" | "unit";
    quantity: number;
    quantityKey: string;
    packetCount: number;
  }[] = [];
  for (const order of orders) {
    if (order.isRecurring) {
      const outcome = getDeliveryOutcome(order, date, slot);
      if (outcome === "skipped") continue;
      const item = order.orderItems?.[0];
      if (!item) continue;
      const qty =
        getScheduledQuantity(order, date, slot) ||
        Number(order.deliveryStatus?.[date]?.[slot]?.quantity ?? 0) ||
        parseQuantityToMl(item.quantity);
      entries.push({
        productId: item.productId,
        productName: item.productName ?? "Product",
        unit: detectProductUnit(item.quantity),
        quantity: qty,
        quantityKey:
          order.deliveryStatus?.[date]?.[slot]?.quantityKey ??
          String(item.quantityKey ?? item.quantity ?? "default"),
        packetCount: 1,
      });
    } else {
      if (oneTimeSlotOf(order) && getDeliveryOutcome(order, date, slot) === "skipped") continue;
      for (const item of order.orderItems ?? []) {
        const unit = detectProductUnit(item.quantity);
        const qty = unit === "unit" ? Number(item.quantity) || 1 : parseQuantityToMl(item.quantity);
        entries.push({
          productId: item.productId,
          productName: item.productName ?? "Product",
          unit,
          quantity: qty,
          quantityKey: String(item.quantityKey ?? item.quantity ?? "unit"),
          packetCount: pieceCount(item.quantity),
        });
      }
    }
  }
  return entries;
}

export function resolveEffectiveRouteId(
  addr: StoredAddress,
  assignmentsByAddr: Map<string, RouteAssignment[]>,
  date: string,
  slot: DeliverySlot,
): string | null {
  const list = assignmentsByAddr.get(addr.id) ?? [];
  const active = resolveAssignmentFromList(list, date, slot);
  if (active) return active.routeId;
  return slot === "evening" ? (addr.eveningRouteId ?? addr.routeId ?? null) : (addr.routeId ?? null);
}

export const routeService = {
  async getWorkloadWeights() {
    return routeRepository.getWorkloadWeights();
  },
  async updateWorkloadWeights(patch: Partial<RouteWorkloadWeights>) {
    return routeRepository.setWorkloadWeights(patch);
  },

  async createRoute(input: {
    code: string;
    name: string;
    color?: string;
    slotScope?: RouteSlotScope;
    targetCapacity?: number;
    maxPhysicalStops?: number;
    maxMilkLitres?: number;
    maxWeightKg?: number;
    maxDurationMin?: number;
    maxDistanceKm?: number;
    assignedAgentId?: string | null;
    backupAgentId?: string | null;
    areaLabels?: string[];
    boundary?: RouteBoundary | null;
    vehicleLabel?: string | null;
    returnToHub?: boolean;
    sortOrder?: number;
  }): Promise<Route> {
    const code = input.code.trim().toUpperCase();
    const existing = await routeRepository.getRouteByCode(code);
    if (existing) {
      throw new AppError(`Route code "${code}" already exists.`, 409, "DUPLICATE_ROUTE_CODE");
    }
    await assertValidAgent(input.assignedAgentId);
    await assertValidAgent(input.backupAgentId);
    const all = await routeRepository.listRoutes(true);
    const now = new Date().toISOString();
    const route: Route = {
      id: randomUUID(),
      code,
      name: input.name.trim(),
      color: input.color?.trim() || ROUTE_PALETTE[all.length % ROUTE_PALETTE.length],
      slotScope: input.slotScope ?? "both",
      targetCapacity: Math.max(1, Math.floor(input.targetCapacity ?? 100)),
      ...(input.maxPhysicalStops ? { maxPhysicalStops: input.maxPhysicalStops } : {}),
      ...(input.maxMilkLitres ? { maxMilkLitres: input.maxMilkLitres } : {}),
      ...(input.maxWeightKg ? { maxWeightKg: input.maxWeightKg } : {}),
      ...(input.maxDurationMin ? { maxDurationMin: input.maxDurationMin } : {}),
      ...(input.maxDistanceKm ? { maxDistanceKm: input.maxDistanceKm } : {}),
      assignedAgentId: input.assignedAgentId ?? null,
      backupAgentId: input.backupAgentId ?? null,
      areaLabels: [...new Set((input.areaLabels ?? []).map((a) => a.trim()).filter(Boolean))],
      boundary: input.boundary ?? null,
      vehicleLabel: input.vehicleLabel?.trim() || null,
      returnToHub: input.returnToHub ?? false,
      sortOrder: input.sortOrder ?? all.length + 1,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    return routeRepository.createRoute(route);
  },

  async updateRoute(routeId: string, patch: Partial<Route>): Promise<Route> {
    const existing = await routeRepository.getRouteById(routeId);
    if (!existing) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    if (patch.code && patch.code.trim().toUpperCase() !== existing.code) {
      const clash = await routeRepository.getRouteByCode(patch.code.trim().toUpperCase());
      if (clash && clash.id !== routeId) {
        throw new AppError(`Route code "${patch.code}" already exists.`, 409, "DUPLICATE_ROUTE_CODE");
      }
    }
    if (patch.assignedAgentId !== undefined) await assertValidAgent(patch.assignedAgentId);
    if (patch.backupAgentId !== undefined) await assertValidAgent(patch.backupAgentId);
    const updated = await routeRepository.updateRoute(routeId, {
      ...patch,
      ...(patch.code ? { code: patch.code.trim().toUpperCase() } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    return updated;
  },

  async archiveRoute(routeId: string) {
    const existing = await routeRepository.getRouteById(routeId);
    if (!existing) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const count = await routeRepository.countApprovedByRoute(routeId);
    if (count > 0) {
      throw new AppError(
        `Cannot archive "${existing.name}": ${count} approved address(es) are still assigned. Transfer them first.`,
        409,
        "ROUTE_NOT_EMPTY",
        { addressCount: count },
      );
    }
    const updated = await routeRepository.updateRoute(routeId, {
      isActive: false,
      updatedAt: new Date().toISOString(),
    });
    return updated!;
  },

  async listRoutesSummary(params: { date?: string; includeArchived?: boolean }) {
    const date = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : businessToday();
    const [routes, approvedAddresses, assignments, morningOrders, eveningOrders, agents, weights, hub, groups] =
      await Promise.all([
        routeRepository.listRoutes(Boolean(params.includeArchived)),
        routeRepository.listApprovedAddresses(),
        routeRepository.listActiveAssignmentsForDate(date),
        getScheduledOrdersForDateSlot(date, "morning"),
        getScheduledOrdersForDateSlot(date, "evening"),
        userRepository.listDeliveryAgents(),
        routeRepository.getWorkloadWeights(),
        configService.getHubLocation(),
        routeRepository.listGroups(false),
      ]);

    const agentMap = new Map(agents.map((a) => [a.uid, a]));
    const groupMap = new Map(groups.map((g) => [g.id, g]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const addrsByRoute = new Map<string, StoredAddress[]>();
    const addrByKey = new Map<string, StoredAddress>();
    let unassignedApprovedCount = 0;
    let invalidCoordinatesCount = 0;

    for (const addr of approvedAddresses) {
      addrByKey.set(`${addr.userId}:${addr.id}`, addr);
      if (!parseValidLatLng(addr.latitude, addr.longitude)) {
        invalidCoordinatesCount += 1;
      }
      const rId =
        resolveEffectiveRouteId(addr, assignmentsByAddr, date, "morning") ??
        resolveEffectiveRouteId(addr, assignmentsByAddr, date, "evening");
      if (!rId) {
        unassignedApprovedCount += 1;
        continue;
      }
      const list = addrsByRoute.get(rId) ?? [];
      list.push(addr);
      addrsByRoute.set(rId, list);
    }

    const bucketOrders = (orders: Order[], slot: DeliverySlot) => {
      const map = new Map<string, Order[]>();
      for (const o of orders) {
        const slotAddr = addressForSlot(o, date, slot);
        const live = addrByKey.get(`${o.userId}:${slotAddr.id}`) ?? (slotAddr as StoredAddress);
        const rId = resolveEffectiveRouteId(live, assignmentsByAddr, date, slot);
        if (!rId) continue;
        const list = map.get(rId) ?? [];
        list.push(o);
        map.set(rId, list);
      }
      return map;
    };
    const morningByRoute = bucketOrders(morningOrders, "morning");
    const eveningByRoute = bucketOrders(eveningOrders, "evening");

    const items = routes.map((route) => {
      const routeAddrs = addrsByRoute.get(route.id) ?? [];
      const customerIds = new Set(routeAddrs.map((a) => a.userId));
      const physicalStopCount = countPhysicalStops(routeAddrs);
      const amOrders = morningByRoute.get(route.id) ?? [];
      const pmOrders = eveningByRoute.get(route.id) ?? [];
      const amPacking = aggregatePackingItems(packingEntriesForOrders(amOrders, date, "morning"));
      const pmPacking = aggregatePackingItems(packingEntriesForOrders(pmOrders, date, "evening"));
      const milkMl =
        amPacking.filter((p) => p.unit === "ml").reduce((s, p) => s + p.totalQuantity, 0) +
        pmPacking.filter((p) => p.unit === "ml").reduce((s, p) => s + p.totalQuantity, 0);
      const weightG =
        amPacking.filter((p) => p.unit === "g").reduce((s, p) => s + p.totalQuantity, 0) +
        pmPacking.filter((p) => p.unit === "g").reduce((s, p) => s + p.totalQuantity, 0);

      // Estimate straight-line stop tour distance & duration.
      const stopCoords = routeAddrs
        .map((a) => parseValidLatLng(a.latitude, a.longitude))
        .filter((x): x is { lat: number; lng: number } => Boolean(x));
      const estimatedDistanceKm = hub && stopCoords.length
        ? computePathDistanceKm(hub, stopCoords, route.returnToHub)
        : null;
      const serviceMin = routeAddrs.reduce((sum, a) => {
        if (a.deliveryGroupId && groupMap.has(a.deliveryGroupId)) return sum;
        return sum + weights.defaultStopServiceMin;
      }, 0);
      const uniqueGroups = new Set(routeAddrs.map((a) => a.deliveryGroupId).filter(Boolean) as string[]);
      const groupServiceMin = [...uniqueGroups].reduce(
        (sum, gid) => sum + (groupMap.get(gid)?.estimatedServiceTimeMin ?? 4),
        0,
      );
      const estimatedDurationMin =
        estimatedDistanceKm !== null
          ? Math.round((estimatedDistanceKm / Math.max(5, weights.defaultAvgSpeedKmh)) * 60 + serviceMin + groupServiceMin)
          : Math.round(serviceMin + groupServiceMin);

      const workload = computeRouteWorkload(
        {
          route,
          customerCount: customerIds.size,
          addressCount: routeAddrs.length,
          physicalStopCount,
          milkLitres: milkMl / 1000,
          weightKg: weightG / 1000,
          estimatedDistanceKm,
          estimatedDurationMin,
        },
        weights,
      );

      if (workload.loadStatus === "over_capacity") {
        void alertService.emit({
          type: "route.overloaded",
          severity: "warning",
          title: `${route.code} is over capacity`,
          body: workload.hardViolations.map((v) => v.message).join(" · ") || `Workload score ${workload.scorePct}%`,
          dedupeKey: `route.overloaded:${route.id}:${date}`,
          routeId: route.id,
        });
      }
      if (!route.assignedAgentId && routeAddrs.length > 0) {
        void alertService.emit({
          type: "route.missing_agent",
          severity: "critical",
          title: `${route.code} has no delivery agent`,
          body: `${routeAddrs.length} approved homes are assigned to ${route.name} without a primary agent.`,
          dedupeKey: `route.missing_agent:${route.id}`,
          routeId: route.id,
        });
      }

      const assignedAgent = route.assignedAgentId ? agentMap.get(route.assignedAgentId) ?? null : null;
      const backupAgent = route.backupAgentId ? agentMap.get(route.backupAgentId) ?? null : null;

      return {
        ...route,
        assignedAgent: assignedAgent
          ? { uid: assignedAgent.uid, name: assignedAgent.fullName || assignedAgent.name || assignedAgent.email, phoneNumber: assignedAgent.phoneNumber }
          : null,
        backupAgent: backupAgent
          ? { uid: backupAgent.uid, name: backupAgent.fullName || backupAgent.name || backupAgent.email, phoneNumber: backupAgent.phoneNumber }
          : null,
        addressCount: routeAddrs.length,
        customerCount: customerIds.size,
        physicalStopCount,
        centroid: computeCentroid(routeAddrs),
        workload,
        scheduledToday: {
          morningCount: amOrders.length,
          eveningCount: pmOrders.length,
          milkLitresMorning: Math.round((amPacking.filter((p) => p.unit === "ml").reduce((s, p) => s + p.totalQuantity, 0) / 1000) * 100) / 100,
          milkLitresEvening: Math.round((pmPacking.filter((p) => p.unit === "ml").reduce((s, p) => s + p.totalQuantity, 0) / 1000) * 100) / 100,
          packingMorning: amPacking,
          packingEvening: pmPacking,
        },
      };
    });

    if (unassignedApprovedCount > 0) {
      void alertService.emit({
        type: "route.unassigned_addresses",
        severity: "warning",
        title: `${unassignedApprovedCount} approved address(es) unassigned`,
        body: "Use Auto-Cluster Wizard or bulk assignment in Routes to assign them.",
        dedupeKey: "route.unassigned_addresses",
      });
    }

    return {
      date,
      routes: items,
      unassignedApprovedCount,
      invalidCoordinatesCount,
      workloadWeights: weights,
    };
  },

  async listUnassigned(params: {
    search?: string;
    locality?: string;
    invalidOnly?: boolean;
    page?: number;
    limit?: number;
  }) {
    const today = businessToday();
    const [approved, assignments, users] = await Promise.all([
      routeRepository.listApprovedAddresses(),
      routeRepository.listActiveAssignmentsForDate(today),
      userRepository.listAllUsers(),
    ]);
    const userMap = new Map(users.map((u) => [u.uid, u]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const q = params.search?.trim().toLowerCase() ?? "";
    const loc = params.locality?.trim().toLowerCase() ?? "";
    const filtered = approved.filter((addr) => {
      const assigned =
        resolveEffectiveRouteId(addr, assignmentsByAddr, today, "morning") ??
        resolveEffectiveRouteId(addr, assignmentsByAddr, today, "evening");
      const validPin = Boolean(parseValidLatLng(addr.latitude, addr.longitude));
      if (params.invalidOnly) return !validPin;
      if (assigned) return false;
      if (loc && (addr.locality || "").toLowerCase() !== loc) return false;
      if (!q) return true;
      const u = userMap.get(addr.userId);
      return (
        (u?.fullName || u?.name || addr.contactName || "").toLowerCase().includes(q) ||
        (addr.locality || "").toLowerCase().includes(q) ||
        (addr.postalCode || "").includes(q) ||
        (addr.phoneNumber || "").includes(q)
      );
    });

    const limit = Math.max(1, Math.min(100, params.limit ?? 50));
    const page = Math.max(1, params.page ?? 1);
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const slice = filtered.slice((page - 1) * limit, page * limit).map((a) => {
      const u = userMap.get(a.userId);
      return {
        addressId: a.id,
        userId: a.userId,
        customerName: u?.fullName || u?.name || a.contactName,
        phoneNumber: a.phoneNumber,
        customName: a.customName,
        locality: a.locality,
        postalCode: a.postalCode,
        latitude: a.latitude,
        longitude: a.longitude,
        hasValidCoords: Boolean(parseValidLatLng(a.latitude, a.longitude)),
        deliveryGroupId: a.deliveryGroupId ?? null,
      };
    });

    return { items: slice, total, page, limit, totalPages, hasMore: page < totalPages };
  },

  async suggestRoutes(params: {
    userId?: string;
    addressId?: string;
    lat?: number;
    lng?: number;
    locality?: string;
    postalCode?: string;
  }) {
    let lat = params.lat ?? null;
    let lng = params.lng ?? null;
    let locality = params.locality ?? "";
    let postalCode = params.postalCode ?? "";

    if (params.userId && params.addressId) {
      const addr = await userRepository.getAddressById(params.userId, params.addressId);
      if (addr) {
        const parsed = parseValidLatLng(addr.latitude, addr.longitude);
        lat = parsed?.lat ?? null;
        lng = parsed?.lng ?? null;
        locality = addr.locality || locality;
        postalCode = addr.postalCode || postalCode;
      }
    }

    const summary = await this.listRoutesSummary({});
    const scored = summary.routes.map((route) => {
      let score = 0;
      const reasons: string[] = [];
      let distanceKm: number | null = null;

      if (lat !== null && lng !== null && pointInRouteBoundary(route.boundary, lat, lng)) {
        score += 100;
        reasons.push("Inside route boundary");
      }
      const normLoc = locality.trim().toLowerCase();
      const normPin = postalCode.trim();
      const labels = route.areaLabels.map((l) => l.toLowerCase());
      if (normPin && labels.includes(normPin.toLowerCase())) {
        score += 55;
        reasons.push(`PIN ${normPin} match`);
      } else if (normLoc && labels.some((l) => l === normLoc || l.includes(normLoc) || normLoc.includes(l))) {
        score += 45;
        reasons.push(`Locality "${locality}" match`);
      }
      if (lat !== null && lng !== null && route.centroid) {
        distanceKm = Math.round(haversineKm(lat, lng, route.centroid.lat, route.centroid.lng) * 100) / 100;
        score += Math.max(0, 35 - distanceKm * 3);
        reasons.push(`${distanceKm.toFixed(1)} km from route center`);
      }
      if (route.workload.loadStatus === "over_capacity") {
        score -= 25;
        reasons.push("Over capacity");
      } else if (route.workload.loadStatus === "near_full") {
        score -= 8;
      }

      return {
        routeId: route.id,
        code: route.code,
        name: route.name,
        color: route.color,
        addressCount: route.addressCount,
        targetCapacity: route.targetCapacity,
        loadStatus: route.workload.loadStatus,
        scorePct: route.workload.scorePct,
        distanceKm,
        score: Math.round(score * 10) / 10,
        reason: reasons[0] ?? "Available route",
        reasons,
      };
    });

    scored.sort((a, b) => b.score - a.score || (a.distanceKm ?? 999) - (b.distanceKm ?? 999));
    return {
      recommended: scored.slice(0, 3),
      all: scored,
    };
  },

  async getManifest(params: {
    routeId: string;
    date?: string;
    slot?: "morning" | "evening" | "both";
    search?: string;
    locality?: string;
    onlyScheduled?: boolean;
    page?: number;
    limit?: number;
  }) {
    const route = await routeRepository.getRouteById(params.routeId);
    if (!route) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const date = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : businessToday();
    const slotMode = params.slot ?? "both";
    const slots: DeliverySlot[] = slotMode === "both" ? ["morning", "evening"] : [slotMode];

    const [approvedAddresses, assignments, users, groups, agents, dispatchAm, dispatchPm, ordersBySlot] =
      await Promise.all([
        routeRepository.listApprovedAddresses(),
        routeRepository.listActiveAssignmentsForDate(date),
        userRepository.listAllUsers(),
        routeRepository.listGroups(true),
        userRepository.listDeliveryAgents(),
        routeRepository.getDispatchByKey(date, "morning", route.id),
        routeRepository.getDispatchByKey(date, "evening", route.id),
        Promise.all(slots.map((s) => getScheduledOrdersForDateSlot(date, s).then((o) => ({ slot: s, orders: o })))),
      ]);

    const userMap = new Map(users.map((u) => [u.uid, u]));
    const groupMap = new Map(groups.map((g) => [g.id, g]));
    const agentMap = new Map(agents.map((a) => [a.uid, a]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const routeAddrs = approvedAddresses.filter((addr) =>
      slots.some((s) => resolveEffectiveRouteId(addr, assignmentsByAddr, date, s) === route.id),
    );
    const routeAddrKeys = new Set(routeAddrs.map((a) => `${a.userId}:${a.id}`));

    const ordersForAddress = new Map<string, {
      orderId: string;
      slot: DeliverySlot;
      isRecurring: boolean;
      productName: string;
      quantityKey: string;
      scheduledQuantity: number;
      unit: "ml" | "g" | "unit";
      status: string;
      isSplitSlot: boolean;
      assignedAgentName: string | null;
      isAgentOverride: boolean;
    }[]>();

    const allPackingEntries: ReturnType<typeof packingEntriesForOrders> = [];

    for (const { slot, orders } of ordersBySlot) {
      for (const order of orders) {
        const slotAddr = addressForSlot(order, date, slot);
        const key = `${order.userId}:${slotAddr.id}`;
        if (!routeAddrKeys.has(key)) continue;

        const slotStatus = order.deliveryStatus?.[date]?.[slot];
        const overrideAgentId = slotStatus?.deliveryAgentId ?? null;
        const primaryAgent = route.assignedAgentId ? agentMap.get(route.assignedAgentId) : null;
        const assignedAgentName = overrideAgentId
          ? (agentMap.get(overrideAgentId)?.name ?? slotStatus?.deliveryAgentName ?? "Override Agent")
          : (primaryAgent?.fullName || primaryAgent?.name || null);

        if (order.isRecurring) {
          const outcome = getDeliveryOutcome(order, date, slot) ?? "pending";
          const item = order.orderItems?.[0];
          if (!item) continue;
          const qty = getScheduledQuantity(order, date, slot) || Number(slotStatus?.quantity ?? 0) || parseQuantityToMl(item.quantity);
          const rowList = ordersForAddress.get(key) ?? [];
          rowList.push({
            orderId: order.id,
            slot,
            isRecurring: true,
            productName: item.productName ?? "Milk",
            quantityKey: slotStatus?.quantityKey ?? String(item.quantityKey ?? item.quantity),
            scheduledQuantity: qty,
            unit: detectProductUnit(item.quantity),
            status: outcome,
            isSplitSlot: Boolean(order.eveningAddress),
            assignedAgentName,
            isAgentOverride: Boolean(overrideAgentId),
          });
          ordersForAddress.set(key, rowList);
        } else {
          for (const item of order.orderItems ?? []) {
            const unit = detectProductUnit(item.quantity);
            const qty = unit === "unit" ? Number(item.quantity) || 1 : parseQuantityToMl(item.quantity);
            const rowList = ordersForAddress.get(key) ?? [];
            rowList.push({
              orderId: order.id,
              slot,
              isRecurring: false,
              productName: item.productName ?? "Dairy Item",
              quantityKey: String(item.quantityKey ?? item.quantity),
              scheduledQuantity: qty,
              unit,
              status: order.status === "delivered" ? "delivered"
                : oneTimeSlotOf(order) ? (getDeliveryOutcome(order, date, slot) ?? "pending") : "pending",
              isSplitSlot: false,
              assignedAgentName,
              isAgentOverride: Boolean(overrideAgentId),
            });
            ordersForAddress.set(key, rowList);
          }
        }
        allPackingEntries.push(...packingEntriesForOrders([order], date, slot));
      }
    }

    // Locality chips (before locality/search filters).
    const locCounts = new Map<string, number>();
    for (const a of routeAddrs) {
      const loc = a.locality?.trim() || "Other";
      locCounts.set(loc, (locCounts.get(loc) ?? 0) + 1);
    }

    const q = params.search?.trim().toLowerCase() ?? "";
    const locFilter = params.locality?.trim().toLowerCase() ?? "";

    const rows = routeAddrs
      .map((addr) => {
        const key = `${addr.userId}:${addr.id}`;
        const u = userMap.get(addr.userId);
        const orders = ordersForAddress.get(key) ?? [];
        const group = addr.deliveryGroupId ? groupMap.get(addr.deliveryGroupId) ?? null : null;
        return {
          addressId: addr.id,
          userId: addr.userId,
          customerName: u?.fullName || u?.name || addr.contactName,
          phoneNumber: addr.phoneNumber,
          customName: addr.customName,
          fullAddress: [addr.houseNumber, addr.locality, addr.landmark, addr.city, addr.postalCode].filter(Boolean).join(", "),
          locality: addr.locality,
          postalCode: addr.postalCode,
          latitude: addr.latitude,
          longitude: addr.longitude,
          stopOrder: addr.stopOrder ?? 9999,
          stopLocked: Boolean(addr.stopLocked),
          blockNumber: addr.blockNumber ?? null,
          floorNumber: addr.floorNumber ?? null,
          doorNumber: addr.doorNumber ?? null,
          deliveryGroupId: addr.deliveryGroupId ?? null,
          deliveryGroupName: group?.name ?? null,
          deliveryGroupType: group?.type ?? null,
          deliveryGroupInstructions: group?.deliveryInstructions ?? null,
          hasActiveOrderOnDate: orders.length > 0,
          ordersForDate: orders,
        };
      })
      .filter((row) => {
        if (params.onlyScheduled && !row.hasActiveOrderOnDate) return false;
        if (locFilter && (row.locality || "other").toLowerCase() !== locFilter) return false;
        if (!q) return true;
        return (
          row.customerName.toLowerCase().includes(q) ||
          row.phoneNumber.includes(q) ||
          row.fullAddress.toLowerCase().includes(q) ||
          (row.deliveryGroupName ?? "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.stopOrder - b.stopOrder || a.locality.localeCompare(b.locality) || a.addressId.localeCompare(b.addressId));

    const limit = Math.max(1, Math.min(200, params.limit ?? 100));
    const page = Math.max(1, params.page ?? 1);
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      date,
      slot: slotMode,
      route,
      dispatches: { morning: dispatchAm, evening: dispatchPm },
      addressCount: routeAddrs.length,
      physicalStopCount: countPhysicalStops(routeAddrs),
      packingSummary: aggregatePackingItems(allPackingEntries),
      localities: [...locCounts.entries()]
        .map(([locality, count]) => ({ locality, count }))
        .sort((a, b) => b.count - a.count || a.locality.localeCompare(b.locality)),
      items: rows.slice((page - 1) * limit, page * limit),
      total,
      page,
      limit,
      totalPages,
    };
  },

  /**
   * Effective-dated atomic bulk route transfer (silent — zero customer push notifications).
   * Respects idempotent `requestId` and chunks transactions <= 100 items for Atlas/Lambda safety.
   */
  async transferAddresses(params: {
    toRouteId: string;
    addressTargets: { userId: string; addressId: string }[];
    slotScope?: RouteSlotScope;
    effectiveDate?: string;
    changeReason?: string;
    requestId: string;
    actorUid: string;
    actorName: string;
  }) {
    const todayIst = businessToday();
    const effectiveDate = params.effectiveDate ?? dayjs(todayIst).add(1, "day").format("YYYY-MM-DD");
    if (effectiveDate < todayIst) {
      throw new AppError(
        `Effective date must be today (${todayIst}) or later in IST.`,
        400,
        "INVALID_EFFECTIVE_DATE",
      );
    }

    const toRoute = await routeRepository.getRouteById(params.toRouteId);
    if (!toRoute || !toRoute.isActive) {
      throw new AppError("Target route does not exist or is archived.", 404, "ROUTE_NOT_FOUND");
    }

    const slotScope: RouteSlotScope = params.slotScope ?? "both";
    const deduped = [...new Map(params.addressTargets.map((t) => [`${t.userId}:${t.addressId}`, t])).values()];
    if (deduped.length === 0) {
      return { movedCount: 0, replayedCount: 0, effectiveDate, toRouteId: toRoute.id };
    }

    const now = new Date().toISOString();
    const prevDay = dayjs(effectiveDate).subtract(1, "day").format("YYYY-MM-DD");
    let movedCount = 0;
    let replayedCount = 0;

    for (let i = 0; i < deduped.length; i += MAX_TX_CHUNK) {
      const chunk = deduped.slice(i, i + MAX_TX_CHUNK);
      await withTransaction(async (session) => {
        for (const target of chunk) {
          const replay = await routeRepository.findByRequestId(params.requestId, target.addressId, slotScope);
          if (replay) {
            replayedCount += 1;
            continue;
          }
          await routeRepository.endOpenAssignments(target.addressId, slotScope, prevDay, session);
          const assignment: RouteAssignment = {
            id: randomUUID(),
            userId: target.userId,
            addressId: target.addressId,
            routeId: toRoute.id,
            routeCode: toRoute.code,
            slotScope,
            effectiveFrom: effectiveDate,
            effectiveTo: null,
            status: effectiveDate <= todayIst ? "active" : "scheduled",
            assignedBy: params.actorUid,
            assignedByName: params.actorName,
            changeReason: params.changeReason?.trim() || null,
            requestId: params.requestId,
            createdAt: now,
            updatedAt: now,
          };
          await routeRepository.insertAssignment(assignment, session);

          // Update denormalized read-cache immediately only when effective today.
          if (effectiveDate <= todayIst) {
            const cachePatch =
              slotScope === "morning"
                ? { routeId: toRoute.id, routeAssignedAt: now, routeEffectiveFrom: effectiveDate }
                : slotScope === "evening"
                  ? { eveningRouteId: toRoute.id, routeAssignedAt: now, routeEffectiveFrom: effectiveDate }
                  : {
                      routeId: toRoute.id,
                      eveningRouteId: toRoute.id,
                      routeAssignedAt: now,
                      routeEffectiveFrom: effectiveDate,
                    };
            await routeRepository.patchAddressInternal(target.userId, target.addressId, cachePatch, session);
          }
          movedCount += 1;
        }
      });
    }

    return {
      movedCount,
      replayedCount,
      effectiveDate,
      slotScope,
      toRouteId: toRoute.id,
      toRouteCode: toRoute.code,
      toRouteName: toRoute.name,
    };
  },

  async cancelScheduledAssignment(assignmentId: string) {
    const existing = await routeRepository.getAssignmentById(assignmentId);
    if (!existing) throw new AppError("Assignment not found", 404, "ASSIGNMENT_NOT_FOUND");
    if (existing.status !== "scheduled") {
      throw new AppError("Only future scheduled transfers can be cancelled.", 409, "ASSIGNMENT_NOT_SCHEDULED");
    }
    return routeRepository.updateAssignment(assignmentId, {
      status: "cancelled",
      updatedAt: new Date().toISOString(),
    });
  },

  async suggestRebalance(params: { fromRouteId: string; toRouteId: string; count: number }) {
    const [fromRoute, toRoute, allAddrs, allOrders] = await Promise.all([
      routeRepository.getRouteById(params.fromRouteId),
      routeRepository.getRouteById(params.toRouteId),
      routeRepository.listApprovedAddresses(),
      orderRepository.listAll(),
    ]);
    if (!fromRoute || !toRoute) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");

    const sourceAddrs = allAddrs.filter((a) => a.routeId === fromRoute.id);
    const targetAddrs = allAddrs.filter((a) => a.routeId === toRoute.id);
    const milkByUser = new Map<string, number>();
    for (const o of allOrders) {
      if (!o.isRecurring || o.status !== "in-progress") continue;
      milkByUser.set(o.userId, (milkByUser.get(o.userId) ?? 0) + estimateMilkLitresFromOrders([o]));
    }

    const points: ClusterAddressPoint[] = sourceAddrs.map((a) => {
      const coords = parseValidLatLng(a.latitude, a.longitude);
      return {
        userId: a.userId,
        addressId: a.id,
        locality: a.locality,
        postalCode: a.postalCode,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        deliveryGroupId: a.deliveryGroupId ?? null,
        estimatedMilkLitres: milkByUser.get(a.userId) ?? 0,
      };
    });

    const suggested = suggestBorderStops({
      sourceAddresses: points,
      targetCentroid: computeCentroid(targetAddrs),
      sourceCentroid: computeCentroid(sourceAddrs),
      count: params.count,
    });

    const movedMilk = Math.round(suggested.reduce((s, p) => s + (p.estimatedMilkLitres ?? 0), 0) * 100) / 100;
    return {
      fromRoute: {
        id: fromRoute.id,
        code: fromRoute.code,
        before: sourceAddrs.length,
        after: Math.max(0, sourceAddrs.length - suggested.length),
        targetCapacity: fromRoute.targetCapacity,
      },
      toRoute: {
        id: toRoute.id,
        code: toRoute.code,
        before: targetAddrs.length,
        after: targetAddrs.length + suggested.length,
        targetCapacity: toRoute.targetCapacity,
      },
      estimatedMilkLitresDelta: movedMilk,
      suggested,
    };
  },

  async autoClusterPreview(params: {
    routeCount: number;
    targetCapacity: number;
    maxMilkLitres?: number | null;
    includeAssigned?: boolean;
  }) {
    const today = businessToday();
    const [approved, assignments, allOrders] = await Promise.all([
      routeRepository.listApprovedAddresses(),
      routeRepository.listActiveAssignmentsForDate(today),
      orderRepository.listAll(),
    ]);
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }
    const milkByUser = new Map<string, number>();
    for (const o of allOrders) {
      if (!o.isRecurring || o.status !== "in-progress") continue;
      milkByUser.set(o.userId, (milkByUser.get(o.userId) ?? 0) + estimateMilkLitresFromOrders([o]));
    }

    const candidates = params.includeAssigned
      ? approved
      : approved.filter(
          (a) =>
            !resolveEffectiveRouteId(a, assignmentsByAddr, today, "morning") &&
            !resolveEffectiveRouteId(a, assignmentsByAddr, today, "evening"),
        );

    const points: ClusterAddressPoint[] = candidates.map((a) => {
      const coords = parseValidLatLng(a.latitude, a.longitude);
      return {
        userId: a.userId,
        addressId: a.id,
        locality: a.locality,
        postalCode: a.postalCode,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        deliveryGroupId: a.deliveryGroupId ?? null,
        estimatedMilkLitres: milkByUser.get(a.userId) ?? 0,
      };
    });

    return clusterAddressesBalanced({
      addresses: points,
      routeCount: params.routeCount,
      targetCapacity: params.targetCapacity,
      maxMilkLitres: params.maxMilkLitres,
    });
  },

  async autoClusterCommit(params: {
    previewHash: string;
    requestId: string;
    clusters: {
      code: string;
      name: string;
      color: string;
      areaLabels: string[];
      targetCapacity: number;
      assignedAgentId?: string | null;
      backupAgentId?: string | null;
      members: { userId: string; addressId: string }[];
    }[];
    actorUid: string;
    actorName: string;
  }) {
    const todayIst = businessToday();
    // Stale-preview guard: recompute previewHash from live valid unassigned members.
    const allMembers = params.clusters.flatMap((c) => c.members);
    const livePreview = await this.autoClusterPreview({
      routeCount: params.clusters.length,
      targetCapacity: params.clusters[0]?.targetCapacity ?? 100,
    });
    const submittedKeys = new Set(allMembers.map((m) => `${m.userId}:${m.addressId}`));
    const liveUnassignedKeys = new Set(
      livePreview.clusters.flatMap((c) => c.members.map((m) => `${m.userId}:${m.addressId}`)),
    );
    const missingFromLive = [...submittedKeys].filter((k) => !liveUnassignedKeys.has(k));
    if (missingFromLive.length > 0 && params.previewHash !== livePreview.previewHash) {
      throw new AppError(
        "Address assignments changed since this clustering preview was generated. Regenerate preview and confirm again.",
        409,
        "STALE_CLUSTER_PREVIEW",
      );
    }

    const createdRoutes: Route[] = [];
    let assignedCount = 0;

    for (let idx = 0; idx < params.clusters.length; idx++) {
      const c = params.clusters[idx];
      await assertValidAgent(c.assignedAgentId);
      await assertValidAgent(c.backupAgentId);
      const existing = await routeRepository.getRouteByCode(c.code.trim().toUpperCase());
      const route =
        existing ??
        (await this.createRoute({
          code: c.code,
          name: c.name,
          color: c.color,
          areaLabels: c.areaLabels,
          targetCapacity: c.targetCapacity,
          assignedAgentId: c.assignedAgentId ?? null,
          backupAgentId: c.backupAgentId ?? null,
          sortOrder: idx + 1,
        }));
      createdRoutes.push(route);

      const moved = await this.transferAddresses({
        toRouteId: route.id,
        addressTargets: c.members,
        slotScope: "both",
        effectiveDate: todayIst,
        changeReason: `Auto-cluster commit (${params.previewHash})`,
        requestId: `${params.requestId}:${route.code}`,
        actorUid: params.actorUid,
        actorName: params.actorName,
      });
      assignedCount += moved.movedCount;
    }

    return { routes: createdRoutes, assignedCount };
  },

  async optimizePreview(routeId: string, preferredProvider?: OptimizedRouteOutput["provider"]) {
    const route = await routeRepository.getRouteById(routeId);
    if (!route) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const [hub, addrs, groups] = await Promise.all([
      configService.getHubLocation(),
      routeRepository.listAddressesByRoute(routeId),
      routeRepository.listGroups(true),
    ]);
    if (!hub) {
      throw new AppError("Configure your dairy Hub location before optimizing routes.", 400, "HUB_NOT_CONFIGURED");
    }
    const groupMap = new Map(groups.map((g) => [g.id, g]));

    // Build indivisible stops (groups stay together).
    const grouped = new Map<string, StoredAddress[]>();
    const stops: OptimizableStop[] = [];
    const skippedNoCoords: string[] = [];

    for (const addr of addrs) {
      if (addr.deliveryGroupId) {
        const list = grouped.get(addr.deliveryGroupId) ?? [];
        list.push(addr);
        grouped.set(addr.deliveryGroupId, list);
      } else {
        const coords = parseValidLatLng(addr.latitude, addr.longitude);
        if (!coords) {
          skippedNoCoords.push(addr.id);
          continue;
        }
        stops.push({
          id: `addr:${addr.userId}:${addr.id}`,
          lat: coords.lat,
          lng: coords.lng,
          locked: Boolean(addr.stopLocked),
          memberKeys: [`${addr.userId}:${addr.id}`],
        });
      }
    }

    for (const [gid, members] of grouped) {
      const grp = groupMap.get(gid);
      const grpCoords = grp ? parseValidLatLng(grp.latitude, grp.longitude) : null;
      const fallback = computeCentroid(members);
      const lat = grpCoords?.lat ?? fallback?.lat ?? null;
      const lng = grpCoords?.lng ?? fallback?.lng ?? null;
      if (lat === null || lng === null) {
        skippedNoCoords.push(...members.map((m) => m.id));
        continue;
      }
      stops.push({
        id: `grp:${gid}`,
        lat,
        lng,
        locked: members.some((m) => m.stopLocked),
        memberKeys: members.map((m) => `${m.userId}:${m.id}`),
      });
    }

    // Seed stops by existing stopOrder first so previousDistanceKm reflects current sequence.
    const orderByKey = new Map(addrs.map((a) => [`${a.userId}:${a.id}`, a.stopOrder ?? 9999]));
    stops.sort((a, b) => (orderByKey.get(a.memberKeys[0]) ?? 9999) - (orderByKey.get(b.memberKeys[0]) ?? 9999));

    const resolved = resolveRoutingProvider(preferredProvider);
    let fallbackReason = resolved.fallbackReason;
    let result: OptimizedRouteOutput;
    try {
      result = await resolved.provider.optimize({
        hub,
        stops,
        returnToHub: route.returnToHub,
      });
    } catch (err) {
      fallbackReason = err instanceof Error ? err.message : "External routing provider unreachable";
      result = await defaultRoutingProvider.optimize({
        hub,
        stops,
        returnToHub: route.returnToHub,
      });
    }

    const orderedMembers = result.orderedStops.flatMap((s) =>
      s.memberKeys.map((k) => {
        const [userId, addressId] = k.split(":");
        return { userId, addressId };
      }),
    );

    return {
      ...result,
      fallbackReason,
      orderedMembers,
      skippedNoCoordsCount: skippedNoCoords.length,
    };
  },

  async reorderStops(params: {
    routeId: string;
    orderedMembers: { userId: string; addressId: string; stopLocked?: boolean }[];
  }) {
    const route = await routeRepository.getRouteById(params.routeId);
    if (!route) throw new AppError("Route not found", 404, "ROUTE_NOT_FOUND");
    const now = new Date().toISOString();
    for (let i = 0; i < params.orderedMembers.length; i += MAX_TX_CHUNK) {
      const chunk = params.orderedMembers.slice(i, i + MAX_TX_CHUNK);
      await withTransaction(async (session) => {
        for (let j = 0; j < chunk.length; j++) {
          const item = chunk[j];
          await routeRepository.patchAddressInternal(
            item.userId,
            item.addressId,
            {
              stopOrder: i + j + 1,
              ...(item.stopLocked !== undefined ? { stopLocked: item.stopLocked } : {}),
              updatedAt: now,
            },
            session,
          );
        }
      });
    }
    return { updatedCount: params.orderedMembers.length };
  },

  async generateDispatch(params: { date: string; slot: DeliverySlot; routeId: string }) {
    const existing = await routeRepository.getDispatchByKey(params.date, params.slot, params.routeId);
    if (existing && existing.status !== "draft") {
      return existing;
    }
    const manifest = await this.getManifest({
      routeId: params.routeId,
      date: params.date,
      slot: params.slot,
      onlyScheduled: true,
      limit: 200,
    });
    const scheduledOrderIds = [...new Set(manifest.items.flatMap((i) => i.ordersForDate.map((o) => o.orderId)))];
    const customerIds = new Set(manifest.items.map((i) => i.userId));
    const agent = manifest.route.assignedAgentId
      ? await userRepository.getProfileById(manifest.route.assignedAgentId)
      : null;
    const now = new Date().toISOString();

    const dispatch: DailyDispatch = {
      id: existing?.id ?? randomUUID(),
      date: params.date,
      slot: params.slot,
      routeId: manifest.route.id,
      routeCode: manifest.route.code,
      routeName: manifest.route.name,
      assignedAgentId: manifest.route.assignedAgentId,
      assignedAgentName: agent ? (agent.fullName || agent.name || agent.email) : null,
      backupAgentId: manifest.route.backupAgentId ?? null,
      scheduledStops: manifest.physicalStopCount,
      scheduledCustomerCount: customerIds.size,
      orderIds: scheduledOrderIds,
      packingSummary: manifest.packingSummary,
      status: existing?.status ?? "draft",
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return routeRepository.saveDispatch(dispatch);
  },
};
