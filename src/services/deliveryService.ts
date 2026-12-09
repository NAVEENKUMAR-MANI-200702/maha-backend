import dayjs from "dayjs";
import { TABLE_NAME } from "../config/dynamodb";
import {
  DeliveryOutcome,
  DeliverySlot,
  DeliveryStatusValue,
  Order,
} from "../models/domain";
import { isEligibleScheduleRecord, orderKeys, scheduleKeys } from "../models/dynamoKeys";
import { transactWrite } from "../repositories/baseRepository";
import { deliveryRepository } from "../repositories/deliveryRepository";
import { orderRepository } from "../repositories/orderRepository";
import { userRepository } from "../repositories/userRepository";
import {
  calculateDeliveredMetrics,
  calculateScheduledItemsTotal,
  isDeliveryPlanComplete,
  parseQuantityToMl,
} from "../utils/pricing";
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
              idx === 0 && qty > 0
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

    return {
      items: ordered,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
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
    const nowIso = new Date().toISOString();
    const updatedOrders: Order[] = [];
    const updatedIds: string[] = [];

    for (const order of orders) {
      if (getDeliveryOutcome(order, params.date, params.slot) !== "pending") {
        continue;
      }
      const quantity = getScheduledQuantity(order, params.date, params.slot);
      if (quantity <= 0) continue;

      const currentStatusMap = order.deliveryStatus ?? {};
      const currentDateStatuses = currentStatusMap[params.date] ?? {};
      const previousStatus = currentDateStatuses[params.slot];

      const nextSlotStatus: DeliveryStatusValue = {
        status: params.outcome,
        quantity: previousStatus?.quantity ?? quantity,
        ...(previousStatus?.quantityKey
          ? { quantityKey: previousStatus.quantityKey }
          : {}),
        ...(previousStatus?.unitPrice !== undefined
          ? { unitPrice: previousStatus.unitPrice }
          : {}),
        deliveredBy: params.agentName || params.agentId,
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
        ...(isComplete || !order.isRecurring
          ? { status: "delivered", completedAt: nowIso }
          : {}),
        updatedAt: nowIso,
      };

      const transactItems: any[] = [
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...nextOrder,
              ...orderKeys(
                nextOrder.id,
                nextOrder.userId,
                nextOrder.status,
                nextOrder.orderDate,
              ),
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              orderId: nextOrder.id,
              userId: nextOrder.userId,
              date: params.date,
              slot: params.slot,
              slotStatus: params.outcome,
              quantity: nextSlotStatus.quantity ?? quantity,
              addressIsApproved: nextOrder.address?.isApproved ?? "approved",
              orderStatus: nextOrder.status,
              updatedAt: nowIso,
              ...scheduleKeys(
                params.date,
                params.slot,
                nextOrder.id,
                params.outcome,
              ),
            },
          },
        },
      ];

      if (scheduledTotal !== null && order.paymentId) {
        transactItems.push({
          Update: {
            TableName: TABLE_NAME,
            Key: { PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" },
            UpdateExpression: "SET amount = :amount",
            ExpressionAttributeValues: { ":amount": scheduledTotal },
          },
        });
      }

      await transactWrite(transactItems);
      updatedOrders.push(nextOrder);
      updatedIds.push(nextOrder.id);
    }

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: params.outcome,
      skipReason: params.skipReason,
    });

    return {
      updatedIds,
      conflictIds: ids.filter((id) => !updatedIds.includes(id)),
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
    const updatedOrders: Order[] = [];
    const updatedIds: string[] = [];

    for (const order of orders) {
      const currentStatus = order.deliveryStatus?.[params.date]?.[params.slot];
      if (currentStatus?.status !== "skipped") continue;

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
      if (!Number.isFinite(quantity) || quantity <= 0) continue;

      const restoredStatus =
        order.activationDate &&
        dayjs(params.date).isBefore(dayjs(order.activationDate), "day")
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

      const transactItems: any[] = [
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...nextOrder,
              ...orderKeys(
                nextOrder.id,
                nextOrder.userId,
                nextOrder.status,
                nextOrder.orderDate,
              ),
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              orderId: nextOrder.id,
              userId: nextOrder.userId,
              date: params.date,
              slot: params.slot,
              slotStatus: restoredStatus,
              quantity,
              addressIsApproved: nextOrder.address?.isApproved ?? "approved",
              orderStatus: nextOrder.status,
              updatedAt: nowIso,
              ...scheduleKeys(
                params.date,
                params.slot,
                nextOrder.id,
                restoredStatus,
              ),
            },
          },
        },
      ];

      if (scheduledTotal !== null && order.paymentId) {
        transactItems.push({
          Update: {
            TableName: TABLE_NAME,
            Key: { PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" },
            UpdateExpression: "SET amount = :amount",
            ExpressionAttributeValues: { ":amount": scheduledTotal },
          },
        });
      }

      await transactWrite(transactItems);
      updatedOrders.push(nextOrder);
      updatedIds.push(nextOrder.id);
    }

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: "restored",
    });

    return {
      updatedIds,
      conflictIds: ids.filter((id) => !updatedIds.includes(id)),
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
    const updatedOrders: Order[] = [];
    const updatedIds: string[] = [];

    for (const order of orders) {
      if (getDeliveryOutcome(order, params.date, params.slot) !== "delivered") {
        continue;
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
      if (!Number.isFinite(quantity) || quantity <= 0) continue;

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

      await transactWrite([
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...nextOrder,
              ...orderKeys(
                nextOrder.id,
                nextOrder.userId,
                nextOrder.status,
                nextOrder.orderDate,
              ),
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              orderId: nextOrder.id,
              userId: nextOrder.userId,
              date: params.date,
              slot: params.slot,
              slotStatus: "pending",
              quantity,
              addressIsApproved: nextOrder.address?.isApproved ?? "approved",
              orderStatus: nextOrder.status,
              updatedAt: nowIso,
              ...scheduleKeys(params.date, params.slot, nextOrder.id, "pending"),
            },
          },
        },
      ]);

      updatedOrders.push(nextOrder);
      updatedIds.push(nextOrder.id);
    }

    await notifyDeliveryCustomers({
      orders: updatedOrders,
      date: params.date,
      slot: params.slot,
      outcome: "delivery-corrected",
    });

    return {
      updatedIds,
      conflictIds: ids.filter((id) => !updatedIds.includes(id)),
    };
  },
};
