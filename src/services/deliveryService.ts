import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  Address,
  DeliveryOutcome,
  DeliverySlot,
  DeliveryStatusValue,
  Order,
  Route,
  RouteAssignment,
} from "../models/domain";
import { isEligibleScheduleRecord } from "../utils/scheduleEligibility";
import { deliveryRepository } from "../repositories/deliveryRepository";
import {
  OrderBusyError,
  OrderConflictError,
  orderRepository,
  withOrderRetry,
} from "../repositories/orderRepository";
import { resolveAssignmentFromList, routeRepository } from "../repositories/routeRepository";
import { userRepository } from "../repositories/userRepository";
import { alertService } from "./alertService";
import {
  calculateDeliveredMetrics,
  calculateScheduledItemsTotal,
  isDeliveryPlanComplete,
  parseQuantityToMl,
  pieceCount,
} from "../utils/pricing";
import { isBeforeActivation } from "../utils/schedule";
import { addressForSlot } from "../utils/subscriptionChange";
import { notificationService } from "./notificationService";

const MAX_BULK_DELIVERIES = 30;

export function getDeliveryOutcome(
  order: Order,
  date: string,
  slot: DeliverySlot,
): DeliveryOutcome | null {
  if (order.address?.isApproved !== "approved") return null;
  if (order.status === "cancelled" || order.status === "pending") return null;
  const scheduled = order.deliveryDates?.[date];
  const status = order.deliveryStatus?.[date]?.[slot]?.status;
  const hasSlot = scheduled?.[slot] !== undefined || status !== undefined;
  if (!hasSlot) return null;

  if (status) return status;
  if (order.deliveredDates?.[date]?.[slot]) return "delivered";
  if (order.cancelledDates?.[date]?.[slot]) return "skipped";
  if (Number(scheduled?.[slot] ?? 0) > 0) return "pending";
  return null;
}

export function getScheduledQuantity(
  order: Order,
  date: string,
  slot: DeliverySlot,
): number {
  const statusQuantity = Number(order.deliveryStatus?.[date]?.[slot]?.quantity);
  const scheduledQuantity = Number(order.deliveryDates?.[date]?.[slot]);
  if (Number.isFinite(statusQuantity) && statusQuantity > 0) {
    return statusQuantity;
  }
  return Number.isFinite(scheduledQuantity) && scheduledQuantity > 0
    ? scheduledQuantity
    : 0;
}

function formatDeliveryQuantity(
  quantity: number,
  originalQuantity: string | number,
) {
  const unit = String(originalQuantity).toLowerCase();
  if (/kg|kilogram/.test(unit)) return `${quantity} g`;
  if (/(^|[^a-z])g(ram)?s?\b|gm\b/.test(unit)) return `${quantity} g`;
  if (/l|litre|liter|ml|millilitre|milliliter/.test(unit)) {
    return `${quantity} ml`;
  }
  return String(quantity);
}

async function notifyDeliveryCustomers(params: {
  orders: Order[];
  date: string;
  slot: DeliverySlot;
  outcome: "delivered" | "skipped" | "restored" | "delivery-corrected";
  skipReason?: string | null;
}) {
  const byUser = new Map<string, Order[]>();
  for (const order of params.orders) {
    const list = byUser.get(order.userId) ?? [];
    list.push(order);
    byUser.set(order.userId, list);
  }

  await Promise.allSettled(
    [...byUser.entries()].map(async ([userId, customerOrders]) => {
      const customer = await userRepository.getProfileById(userId);
      if (!customer?.notificationToken) return;

      const productNames = [
        ...new Set(
          customerOrders.flatMap((order) => {
            const qty = getScheduledQuantity(order, params.date, params.slot);
            return (order.orderItems ?? []).map((item, idx) =>
              !order.isRecurring
                ? `${item.productName ?? "Product"} (${[item.quantityKey, pieceCount(item.quantity)].filter(Boolean).join(" x ")})`
                : idx === 0 && qty > 0
                ? `${item.productName ?? "Product"} (${formatDeliveryQuantity(qty, item.quantity)})`
                : item.productName ?? "Product",
            );
          }),
        ),
      ].join(", ");

      const dateLabel = dayjs(params.date).format("D MMMM");
      const title =
        params.outcome === "delivered"
          ? "Delivery completed"
          : params.outcome === "skipped"
            ? "Delivery skipped"
            : params.outcome === "delivery-corrected"
              ? "Delivery status corrected"
              : "Delivery restored";

      const body =
        params.outcome === "delivered"
          ? `${productNames || "Your subscription delivery"} has been delivered.`
          : params.outcome === "skipped"
            ? `${productNames || "Your subscription delivery"} was skipped for ${dateLabel} (${params.slot}). Reason: ${params.skipReason?.trim() || "Skipped by delivery agent"}.`
            : params.outcome === "delivery-corrected"
              ? `${productNames || "Your subscription delivery"} for ${dateLabel} (${params.slot}) was returned to pending`
              : `${productNames || "Your subscription delivery"} was restored for ${dateLabel} (${params.slot}).`;

      await notificationService.notifyUser({
        userId,
        userToken: customer.notificationToken,
        title,
        body,
        type: `delivery_${params.outcome}`,
        persistInApp: false,
      });
    }),
  );
}

