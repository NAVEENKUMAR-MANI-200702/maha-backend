import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  DeliveryStatusValue,
  HubLocation,
  Order,
  OrderItem,
  OrderPricingSnapshot,
  Payment,
  Product,
  RoutineType,
  ScheduleFrequency,
  UserRole,
} from "../models/domain";
import { configRepository } from "../repositories/configRepository";
import { deliveryRepository } from "../repositories/deliveryRepository";
import { orderRepository, withOrderRetry } from "../repositories/orderRepository";
import { productRepository } from "../repositories/productRepository";
import { userRepository } from "../repositories/userRepository";
import {
  buildBasePriceSnapshot,
  buildDefaultSlotStatus,
  buildQuantityPriceSnapshot,
  calculateDeliveredMetrics,
  calculateScheduledItemsTotal,
  generateAvailableDates,
  isDeliveryPlanComplete,
  parseQuantityToMl,
  resolveProductQuantityPrice,
} from "../utils/pricing";
import {
  buildSchedule,
  businessToday,
  isBeforeActivation,
  istDayEndMs,
  istDayStartMs,
} from "../utils/schedule";
import { notificationService } from "./notificationService";
import {
  PRICE_CHANGED_MESSAGE,
  getDeliveryDistance,
  priceOrder,
  snapshotCenter,
} from "./pricingService";

const roundMoney = (value: number) => Math.round(value * 100) / 100;
const TOTAL_TOLERANCE = 0.01;

/** Whole number above 0, else null. An empty text is not 0 and not valid. */
function parseItemCount(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  const count = Number(value);
  return Number.isInteger(count) && count > 0 ? count : null;
}

function assertOrderAccess(
  order: Order,
  requesterUid: string,
  requesterRole: UserRole,
) {
  if (requesterRole !== "admin" && order.userId !== requesterUid) {
    throw new AppError("Insufficient permissions", 403, "FORBIDDEN");
  }
}

export const orderService = {
  async listMyOrders(uid: string, limit = 20, cursor?: string | null) {
    return orderRepository.listByUserPaginated(uid, limit, cursor);
  },

  async listAllOrdersForUser(uid: string): Promise<Order[]> {
    return orderRepository.listAllByUser(uid);
  },

  async listAllOrders(): Promise<Order[]> {
    return orderRepository.listAll();
  },

  async listPendingApprovals(): Promise<Order[]> {
    const pendingOrders = await orderRepository.listByStatus("pending");
    return pendingOrders.filter(
      (order) =>
        order.address?.isApproved === "pending" && order.status === "pending",
    );
  },

  async getOrderById(
    orderId: string,
    requesterUid: string,
    requesterRole: UserRole,
  ): Promise<Order> {
    const order = await orderRepository.getById(orderId);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }
    if (
      requesterRole !== "admin" &&
      requesterRole !== "delivery-agent" &&
      order.userId !== requesterUid
    ) {
      throw new AppError("Insufficient permissions", 403, "FORBIDDEN");
    }
    return order;
  },

  async placeOneTimeOrder(
    uid: string,
    payload: {
      orderItems: OrderItem[];
      totalPrice: number;
      activationDate: number | null;
      address: Order["address"];
      paymentDetails: Omit<Payment, "id" | "paidAt">;
    },
  ): Promise<Order> {
    // Address, approval and prices come from the database, never from the request.
    const counts = payload.orderItems.map((item) => parseItemCount(item.quantity));
    if (counts.some((count) => count === null)) {
      throw new AppError(
        "Quantity must be a whole number above 0",
        400,
        "INVALID_QUANTITY",
      );
    }
    const priced = await priceOrder(uid, payload.address.id, payload.orderItems);
    const address = priced.address;

    const orderItems: OrderItem[] = priced.items.map((item, index) => {
      const count = counts[index] as number;
      return {
        ...item,
        quantity: count,
        totalPrice: roundMoney(item.price * count),
      };
    });
    const serverTotal = roundMoney(
      orderItems.reduce((sum, item) => sum + item.totalPrice, 0),
    );
    if (
      orderItems.some(
        (item, index) =>
          Math.abs(item.price - Number(payload.orderItems[index].price)) >
          TOTAL_TOLERANCE,
      ) ||
      Math.abs(serverTotal - payload.totalPrice) > TOTAL_TOLERANCE
    ) {
      throw new AppError(PRICE_CHANGED_MESSAGE, 409, "PRICE_CHANGED", {
        totalPrice: serverTotal,
      });
    }

    const orderId = randomUUID();
    const paymentId = randomUUID();
    const nowIso = new Date().toISOString();

    const payment: Payment = {
      ...payload.paymentDetails,
      id: paymentId,
      userId: uid,
      amount: serverTotal,
      paidAt: null,
      success: false,
      createdAt: nowIso,
    };

    const order: Order = {
      id: orderId,
      userId: uid,
      orderItems,
      totalPrice: serverTotal,
      deliveredQuantity: 0,
      deliveredPrice: 0,
      orderDate: nowIso,
      status: address.isApproved === "approved" ? "in-progress" : "pending",
      requestedStartDate: payload.activationDate ?? null,
      activationDate:
        address.isApproved === "approved" ? payload.activationDate : null,
      // Prices of a one-time order are on its items (two products can share a size name).
      pricingSnapshot: {
        distanceKm: priced.distanceKm,
        quantityPrices: {},
        highestPriceKm: priced.center.highestPriceKm ?? null,
        center: snapshotCenter(priced.center),
      },
      isRecurring: false,
      recurrenceType: "none",
      completedAt: null,
      assignedTo: null,
      deliveredBy: null,
      address,
      paymentId,
      paymentDetails: payment,
    };

    await orderRepository.saveOrderAndPayment(order, payment);

    // Fire-and-forget notifications (failures do not roll back saved order)
    try {
      const customer = await userRepository.getProfileById(uid);
      const userName = customer?.name ?? "User";
      const itemCount = order.orderItems.reduce(
        (acc, cur) => acc + Number(cur.quantity ?? 0),
        0,
      );
      await notificationService.notifyAdmins({
        title: `${userName} - New Order`,
        body: `${userName} placed an order with ${itemCount} item${itemCount === 1 ? "" : "s"}. Order ID: ${orderId}`,
        type: "new_order",
        orderId,
      });
      await notificationService.notifyUser({
        userId: uid,
        userToken: customer?.notificationToken,
        title: "Order Placed ✅",
        body: `Your order (ID: ${orderId}) with ${itemCount} item${itemCount === 1 ? "" : "s"} has been placed and is now ${order.status}. Thank you for choosing Mahaas!`,
        type: "order_placed",
        orderId,
        persistInApp: false,
      });
    } catch (error) {
      console.warn("Order saved, but notifications failed:", error);
    }

    return order;
  },

  async placeRecurringOrder(
    uid: string,
    payload: {
      orderItems: OrderItem[];
      totalPrice: number;
      recurrenceType: Order["recurrenceType"];
      quantity?: string;
      routineType?: RoutineType;
      activationDate: number | null;
      endDate?: number | null;
      durationDays?: number;
      address: Order["address"];
      paymentDetails: Omit<Payment, "id" | "paidAt">;
      pricingSnapshot?: OrderPricingSnapshot;
      schedule?: {
        startDate: string;
        frequency: ScheduleFrequency;
        weekdays?: number[];
        dates?: string[];
      };
    },
  ): Promise<Order> {
    // Address, approval, size and prices come from the database, never from the request.
    if (payload.orderItems.length !== 1) {
      throw new AppError(
        "A subscription needs exactly one item",
        400,
        "INVALID_QUANTITY",
      );
    }
    const sentItem = payload.orderItems[0];
    const priced = await priceOrder(uid, payload.address.id, [
      {
        ...sentItem,
        quantityKey: sentItem.quantityKey ?? String(sentItem.quantity),
      },
    ]);
    const address = priced.address;
    const pricedItem = priced.items[0];
    const unitPrice = pricedItem.price;
    const quantityKey = pricedItem.quantityKey as string;
    if (Math.abs(unitPrice - Number(sentItem.price)) > TOTAL_TOLERANCE) {
      throw new AppError(PRICE_CHANGED_MESSAGE, 409, "PRICE_CHANGED");
    }

    // With a schedule the server derives the dates (IST) and ignores the
    // client activationDate/endDate/durationDays.
    const built = payload.schedule
      ? buildSchedule(payload.schedule, businessToday())
      : null;
    if (built && !built.ok) {
      throw new AppError("Invalid delivery schedule", 400, "INVALID_SCHEDULE", {
        reason: built.error,
        ...(built.date ? { date: built.date } : {}),
      });
    }
    const generated = built?.ok ? built : null;
    const scheduledStartMs = generated
      ? istDayStartMs(generated.startDate)
      : null;

    const orderId = randomUUID();
    const paymentId = randomUUID();
    const nowIso = new Date().toISOString();

    // The size sent as quantityKey decides the slot volume; the sent quantity text is not used.
    const orderItems: OrderItem[] = [{ ...pricedItem, quantity: quantityKey }];

    const productName = orderItems[0]?.productName ?? "Subscription";
    const tomorrow = dayjs().add(1, "day");
    const durationDays = generated
      ? generated.periodDays
      : (payload.durationDays ?? 1);
    const activationInput = scheduledStartMs ?? payload.activationDate;
    const endDate = generated
      ? istDayEndMs(generated.endDate)
      : (payload.endDate ??
      (payload.activationDate !== null
        ? dayjs(payload.activationDate)
            .add(durationDays - 1, "day")
            .valueOf()
        : address.isApproved === "approved"
          ? tomorrow.add(durationDays - 1, "day").valueOf()
          : null));

    const initialQuantityKey = quantityKey;

    const highestPriceKm = priced.center.highestPriceKm ?? null;
    const snapshotProduct = priced.products.get(sentItem.productId) as Product;
    const basePrices = buildBasePriceSnapshot(
      snapshotProduct,
      priced.distanceKm,
      highestPriceKm,
    );
    const pricingSnapshot: OrderPricingSnapshot = {
      distanceKm: priced.distanceKm,
      quantityPrices: buildQuantityPriceSnapshot(
        snapshotProduct,
        priced.distanceKm,
        highestPriceKm,
      ),
      ...(Object.keys(basePrices).length > 0 ? { basePrices } : {}),
      highestPriceKm,
      center: snapshotCenter(priced.center),
    };

    const payment: Payment = {
      ...payload.paymentDetails,
      id: paymentId,
      userId: uid,
      paidAt: null,
      success: false,
      createdAt: nowIso,
    };

    const order: Order = {
      id: orderId,
      userId: uid,
      orderItems,
      pricingSnapshot,
      totalPrice: payload.totalPrice,
      deliveredQuantity: 0,
      deliveredPrice: 0,
      durationDays,
      orderDate: nowIso,
      status: address.isApproved === "approved" ? "in-progress" : "pending",
      activationDate:
        address.isApproved === "approved"
          ? (activationInput ?? tomorrow.valueOf())
          : null,
      endDate,
      requestedStartDate: activationInput ?? null,
      isRecurring: true,
      recurrenceType: generated
        ? (`${durationDays}days` as Order["recurrenceType"])
        : payload.recurrenceType,
      quantity: quantityKey,
      routineType: payload.routineType,
      completedAt: null,
      assignedTo: null,
      deliveredBy: null,
      address,
      paymentId,
      paymentDetails: payment,
      ...(generated
        ? {
            schedule: {
              frequency: payload.schedule!.frequency,
              ...(payload.schedule!.frequency === "weekdays"
                ? {
                    weekdays: [...new Set(payload.schedule!.weekdays ?? [])].sort(
                      (a, b) => a - b,
                    ),
                  }
                : {}),
              startDate: generated.startDate,
              endDate: generated.endDate,
            },
            scheduleVersion: 0,
          }
        : {}),
    };

    const requestedStartDate =
      order.requestedStartDate ?? order.activationDate ?? null;
    const startMs =
      order.activationDate ?? requestedStartDate ?? tomorrow.valueOf();

    if (durationDays > 0) {
      const totalDays = generated
        ? generated.dates.map((value) => ({ value }))
        : generateAvailableDates(startMs, durationDays);
      const qty = parseQuantityToMl(order.orderItems?.[0]?.quantity);
      const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
      const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
      const initialUnitPrice = unitPrice;

      for (const day of totalDays) {
        const entry: { morning?: number; evening?: number } = {};
        const statusEntry: {
          morning?: DeliveryStatusValue;
          evening?: DeliveryStatusValue;
        } = {};
        if (order.routineType === "morning" || order.routineType === "both") {
          entry.morning = qty;
          statusEntry.morning = buildDefaultSlotStatus(
            qty,
            initialQuantityKey || undefined,
            initialUnitPrice,
          );
        }
        if (order.routineType === "evening" || order.routineType === "both") {
          entry.evening = qty;
          statusEntry.evening = buildDefaultSlotStatus(
            qty,
            initialQuantityKey || undefined,
            initialUnitPrice,
          );
        }
        if (Object.keys(entry).length > 0) {
          deliveryDates[day.value] = entry;
          deliveryStatus[day.value] = statusEntry;
        }
      }

      order.deliveryDates = deliveryDates;
      order.deliveryStatus = deliveryStatus;
    }

    const serverTotal = calculateScheduledItemsTotal(order);
    if (serverTotal === null) {
      throw new AppError("Invalid delivery schedule", 400, "INVALID_SCHEDULE", {
        reason: "EMPTY_SCHEDULE",
      });
    }
    if (Math.abs(serverTotal - payload.totalPrice) > TOTAL_TOLERANCE) {
      throw new AppError(
        "Schedule changed, please review again",
        409,
        "SCHEDULE_CHANGED",
        { totalPrice: serverTotal },
      );
    }
    order.totalPrice = serverTotal;
    order.orderItems = order.orderItems.map((item, index) =>
      index === 0 ? { ...item, totalPrice: serverTotal } : item,
    );
    payment.amount = serverTotal;

    await orderRepository.saveOrderAndPayment(order, payment);
    await deliveryRepository.syncOrderSchedule(order);

    try {
      const customer = await userRepository.getProfileById(uid);
      const userName = customer?.name ?? "User";
      const routineDisplay =
        order.routineType === "both"
          ? "morning & evening"
          : (order.routineType ?? "selected times");
      const startDateDisplay = order.activationDate
        ? dayjs(order.activationDate).format("DD MMM YYYY")
        : tomorrow.format("DD MMM YYYY");

      await notificationService.notifyAdmins({
        title: `${userName} - New Subscription`,
        body: `${userName} created a ${productName} new subscription. Order ID: ${orderId}`,
        type: "new_subscription",
        orderId,
      });

      await notificationService.notifyUser({
        userId: uid,
        userToken: customer?.notificationToken,
        title: "Subscription Scheduled 🔁",
        body:
          order.address.isApproved === "approved"
            ? `Your ${productName} subscription is set to start on ${startDateDisplay} for ${routineDisplay}. We'll notify you on each delivery.`
            : `Your ${productName} subscription is under review. We'll notify you once it's approved.`,
        type: "subscription_scheduled",
        orderId,
        persistInApp: false,
      });
    } catch (error) {
      console.warn("Subscription saved, but notifications failed:", error);
    }

    return order;
  },

  async markAsDelivered(params: {
    orderId: string;
    delivererId: string;
    routineType: RoutineType;
    dateString: string;
  }): Promise<{ order: Order; message: string }> {
    const { order, updatedOrder, isFinalDelivery, formattedDate } = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }

      const formattedDate = dayjs(params.dateString).format("YYYY-MM-DD");
      const deliveredAtIso = dayjs(params.dateString).isValid()
        ? dayjs(params.dateString).toISOString()
        : new Date().toISOString();

      const nextDeliveryStatus: NonNullable<Order["deliveryStatus"]> = {
        ...(order.deliveryStatus ?? {}),
        [formattedDate]: {
          ...(order.deliveryStatus?.[formattedDate] ?? {}),
          ...(params.routineType === "morning" || params.routineType === "both"
            ? {
                morning: {
                  ...(order.deliveryStatus?.[formattedDate]?.morning ?? {}),
                  status: "delivered",
                  deliveredBy: params.delivererId,
                  deliveredAt: deliveredAtIso,
                  note: "delivered",
                },
              }
            : {}),
          ...(params.routineType === "evening" || params.routineType === "both"
            ? {
                evening: {
                  ...(order.deliveryStatus?.[formattedDate]?.evening ?? {}),
                  status: "delivered",
                  deliveredBy: params.delivererId,
                  deliveredAt: deliveredAtIso,
                  note: "delivered",
                },
              }
            : {}),
        },
      };

      const isFinalDelivery = order.isRecurring
        ? isDeliveryPlanComplete(order, nextDeliveryStatus)
        : true;
      const deliveredMetrics = order.isRecurring
        ? calculateDeliveredMetrics(order, nextDeliveryStatus)
        : { quantity: order.deliveredQuantity ?? 0, price: order.totalPrice };

      const nextDeliveredDates = {
        ...(order.deliveredDates ?? {}),
        ...(order.isRecurring
          ? {
              [formattedDate]: {
                ...(order.deliveredDates?.[formattedDate] ?? {}),
                ...(params.routineType === "morning" ||
                params.routineType === "both"
                  ? { morning: true }
                  : {}),
                ...(params.routineType === "evening" ||
                params.routineType === "both"
                  ? { evening: true }
                  : {}),
              },
            }
          : {}),
      };

      const updatedOrder: Order = {
        ...order,
        deliveredBy: params.delivererId,
        deliveryStatus: nextDeliveryStatus,
        deliveredDates: nextDeliveredDates,
        deliveredQuantity: deliveredMetrics.quantity,
        deliveredPrice: deliveredMetrics.price,
        ...(isFinalDelivery
          ? { status: "delivered", completedAt: deliveredAtIso }
          : {}),
        updatedAt: new Date().toISOString(),
      };

      await orderRepository.saveOrder(updatedOrder, { previous: order });

      return { order, updatedOrder, isFinalDelivery, formattedDate };
    });

    const customer = await userRepository.getProfileById(order.userId);
    let message = "Non-recurring order marked completely!";
    if (order.isRecurring) {
      if (isFinalDelivery) {
        message = "Recurring order marked completely!";
        await notificationService.notifyUser({
          userId: order.userId,
          userToken: customer?.notificationToken,
          title: "Order Completed",
          body: `Your subscription (Order ID: ${order.id}) scheduled for ${dayjs(formattedDate).format("DD MMM YYYY")} ${params.routineType === "both" ? "(morning & evening)" : params.routineType} has been delivered. Thank you for choosing Mahaas!`,
          type: "order_completed",
          orderId: order.id,
          persistInApp: false,
        });
      } else {
        message = "Recurring order marked as delivered for today!";
        await notificationService.notifyUser({
          userId: order.userId,
          userToken: customer?.notificationToken,
          title: "Delivery Update",
          body: `Your daily order (Order ID: ${order.id}) has been delivered for ${dayjs(formattedDate).format("DD MMM YYYY")} ${params.routineType}.`,
          type: "delivery_update",
          orderId: order.id,
          persistInApp: false,
        });
      }
    }

    return { order: updatedOrder, message };
  },

  async skipDeliverySlot(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    routineType: RoutineType;
    selectedDate: string;
  }): Promise<{ order: Order; changed: boolean; message: string }> {
    const formattedDate = dayjs(params.selectedDate).format("YYYY-MM-DD");
    const saved = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      assertOrderAccess(order, params.requesterUid, params.requesterRole);

      const dayEntry = order.deliveryDates?.[formattedDate];
      const alreadyCancelled =
        dayEntry !== undefined &&
        ((params.routineType === "both" &&
          dayEntry.morning === 0 &&
          dayEntry.evening === 0) ||
          (params.routineType === "morning" && dayEntry.morning === 0) ||
          (params.routineType === "evening" && dayEntry.evening === 0));

      if (alreadyCancelled) {
        return {
          kind: "unchanged" as const,
          result: {
            order,
            changed: false,
            message: "Tomorrow’s delivery is already cancelled.",
          },
        };
      }

      const updatedDeliveryDates = Object.fromEntries(
        Object.entries(order.deliveryDates ?? {}).map(([date, slots]) => [
          date,
          { ...slots },
        ]),
      ) as NonNullable<Order["deliveryDates"]>;
      const updatedDeliveryStatus = Object.fromEntries(
        Object.entries(order.deliveryStatus ?? {}).map(([date, slots]) => [
          date,
          { ...slots },
        ]),
      ) as NonNullable<Order["deliveryStatus"]>;

      const currentDelivery = updatedDeliveryDates[formattedDate] ?? {};
      const currentStatuses = updatedDeliveryStatus[formattedDate] ?? {};
      updatedDeliveryDates[formattedDate] = { ...currentDelivery };
      updatedDeliveryStatus[formattedDate] = { ...currentStatuses };

      const skippedSlots: string[] = [];
      const skipSlot = (slot: "morning" | "evening") => {
        const quantity = Number(currentDelivery[slot] ?? 0);
        const statusEntry = currentStatuses[slot];
        if (
          quantity <= 0 ||
          statusEntry?.status === "skipped" ||
          statusEntry?.status === "delivered"
        ) {
          return;
        }
        updatedDeliveryDates[formattedDate][slot] = 0;
        updatedDeliveryStatus[formattedDate][slot] = {
          ...statusEntry,
          status: "skipped",
          quantity,
          deliveredBy: "N/A",
          deliveredAt: null,
          note: "skipped",
        };
        skippedSlots.push(`${formattedDate} ${slot}`);
      };

      if (params.routineType === "morning" || params.routineType === "both") {
        skipSlot("morning");
      }
      if (params.routineType === "evening" || params.routineType === "both") {
        skipSlot("evening");
      }

      if (skippedSlots.length === 0) {
        return {
          kind: "unchanged" as const,
          result: {
            order,
            changed: false,
            message: "No scheduled delivery is available to skip.",
          },
        };
      }

      const interimOrder: Order = {
        ...order,
        deliveryDates: updatedDeliveryDates,
        deliveryStatus: updatedDeliveryStatus,
      };
      const scheduledTotal = order.isRecurring
        ? calculateScheduledItemsTotal(interimOrder)
        : null;

      const updatedOrder: Order = {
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
              orderItems: order.orderItems.map((item, index) =>
                index === 0 ? { ...item, totalPrice: scheduledTotal } : item,
              ),
            }
          : {}),
        updatedAt: new Date().toISOString(),
      };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(
          updatedOrder,
          order.paymentId,
          scheduledTotal,
          undefined,
          { previous: order },
        );
      } else {
        await orderRepository.saveOrder(updatedOrder, { previous: order });
      }

      return { kind: "saved" as const, order, updatedOrder, skippedSlots };
    });
    if (saved.kind === "unchanged") return saved.result;
    const { order, updatedOrder, skippedSlots } = saved;

    try {
      const customer = await userRepository.getProfileById(order.userId);
      const userName = customer?.name ?? "User";
      const productNames = order.orderItems
        .map((item) => item.productName ?? item.productId)
        .join(", ");
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Skipped`,
        body: `${userName} skipped ${productNames} ${skippedSlots.join(", ")}.`,
        type: "delivery_skipped",
        orderId: order.id,
      });
    } catch (error) {
      console.warn("Skip saved, but admin notification failed:", error);
    }

    return {
      order: updatedOrder,
      changed: true,
      message: "Tomorrow’s delivery cancelled.",
    };
  },

  async restoreDeliverySlot(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    routineType: RoutineType;
    selectedDate: string;
  }): Promise<{ order: Order; changed: boolean; message: string }> {
    const formattedDate = dayjs(params.selectedDate).format("YYYY-MM-DD");
    const saved = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      assertOrderAccess(order, params.requesterUid, params.requesterRole);

      const updatedDeliveryDates = Object.fromEntries(
        Object.entries(order.deliveryDates ?? {}).map(([date, slots]) => [
          date,
          { ...slots },
        ]),
      ) as NonNullable<Order["deliveryDates"]>;
      const updatedDeliveryStatus = Object.fromEntries(
        Object.entries(order.deliveryStatus ?? {}).map(([date, slots]) => [
          date,
          { ...slots },
        ]),
      ) as NonNullable<Order["deliveryStatus"]>;

      const currentDelivery = updatedDeliveryDates[formattedDate] ?? {};
      const currentStatuses = updatedDeliveryStatus[formattedDate] ?? {};
      updatedDeliveryDates[formattedDate] = { ...currentDelivery };
      updatedDeliveryStatus[formattedDate] = { ...currentStatuses };

      const restoredSlots: string[] = [];
      const restoreSlot = (slot: "morning" | "evening") => {
        const statusEntry = currentStatuses[slot];
        const isLegacySkipped =
          statusEntry?.status === undefined && currentDelivery[slot] === 0;
        if (statusEntry?.status !== "skipped" && !isLegacySkipped) return;

        const savedQuantity = Number(statusEntry?.quantity ?? 0);
        const currentQty = Number(currentDelivery[slot] ?? 0);
        const quantity =
          savedQuantity > 0
            ? savedQuantity
            : currentQty > 0
              ? currentQty
              : parseQuantityToMl(order.orderItems?.[0]?.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) return;

        const restoredStatus =
          order.activationDate !== null &&
          isBeforeActivation(formattedDate, order.activationDate)
            ? ("not_activated" as const)
            : ("pending" as const);

        updatedDeliveryDates[formattedDate][slot] = quantity;
        updatedDeliveryStatus[formattedDate][slot] = {
          ...statusEntry,
          status: restoredStatus,
          quantity,
          deliveredBy: "N/A",
          deliveredAt: null,
          note: "N/A",
        };
        restoredSlots.push(`${formattedDate} ${slot}`);
      };

      if (params.routineType === "morning" || params.routineType === "both") {
        restoreSlot("morning");
      }
      if (params.routineType === "evening" || params.routineType === "both") {
        restoreSlot("evening");
      }

      if (restoredSlots.length === 0) {
        return {
          kind: "unchanged" as const,
          result: {
            order,
            changed: false,
            message: "No skipped delivery is available to restore.",
          },
        };
      }

      const interimOrder: Order = {
        ...order,
        deliveryDates: updatedDeliveryDates,
        deliveryStatus: updatedDeliveryStatus,
      };
      const scheduledTotal = order.isRecurring
        ? calculateScheduledItemsTotal(interimOrder)
        : null;

      const updatedOrder: Order = {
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
              orderItems: order.orderItems.map((item, index) =>
                index === 0 ? { ...item, totalPrice: scheduledTotal } : item,
              ),
            }
          : {}),
        updatedAt: new Date().toISOString(),
      };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(
          updatedOrder,
          order.paymentId,
          scheduledTotal,
          undefined,
          { previous: order },
        );
      } else {
        await orderRepository.saveOrder(updatedOrder, { previous: order });
      }

      return { kind: "saved" as const, order, updatedOrder, restoredSlots };
    });
    if (saved.kind === "unchanged") return saved.result;
    const { order, updatedOrder, restoredSlots } = saved;

    try {
      const customer = await userRepository.getProfileById(order.userId);
      const userName = customer?.name ?? "User";
      const productNames = order.orderItems
        .map((item) => item.productName ?? item.productId)
        .join(", ");

      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Restored`,
        body: `${userName} restored ${productNames} ${restoredSlots.join(", ")}.`,
        type: "delivery_restored",
        orderId: order.id,
      });

      const routineDisplay =
        params.routineType === "both" ? "morning & evening" : params.routineType;
      await notificationService.notifyUser({
        userId: order.userId,
        userToken: customer?.notificationToken,
        title: "Delivery Restored ✅",
        body: `Your ${routineDisplay} delivery for ${formattedDate} has been restored.`,
        type: "delivery_restored",
        orderId: order.id,
        persistInApp: false,
      });
    } catch (error) {
      console.warn("Restore saved, but notifications failed:", error);
    }

    return {
      order: updatedOrder,
      changed: true,
      message: "Delivery restored successfully.",
    };
  },

  async updateOrderQuantity(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    selectedSlotModify: RoutineType;
    selectedDateModify: string;
    newQuantity: number | string;
  }): Promise<Order> {
    const { order, updatedOrder, changedSlots } = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      assertOrderAccess(order, params.requesterUid, params.requesterRole);

      const item = order.orderItems?.[0];
      const targetQuantityKey = String(
        params.newQuantity ?? item?.quantityKey ?? item?.quantity ?? "",
      );
      const quantityMl = parseQuantityToMl(targetQuantityKey);
      let updatedPricingSnapshot = order.pricingSnapshot;
      let targetUnitPrice =
        updatedPricingSnapshot?.quantityPrices?.[targetQuantityKey];

      const effectiveDate = dayjs(params.selectedDateModify).startOf("day");
      const slots =
        params.selectedSlotModify === "both"
          ? (["morning", "evening"] as const)
          : ([params.selectedSlotModify] as const);

      const eligibleSlots = Object.entries(order.deliveryDates ?? {}).flatMap(
        ([dateKey, delivery]) => {
          if (!dayjs(dateKey).startOf("day").isSame(effectiveDate, "day")) {
            return [];
          }
          return slots.filter((slot) => {
            if (delivery[slot] === undefined) return false;
            const status = order.deliveryStatus?.[dateKey]?.[slot]?.status;
            return (
              status !== "skipped" &&
              status !== "delivered" &&
              !(status === undefined && delivery[slot] === 0)
            );
          });
        },
      );

      if (eligibleSlots.length === 0) {
        throw new AppError(
          "No editable delivery slots were found for this date.",
          400,
          "NO_EDITABLE_SLOTS",
        );
      }

      const originalQuantityKey = String(item?.quantityKey ?? item?.quantity ?? "");
      if (
        targetUnitPrice === undefined &&
        targetQuantityKey === originalQuantityKey &&
        Number.isFinite(Number(item?.price))
      ) {
        targetUnitPrice = Number(item?.price ?? 0);
      }

      if (targetUnitPrice === undefined) {
        const productId = item?.productId;
        if (!productId) {
          throw new AppError(
            "The product for this subscription could not be found.",
            404,
            "PRODUCT_NOT_FOUND",
          );
        }

        const productData = await productRepository.getById(productId);
        if (!productData?.quantities?.[targetQuantityKey]) {
          throw new AppError(
            `The ${targetQuantityKey} size is no longer available for this product.`,
            400,
            "QUANTITY_UNAVAILABLE",
          );
        }

        // The stored distance is used when there is one. Otherwise it is worked out
        // from the address in the same place as for new orders.
        let pricingDistanceKm = updatedPricingSnapshot?.distanceKm ?? null;
        let currentCenter: HubLocation | null = null;
        if (pricingDistanceKm === null) {
          try {
            const located = await getDeliveryDistance(order.address);
            pricingDistanceKm = located.distanceKm;
            currentCenter = located.center;
          } catch (error) {
            if (error instanceof AppError && error.code === "ADDRESS_LOCATION_REQUIRED") {
              throw new AppError(
                "This older subscription has no saved delivery distance. Update its address location before changing quantity.",
                400,
                "MISSING_LOCATION",
              );
            }
            throw error;
          }
        } else {
          // A missing center must not break a size change when the distance is stored.
          currentCenter = await configRepository.getHubLocation();
        }
        const highestPriceKm = currentCenter?.highestPriceKm ?? null;

        const resolvedPrice = resolveProductQuantityPrice(
          productData,
          targetQuantityKey,
          pricingDistanceKm,
          highestPriceKm,
        );
        if (resolvedPrice.price === null) {
          throw new AppError(
            `No ${targetQuantityKey} price is configured for this delivery distance.`,
            400,
            "PRICE_NOT_CONFIGURED",
          );
        }

        const currentCatalogPrices = buildQuantityPriceSnapshot(
          productData,
          pricingDistanceKm,
          highestPriceKm,
        );
        const currentBasePrices = buildBasePriceSnapshot(
          productData,
          pricingDistanceKm,
          highestPriceKm,
        );
        const savedPrices = updatedPricingSnapshot?.quantityPrices ?? {};
        const originalPriceStored =
          Boolean(originalQuantityKey) && Number.isFinite(Number(item?.price));
        // A base price is written only for sizes priced now, never for a size whose price was already stored.
        const basePricesPricedNow = Object.fromEntries(
          Object.entries(currentBasePrices).filter(
            ([key]) =>
              !(key in savedPrices) && !(originalPriceStored && key === originalQuantityKey),
          ),
        );
        const mergedBasePrices = {
          ...(updatedPricingSnapshot?.basePrices ?? {}),
          ...basePricesPricedNow,
        };
        updatedPricingSnapshot = {
          ...updatedPricingSnapshot,
          distanceKm: pricingDistanceKm,
          quantityPrices: {
            ...currentCatalogPrices,
            ...savedPrices,
            ...(originalPriceStored
              ? { [originalQuantityKey]: Number(item?.price ?? 0) }
              : {}),
            [targetQuantityKey]: resolvedPrice.price,
          },
          ...(Object.keys(mergedBasePrices).length > 0
            ? { basePrices: mergedBasePrices }
            : {}),
          highestPriceKm: updatedPricingSnapshot?.highestPriceKm ?? highestPriceKm,
          ...(updatedPricingSnapshot?.center
            ? { center: updatedPricingSnapshot.center }
            : currentCenter
              ? { center: snapshotCenter(currentCenter) }
              : {}),
        };
        targetUnitPrice = resolvedPrice.price;
      }

      if (!Number.isFinite(targetUnitPrice) || quantityMl <= 0) {
        throw new AppError(
          "A valid quantity and price are required to update delivery.",
          400,
          "INVALID_QUANTITY",
        );
      }

      const updatedDeliveryDates = Object.fromEntries(
        Object.entries(order.deliveryDates ?? {}).map(([date, delivery]) => [
          date,
          { ...delivery },
        ]),
      ) as NonNullable<Order["deliveryDates"]>;
      const updatedDeliveryStatus = Object.fromEntries(
        Object.entries(order.deliveryStatus ?? {}).map(([date, statuses]) => [
          date,
          { ...statuses },
        ]),
      ) as NonNullable<Order["deliveryStatus"]>;

      const changedSlots: string[] = [];
      const nowIso = new Date().toISOString();

      for (const [dateKey, delivery] of Object.entries(order.deliveryDates ?? {})) {
        if (!dayjs(dateKey).startOf("day").isSame(effectiveDate, "day")) continue;

        for (const slot of slots) {
          if (delivery[slot] === undefined) continue;
          const statusEntry = order.deliveryStatus?.[dateKey]?.[slot];
          const status = statusEntry?.status;
          if (
            status === "skipped" ||
            status === "delivered" ||
            (status === undefined && delivery[slot] === 0)
          ) {
            continue;
          }

          const previousQuantity = delivery[slot] ?? 0;
          const previousQuantityKey = String(
            statusEntry?.quantityKey ??
              item?.quantityKey ??
              item?.quantity ??
              "",
          );
          const previousUnitPrice = Number(
            statusEntry?.unitPrice ??
              order.pricingSnapshot?.quantityPrices?.[previousQuantityKey] ??
              item?.price ??
              0,
          );
          const quantityChanged =
            previousQuantity !== quantityMl ||
            previousQuantityKey !== targetQuantityKey;

          if (quantityChanged) {
            updatedDeliveryDates[dateKey][slot] = quantityMl;
            changedSlots.push(`${dateKey} ${slot}`);
          }

          updatedDeliveryStatus[dateKey] ??= {};
          updatedDeliveryStatus[dateKey][slot] = {
            ...statusEntry,
            status: status ?? "pending",
            quantity: quantityMl,
            quantityKey: targetQuantityKey,
            unitPrice: targetUnitPrice,
            deliveredBy: statusEntry?.deliveredBy ?? "N/A",
            deliveredAt: statusEntry?.deliveredAt ?? null,
            note: statusEntry?.note ?? "N/A",
            ...(quantityChanged
              ? {
                  quantityChange: {
                    from: previousQuantity,
                    to: quantityMl,
                    fromQuantityKey: previousQuantityKey,
                    toQuantityKey: targetQuantityKey,
                    fromUnitPrice: previousUnitPrice,
                    toUnitPrice: targetUnitPrice,
                    changedAt: nowIso,
                    changedBy: params.requesterUid,
                  },
                }
              : {}),
          };
        }
      }

      const interimOrder: Order = {
        ...order,
        deliveryDates: updatedDeliveryDates,
        deliveryStatus: updatedDeliveryStatus,
        ...(updatedPricingSnapshot ? { pricingSnapshot: updatedPricingSnapshot } : {}),
      };

      const scheduledTotal = order.isRecurring
        ? calculateScheduledItemsTotal(interimOrder)
        : null;

      const updatedOrder: Order = {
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
              orderItems: order.orderItems.map((orderItem, index) =>
                index === 0 ? { ...orderItem, totalPrice: scheduledTotal } : orderItem,
              ),
            }
          : {}),
        updatedAt: nowIso,
      };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(
          updatedOrder,
          order.paymentId,
          scheduledTotal,
          undefined,
          { previous: order },
        );
      } else {
        await orderRepository.saveOrder(updatedOrder, { previous: order });
      }

      return { order, updatedOrder, changedSlots };
    });

    if (changedSlots.length > 0) {
      try {
        const customer = await userRepository.getProfileById(order.userId);
        const userName = customer?.name ?? "User";
        const productNames = order.orderItems
          .map((orderItem) => orderItem.productName ?? orderItem.productId)
          .join(", ");
        await notificationService.notifyAdmins({
          title: `${userName} Delivery Quantity Updated`,
          body: `A delivery quantity was changed for ${productNames} ${changedSlots.join(", ")} to ${params.newQuantity}.`,
          type: "delivery_quantity_updated",
          orderId: order.id,
        });
      } catch (error) {
        console.warn("Quantity saved, but notification failed:", error);
      }
    }

    return updatedOrder;
  },

  async cancelOrderCompletely(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
  }): Promise<Order> {
    const { order, updatedOrder } = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      assertOrderAccess(order, params.requesterUid, params.requesterRole);

      const nowIso = new Date().toISOString();
      const delivered = Number(order.deliveredPrice ?? 0);
      const deliveredTotal = Number.isFinite(delivered) ? Math.round(delivered * 100) / 100 : 0;
      const reduce = order.isRecurring;
      const paid = order.paymentDetails?.success === true;
      const closePayment = reduce && !paid && deliveredTotal <= 0;
      const paymentCancelledAt = closePayment
        ? (order.paymentDetails?.cancelledAt ?? nowIso)
        : undefined;
      const updatedOrder: Order = {
        ...order,
        ...(reduce
          ? {
              totalPrice: deliveredTotal,
              orderItems: order.orderItems.map((item, i) =>
                i === 0 ? { ...item, totalPrice: deliveredTotal } : item,
              ),
              ...(!paid && order.paymentDetails
                ? {
                    paymentDetails: {
                      ...order.paymentDetails,
                      amount: deliveredTotal,
                      ...(paymentCancelledAt ? { cancelledAt: paymentCancelledAt } : {}),
                    },
                  }
                : {}),
            }
          : {}),
        status: "cancelled",
        cancelledAt: nowIso,
        cancelledBy: params.requesterRole === "admin" ? "admin" : "user",
        updatedAt: nowIso,
      };

      if (reduce && !paid && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(
          updatedOrder,
          order.paymentId,
          deliveredTotal,
          paymentCancelledAt,
          { previous: order },
        );
      } else {
        await orderRepository.saveOrder(updatedOrder, { previous: order });
      }

      return { order, updatedOrder };
    });

    try {
      const customer = await userRepository.getProfileById(order.userId);
      const userName = customer?.name ?? "User";
      const productNames = order.orderItems
        .map((item) => item.productName ?? item.productId)
        .join(", ");

      await notificationService.notifyAdmins({
        title: `${userName} - Subscription Cancelled`,
        body: `${userName} cancelled ${productNames} subscription.`,
        type: "order_fully_cancelled",
        orderId: order.id,
      });

      await notificationService.notifyUser({
        userId: order.userId,
        userToken: customer?.notificationToken,
        title: "Order Cancelled ❌",
        body: `Your order (ID: ${order.id}) has been cancelled. Future deliveries are stopped. We're here if you need anything else.`,
        type: "order_cancelled",
        orderId: order.id,
        persistInApp: false,
      });
    } catch (error) {
      console.warn("Order cancelled, but notifications failed:", error);
    }

    return updatedOrder;
  },
};