/**
 * One read-change-save per order. After a clash the order is read again and the change
 * is worked out again from that fresh copy. An order that still clashes after the last
 * try, or that no longer fits the change on the fresh read, is left out (the caller
 * reports it as a conflict); the other orders are not held up. Notifications are the
 * caller's job, after this returns, so a retry never sends one twice.
 */
async function updateEachOrder(
  orders: Order[],
  apply: (order: Order) => Promise<Order | null>,
): Promise<Order[]> {
  const updated: Order[] = [];
  for (const first of orders) {
    let alreadyRead: Order | null = first;
    try {
      const saved = await withOrderRetry(async () => {
        const order = alreadyRead ?? (await orderRepository.getById(first.id));
        alreadyRead = null;
        return order ? apply(order) : null;
      });
      if (saved) updated.push(saved);
    } catch (error) {
      if (error instanceof OrderConflictError || error instanceof OrderBusyError) continue;
      throw error;
    }
  }
  return updated;
}

function detectUnit(originalQuantity: string | number): "ml" | "g" | "unit" {
  const unit = String(originalQuantity).toLowerCase();
  if (/kg|kilogram/.test(unit)) return "g";
  if (/(^|[^a-z])g(ram)?s?\b|gm\b/.test(unit)) return "g";
  if (/l|litre|liter|ml|millilitre|milliliter/.test(unit)) return "ml";
  return "unit";
}

function resolveSlotAgent(
  order: Order,
  date: string,
  slot: DeliverySlot,
  slotAddress: Address,
  liveAddressMap: Map<string, Address>,
  agentNameMap: Map<string, string>,
  routeMap: Map<string, Route>,
  assignmentsByAddr: Map<string, RouteAssignment[]>,
): {
  assignedAgentId: string | null;
  assignedAgentName: string | null;
  isAgentOverride: boolean;
  routeId: string | null;
  routeCode: string | null;
  routeName: string | null;
  routeColor: string | null;
} {
  const slotStatus = order.deliveryStatus?.[date]?.[slot];
  const overrideId = slotStatus?.deliveryAgentId ?? null;
  const liveAddr = liveAddressMap.get(`${order.userId}:${slotAddress.id}`);
  const activeAssignment = resolveAssignmentFromList(assignmentsByAddr.get(slotAddress.id) ?? [], date, slot);
  const routeId =
    slotStatus?.routeId ??
    activeAssignment?.routeId ??
    (slot === "evening"
      ? (liveAddr?.eveningRouteId ?? liveAddr?.routeId ?? slotAddress.eveningRouteId ?? slotAddress.routeId ?? null)
      : (liveAddr?.routeId ?? slotAddress.routeId ?? null));
  const route = routeId ? routeMap.get(routeId) ?? null : null;

  // 3-level precedence: slot override > route assignedAgentId > legacy defaultDeliveryAgentId
  const defaultId = liveAddr?.defaultDeliveryAgentId ?? slotAddress.defaultDeliveryAgentId ?? null;
  const assignedAgentId = overrideId || route?.assignedAgentId || defaultId || null;
  const isAgentOverride = Boolean(overrideId);
  const assignedAgentName = assignedAgentId
    ? (agentNameMap.get(assignedAgentId) ?? slotStatus?.deliveryAgentName ?? "Delivery Agent")
    : null;
  return {
    assignedAgentId,
    assignedAgentName,
    isAgentOverride,
    routeId: route?.id ?? routeId,
    routeCode: route?.code ?? slotStatus?.routeCode ?? null,
    routeName: route?.name ?? null,
    routeColor: route?.color ?? null,
  };
}

export const deliveryService = {
  async getDeliveryStats(date: string, slot: DeliverySlot) {
    const entries = await deliveryRepository.listByDateAndSlot(date, slot);
    const eligible = entries.filter(isEligibleScheduleRecord);

    const total = eligible.length;
    const delivered = eligible.filter((e) => e.slotStatus === "delivered").length;
    const skipped = eligible.filter((e) => e.slotStatus === "skipped").length;
    const notActivated = eligible.filter(
      (e) => e.slotStatus === "not_activated",
    ).length;

    const safeTotal = Math.max(0, total - notActivated);
    const safeDelivered = Math.min(delivered, safeTotal);
    const safeSkipped = Math.min(
      skipped,
      Math.max(0, safeTotal - safeDelivered),
    );

    return {
      total: safeTotal,
      delivered: safeDelivered,
      skipped: safeSkipped,
      pending: Math.max(0, safeTotal - safeDelivered - safeSkipped),
    };
  },

  async listDeliveries(params: {
    date: string;
    slot: DeliverySlot;
    status: "all" | "pending" | "delivered" | "skipped";
    limit?: number;
    cursor?: string | null;
    agentId?: string;
    routeId?: string;
  }) {
    const limit = Math.min(params.limit ?? MAX_BULK_DELIVERIES, MAX_BULK_DELIVERIES);
    const page = await deliveryRepository.listPageByDateAndSlot(
      params.date,
      params.slot,
      params.status,
      limit,
      params.cursor,
    );

    const eligibleIds = page.items
      .filter(isEligibleScheduleRecord)
      .map((entry) => entry.orderId);

    const orders = await orderRepository.getByIds(eligibleIds);
    const byId = new Map(orders.map((order) => [order.id, order]));

    const ordered = eligibleIds
      .map((id) => byId.get(id))
      .filter((order): order is Order => {
        if (!order) return false;
        const outcome = getDeliveryOutcome(order, params.date, params.slot);
        return outcome !== null && outcome !== "not_activated";
      });

    const [liveAddresses, agents, routes, assignments] = await Promise.all([
      userRepository.getAddressesByUserIds(ordered.map((o) => o.userId)),
      userRepository.listDeliveryAgents(),
      routeRepository.listRoutes(true).catch(() => []),
      routeRepository.listActiveAssignmentsForDate(params.date).catch(() => []),
    ]);
    const liveAddressMap = new Map(liveAddresses.map((addr) => [`${addr.userId}:${addr.id}`, addr]));
    const agentNameMap = new Map(
      agents.map((a) => [a.uid, a.fullName || a.name || a.email || a.uid]),
    );
    const routeMap = new Map(routes.map((r) => [r.id, r]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const enriched = ordered.map((order) => {
      // R12: each slot goes to the address that was current when it closed.
      const slotAddress = addressForSlot(order, params.date, params.slot);
      const meta = resolveSlotAgent(
        order,
        params.date,
        params.slot,
        slotAddress,
        liveAddressMap,
        agentNameMap,
        routeMap,
        assignmentsByAddr,
      );
      return {
        ...order,
        address: slotAddress,
        ...meta,
      };
    });

    let filtered = enriched;
    if (params.agentId) {
      filtered = params.agentId === "unassigned"
        ? filtered.filter((item) => !item.assignedAgentId)
        : filtered.filter((item) => item.assignedAgentId === params.agentId);
    }
    if (params.routeId) {
      filtered = params.routeId === "unassigned"
        ? filtered.filter((item) => !item.routeId)
        : filtered.filter((item) => item.routeId === params.routeId);
    }

    return {
      items: filtered,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  },

  async getPackingSummary(date: string, slot: DeliverySlot, routeId?: string) {
    const entries = await deliveryRepository.listByDateAndSlot(date, slot);
    const eligibleIds = entries.filter(isEligibleScheduleRecord).map((e) => e.orderId);
    const orders = await orderRepository.getByIds(eligibleIds);
    const [liveAddresses, agents, routes, assignments] = await Promise.all([
      userRepository.getAddressesByUserIds(orders.map((o) => o.userId)),
      userRepository.listDeliveryAgents(),
      routeRepository.listRoutes(true).catch(() => []),
      routeRepository.listActiveAssignmentsForDate(date).catch(() => []),
    ]);
    const liveAddressMap = new Map(liveAddresses.map((addr) => [`${addr.userId}:${addr.id}`, addr]));
    const agentNameMap = new Map(
      agents.map((a) => [a.uid, a.fullName || a.name || a.email || a.uid]),
    );
    const routeMap = new Map(routes.map((r) => [r.id, r]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const productAgg = new Map<string, {
      productId: string;
      productName: string;
      unit: "ml" | "g" | "unit";
      totalQuantity: number;
      pendingQuantity: number;
      deliveredQuantity: number;
      packetCount: number;
      pendingCount: number;
      deliveredCount: number;
      sizes: Map<string, number>;
    }>();
    const agentAgg = new Map<string, {
      agentId: string | null;
      agentName: string;
      orderCount: number;
      pendingCount: number;
      deliveredCount: number;
      skippedCount: number;
    }>();

    let totalOrders = 0;
    let totalPending = 0;
    let totalDelivered = 0;
    let totalSkipped = 0;

    for (const order of orders) {
      const outcome = getDeliveryOutcome(order, date, slot);
      if (!outcome || outcome === "not_activated") continue;
      const slotAddress = addressForSlot(order, date, slot);
      const { assignedAgentId, assignedAgentName, routeId: resolvedRouteId } = resolveSlotAgent(
        order,
        date,
        slot,
        slotAddress,
        liveAddressMap,
        agentNameMap,
        routeMap,
        assignmentsByAddr,
      );
      if (routeId && resolvedRouteId !== routeId) continue;
      totalOrders += 1;
      if (outcome === "pending") totalPending += 1;
      else if (outcome === "delivered") totalDelivered += 1;
      else if (outcome === "skipped") totalSkipped += 1;
      const agentKey = assignedAgentId ?? "__unassigned__";
      const existingAgent = agentAgg.get(agentKey) ?? {
        agentId: assignedAgentId,
        agentName: assignedAgentName ?? "Unassigned",
        orderCount: 0,
        pendingCount: 0,
        deliveredCount: 0,
        skippedCount: 0,
      };
      existingAgent.orderCount += 1;
      if (outcome === "pending") existingAgent.pendingCount += 1;
      else if (outcome === "delivered") existingAgent.deliveredCount += 1;
      else if (outcome === "skipped") existingAgent.skippedCount += 1;
      agentAgg.set(agentKey, existingAgent);

      if (outcome === "skipped") continue;
      // A subscription is one bottle or pack a delivery; a one-time order has pieces of every item.
      for (const item of order.isRecurring ? (order.orderItems ?? []).slice(0, 1) : (order.orderItems ?? [])) {
        const packets = order.isRecurring ? 1 : pieceCount(item.quantity);
        const qty = order.isRecurring
          ? getScheduledQuantity(order, date, slot) ||
            Number(order.deliveryStatus?.[date]?.[slot]?.quantity ?? 0) ||
            parseQuantityToMl(item.quantity)
          : packets;
        const sizeKey =
          order.deliveryStatus?.[date]?.[slot]?.quantityKey ??
          String(item.quantityKey ?? item.quantity ?? "default");
        const unit = order.isRecurring ? detectUnit(item.quantity) : "unit";
        // Pieces and millilitres of the same product are never added up.
        const key = `${item.productId}|${unit}`;
        const existingProduct = productAgg.get(key) ?? {
          productId: item.productId,
          productName: item.productName ?? "Product",
          unit,
          totalQuantity: 0,
          pendingQuantity: 0,
          deliveredQuantity: 0,
          packetCount: 0,
          pendingCount: 0,
          deliveredCount: 0,
          sizes: new Map<string, number>(),
        };
        existingProduct.totalQuantity += qty;
        existingProduct.packetCount += packets;
        if (outcome === "pending") {
          existingProduct.pendingQuantity += qty;
          existingProduct.pendingCount += packets;
        } else if (outcome === "delivered") {
          existingProduct.deliveredQuantity += qty;
          existingProduct.deliveredCount += packets;
        }
        existingProduct.sizes.set(sizeKey, (existingProduct.sizes.get(sizeKey) ?? 0) + packets);
        productAgg.set(key, existingProduct);
      }
    }

    return {
      date,
      slot,
      totals: {
        orders: totalOrders,
        pending: totalPending,
        delivered: totalDelivered,
        skipped: totalSkipped,
      },
      byProduct: [...productAgg.values()]
        .map(({ sizes, ...rest }) => ({
          ...rest,
          bySize: [...sizes.entries()].map(([quantityKey, count]) => ({ quantityKey, count })),
        }))
        .sort((a, b) => b.totalQuantity - a.totalQuantity),
      byAgent: [...agentAgg.values()].sort((a, b) => b.orderCount - a.orderCount),
    };
  },

  async assignAgentBatch(params: {
    orderIds: string[];
    date: string;
    slot: DeliverySlot;
    agentId: string | null;
  }) {
    const ids = [...new Set(params.orderIds.filter(Boolean))].slice(0, MAX_BULK_DELIVERIES);
    if (ids.length === 0) {
      return { updatedIds: [] as string[], conflictIds: [] as string[], agentName: null as string | null };
    }

    let agentName: string | null = null;
    if (params.agentId) {
      const agent = await userRepository.getProfileById(params.agentId);
      if (!agent || agent.role !== "delivery-agent") {
        throw new AppError("Selected user is not a valid delivery agent.", 400, "INVALID_DELIVERY_AGENT");
      }
      agentName = agent.fullName || agent.name || agent.email || agent.uid;
    }

    const orders = await orderRepository.getByIds(ids);
    const nowIso = new Date().toISOString();
    const updatedOrders = await updateEachOrder(orders, async (order) => {
      if (order.billingClosedAt) return null;
      const outcome = getDeliveryOutcome(order, params.date, params.slot);
      if (!outcome || outcome === "not_activated") return null;

      const currentStatusMap = order.deliveryStatus ?? {};
      const currentDateStatuses = currentStatusMap[params.date] ?? {};
      const previousStatus = currentDateStatuses[params.slot];
      const quantity = previousStatus?.quantity ?? getScheduledQuantity(order, params.date, params.slot);

      const nextSlotStatus: DeliveryStatusValue = {
        ...(previousStatus ?? {
          status: outcome,
          quantity,
          deliveredBy: null,
          deliveredAt: null,
          note: null,
        }),
        deliveryAgentId: params.agentId,
        deliveryAgentName: agentName,
      };

      const nextOrder: Order = {
        ...order,
        deliveryStatus: {
          ...currentStatusMap,
          [params.date]: {
            ...currentDateStatuses,
            [params.slot]: nextSlotStatus,
          },
        },
        updatedAt: nowIso,
      };

      await orderRepository.saveOrder(nextOrder, { previous: order });
      return nextOrder;
    });
    const updatedIds = updatedOrders.map((u) => u.id);

    return {
      updatedIds,
      conflictIds: ids.filter((id) => !updatedIds.includes(id)),
      agentName,
    };
  },

  async updateDeliveryBatch(params: {
    orderIds: string[];
    date: string;
    slot: DeliverySlot;
    outcome: "delivered" | "skipped";
    agentId: string;
    agentName: string;
    skipReason?: string | null;
  }) {
    const ids = [...new Set(params.orderIds.filter(Boolean))].slice(
      0,
      MAX_BULK_DELIVERIES,
    );
    if (ids.length === 0) {
      return { updatedIds: [] as string[], conflictIds: [] as string[] };
    }

    const orders = await orderRepository.getByIds(ids);
    const [liveAddresses, routes, assignments] = await Promise.all([
      userRepository.getAddressesByUserIds(orders.map((o) => o.userId)).catch(() => []),
      routeRepository.listRoutes(true).catch(() => []),
      routeRepository.listActiveAssignmentsForDate(params.date).catch(() => []),
    ]);
    const liveAddrMap = new Map(liveAddresses.map((a) => [`${a.userId}:${a.id}`, a]));
    const routeMap = new Map(routes.map((r) => [r.id, r]));
    const assignByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignByAddr.set(a.addressId, list);
    }

    const nowIso = new Date().toISOString();
    const updatedOrders = await updateEachOrder(orders, async (order) => {
      if (order.billingClosedAt || getDeliveryOutcome(order, params.date, params.slot) !== "pending") {
        return null;
      }
      const quantity = getScheduledQuantity(order, params.date, params.slot);
      if (quantity <= 0) return null;

      const currentStatusMap = order.deliveryStatus ?? {};
      const currentDateStatuses = currentStatusMap[params.date] ?? {};
      const previousStatus = currentDateStatuses[params.slot];
      const slotAddr = addressForSlot(order, params.date, params.slot);
      const liveAddr = liveAddrMap.get(`${order.userId}:${slotAddr.id}`);
      const activeAssign = resolveAssignmentFromList(assignByAddr.get(slotAddr.id) ?? [], params.date, params.slot);
      const snapRouteId =
        previousStatus?.routeId ?? activeAssign?.routeId ?? liveAddr?.routeId ?? slotAddr.routeId ?? null;
      const snapRouteCode =
        previousStatus?.routeCode ?? (snapRouteId ? routeMap.get(snapRouteId)?.code ?? null : null);

      const nextSlotStatus: DeliveryStatusValue = {
        ...(previousStatus?.deliveryAgentId !== undefined
          ? {
              deliveryAgentId: previousStatus.deliveryAgentId,
              deliveryAgentName: previousStatus.deliveryAgentName ?? null,
            }
          : {}),
        status: params.outcome,
        quantity: previousStatus?.quantity ?? quantity,
        ...(previousStatus?.quantityKey
          ? { quantityKey: previousStatus.quantityKey }
          : {}),
        ...(previousStatus?.unitPrice !== undefined
          ? { unitPrice: previousStatus.unitPrice }
          : {}),
        deliveredBy: params.agentName || params.agentId,
        deliveredByUid: params.agentId,
        ...(snapRouteId ? { routeId: snapRouteId, routeCode: snapRouteCode } : {}),
        deliveredAt: nowIso,
        note:
          params.outcome === "delivered"
            ? "Delivered by delivery agent"
            : params.skipReason?.trim() || "Skipped by delivery agent",
      };

      const nextDeliveryDates = {
        ...(order.deliveryDates ?? {}),
        [params.date]: {
          ...(order.deliveryDates?.[params.date] ?? {}),
          [params.slot]: params.outcome === "skipped" ? 0 : quantity,
        },
      };
      const nextDeliveryStatus = {
        ...currentStatusMap,
        [params.date]: {
          ...currentDateStatuses,
          [params.slot]: nextSlotStatus,
        },
      };
      const nextDeliveredDates = {
        ...(order.deliveredDates ?? {}),
        [params.date]: {
          ...(order.deliveredDates?.[params.date] ?? {}),
          [params.slot]: params.outcome === "delivered",
        },
      };

      const interimOrder: Order = {
        ...order,
        deliveryDates: nextDeliveryDates,
        deliveryStatus: nextDeliveryStatus,
        deliveredDates: nextDeliveredDates,
      };

      const metrics = calculateDeliveredMetrics(interimOrder, nextDeliveryStatus);
      const isComplete =
        order.isRecurring &&
        isDeliveryPlanComplete(interimOrder, nextDeliveryStatus);
      const scheduledTotal =
        params.outcome === "skipped" && order.isRecurring
          ? calculateScheduledItemsTotal(interimOrder)
          : null;

      const nextOrder: Order = {
        ...interimOrder,
        deliveredQuantity: metrics.quantity,
        deliveredPrice: metrics.price,
        ...(scheduledTotal !== null
          ? {
              totalPrice: scheduledTotal,
              paymentDetails: {
                ...order.paymentDetails,
                userId: order.userId,
                id: order.paymentId,
                method: order.paymentDetails?.method ?? "cod",
                success: order.paymentDetails?.success ?? false,
                amount: scheduledTotal,
              },
            }
          : {}),
        // A skipped one-time order stays open: an admin restores, delivers or cancels it.
        ...(isComplete || (!order.isRecurring && params.outcome === "delivered")
          ? { status: "delivered", completedAt: nowIso }
          : {}),
        updatedAt: nowIso,
      };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(nextOrder, order.paymentId, scheduledTotal, undefined, { previous: order });
      } else {
        await orderRepository.saveOrder(nextOrder, { previous: order });
      }
      return nextOrder;
    });
    const updatedIds = updatedOrders.map((updated) => updated.id);

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: params.outcome,
      skipReason: params.skipReason,
    });

    const conflictIds = ids.filter((id) => !updatedIds.includes(id));
    if (conflictIds.length > 0 && params.outcome === "delivered") {
      void alertService.emit({
        type: "delivery.duplicate_attempt",
        severity: "info",
        title: `${conflictIds.length} duplicate/conflicting delivery attempt(s)`,
        body: `Slot ${params.date} (${params.slot}): orders ${conflictIds.slice(0, 5).join(", ")} were already updated or locked.`,
        dedupeKey: `delivery.duplicate:${params.date}:${params.slot}`,
      });
    }

    return {
      updatedIds,
      conflictIds,
    };
  },

  async restoreDeliveryBatch(params: {
    orderIds: string[];
    date: string;
    slot: DeliverySlot;
  }) {
    const ids = [...new Set(params.orderIds.filter(Boolean))].slice(
      0,
      MAX_BULK_DELIVERIES,
    );
    if (ids.length === 0) {
      return { updatedIds: [] as string[], conflictIds: [] as string[] };
    }

    const orders = await orderRepository.getByIds(ids);
    const nowIso = new Date().toISOString();
    const updatedOrders = await updateEachOrder(orders, async (order) => {
      if (order.status === "pending" || order.status === "cancelled" || order.billingClosedAt || order.paymentDetails?.success) return null;
      const currentStatus = order.deliveryStatus?.[params.date]?.[params.slot];
      if (currentStatus?.status !== "skipped") return null;
      // A delivery that was moved to another date is not restored here (it goes to conflictIds).
      if (currentStatus.movedTo) return null;

      const savedQuantity = Number(currentStatus.quantity ?? 0);
      const currentQuantity = Number(
        order.deliveryDates?.[params.date]?.[params.slot] ?? 0,
      );
      const quantity =
        savedQuantity > 0
          ? savedQuantity
          : currentQuantity > 0
            ? currentQuantity
            : parseQuantityToMl(order.orderItems?.[0]?.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) return null;

      const restoredStatus =
        order.activationDate &&
        isBeforeActivation(params.date, order.activationDate)
          ? ("not_activated" as const)
          : ("pending" as const);

      const nextDeliveryDates = {
        ...(order.deliveryDates ?? {}),
        [params.date]: {
          ...(order.deliveryDates?.[params.date] ?? {}),
          [params.slot]: quantity,
        },
      };
      const nextDeliveryStatus = {
        ...(order.deliveryStatus ?? {}),
        [params.date]: {
          ...(order.deliveryStatus?.[params.date] ?? {}),
          [params.slot]: {
            ...currentStatus,
            status: restoredStatus,
            quantity,
            deliveredBy: "N/A",
            deliveredAt: null,
            note: "N/A",
          },
        },
      };

      const interimOrder: Order = {
        ...order,
        deliveryDates: nextDeliveryDates,
        deliveryStatus: nextDeliveryStatus,
        cancelledDates: {
          ...(order.cancelledDates ?? {}),
          [params.date]: {
            ...(order.cancelledDates?.[params.date] ?? {}),
            [params.slot]: false,
          },
        },
        deliveredDates: {
          ...(order.deliveredDates ?? {}),
          [params.date]: {
            ...(order.deliveredDates?.[params.date] ?? {}),
            [params.slot]: false,
          },
        },
      };

      const scheduledTotal = order.isRecurring
        ? calculateScheduledItemsTotal(interimOrder)
        : null;

      const nextOrder: Order = {
        ...interimOrder,
        ...(scheduledTotal !== null
          ? {
              totalPrice: scheduledTotal,
              paymentDetails: {
                ...order.paymentDetails,
                userId: order.userId,
                id: order.paymentId,
                method: order.paymentDetails?.method ?? "cod",
                success: order.paymentDetails?.success ?? false,
                amount: scheduledTotal,
              },
            }
          : {}),
        ...(order.status === "delivered"
          ? { status: "in-progress", completedAt: null }
          : {}),
        updatedAt: nowIso,
      };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(nextOrder, order.paymentId, scheduledTotal, undefined, { previous: order });
      } else {
        await orderRepository.saveOrder(nextOrder, { previous: order });
      }
      return nextOrder;
    });
    const updatedIds = updatedOrders.map((updated) => updated.id);

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: "restored",
    });

    const conflictIds = ids.filter((id) => !updatedIds.includes(id));

    return {
      updatedIds,
      conflictIds,
    };
  },

  async undoDeliveredBatch(params: {
    orderIds: string[];
    date: string;
    slot: DeliverySlot;
  }) {
    const ids = [...new Set(params.orderIds.filter(Boolean))].slice(
      0,
      MAX_BULK_DELIVERIES,
    );
    if (ids.length === 0) {
      return { updatedIds: [] as string[], conflictIds: [] as string[] };
    }

    const orders = await orderRepository.getByIds(ids);
    const nowIso = new Date().toISOString();
    const updatedOrders = await updateEachOrder(orders, async (order) => {
      if (order.billingClosedAt || order.paymentDetails?.success || getDeliveryOutcome(order, params.date, params.slot) !== "delivered") {
        return null;
      }

      const currentStatus = order.deliveryStatus?.[params.date]?.[params.slot];
      const scheduledQuantity = Number(
        order.deliveryDates?.[params.date]?.[params.slot] ?? 0,
      );
      const savedQuantity = Number(currentStatus?.quantity ?? 0);
      const quantity =
        savedQuantity > 0
          ? savedQuantity
          : scheduledQuantity > 0
            ? scheduledQuantity
            : parseQuantityToMl(order.orderItems?.[0]?.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) return null;

      const nextDeliveryDates = {
        ...(order.deliveryDates ?? {}),
        [params.date]: {
          ...(order.deliveryDates?.[params.date] ?? {}),
          [params.slot]: quantity,
        },
      };
      const nextDeliveryStatus = {
        ...(order.deliveryStatus ?? {}),
        [params.date]: {
          ...(order.deliveryStatus?.[params.date] ?? {}),
          [params.slot]: {
            ...currentStatus,
            status: "pending" as const,
            quantity,
            deliveredBy: "N/A",
            deliveredAt: null,
            note: "N/A",
          },
        },
      };

      const interimOrder: Order = {
        ...order,
        deliveryDates: nextDeliveryDates,
        deliveryStatus: nextDeliveryStatus,
        deliveredDates: {
          ...(order.deliveredDates ?? {}),
          [params.date]: {
            ...(order.deliveredDates?.[params.date] ?? {}),
            [params.slot]: false,
          },
        },
      };

      const metrics = calculateDeliveredMetrics(interimOrder, nextDeliveryStatus);
      const isComplete = isDeliveryPlanComplete(interimOrder, nextDeliveryStatus);

      const nextOrder: Order = {
        ...interimOrder,
        deliveredQuantity: metrics.quantity,
        deliveredPrice: metrics.price,
        ...(!isComplete ? { status: "in-progress", completedAt: null } : {}),
        updatedAt: nowIso,
      };

      await orderRepository.saveOrder(nextOrder, { previous: order });
      return nextOrder;
    });
    const updatedIds = updatedOrders.map((updated) => updated.id);

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: "delivery-corrected",
    });

    const conflictIds = ids.filter((id) => !updatedIds.includes(id));

    return {
      updatedIds,
      conflictIds,
    };
  },
};
