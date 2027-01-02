import { AppError } from "../middleware/errorHandler";
import { DeliverySlot, Order, OrderItem, UserRole } from "../models/domain";
import { orderRepository, withOrderRetry } from "../repositories/orderRepository";
import { productRepository } from "../repositories/productRepository";
import { userRepository } from "../repositories/userRepository";
import { oneTimeSlotOf, pieceCount, withOneTimeDelivery } from "../utils/pricing";
import { nextDeliveryDate, slotCutoffMs } from "../utils/schedule";
import { assertOrderAccess } from "../utils/subscriptionChange";
import { notificationService } from "./notificationService";

const roundMoney = (value: number) => Math.round(value * 100) / 100;

/** The day of a new delivery. `shown` is the day the customer saw: a later one needs their look first. */
export function deliveryDayFor(slot: DeliverySlot, shown: string | undefined, now: Date): string {
  const deliveryDate = nextDeliveryDate(slot, now);
  if (shown && shown !== deliveryDate) {
    throw new AppError("The delivery day changed. Please check it and try again.", 409, "DELIVERY_DAY_CHANGED", { deliveryDate });
  }
  return deliveryDate;
}

/** The day of a one-time order, or null while its address waits (and for older orders, which have no time). */
export function oneTimeDateOf(order: Order): string | null {
  return oneTimeSlotOf(order) ? (Object.keys(order.deliveryDates ?? {})[0] ?? null) : null;
}

/** Whether the customer can still change or cancel it. Without a day nothing is on its way yet. */
export function isOneTimeOpen(order: Order, now: Date): boolean {
  const slot = oneTimeSlotOf(order);
  const date = oneTimeDateOf(order);
  if (!slot || !date) return true;
  return order.deliveryStatus?.[date]?.[slot]?.status === "pending" && now.getTime() < slotCutoffMs(date, slot);
}

const keyOf = (item: { productId: string; quantityKey?: string }) => JSON.stringify([item.productId, item.quantityKey ?? ""]);

/**
 * Changes a one-time order to exactly these items and this time. What is left out is removed.
 * Every item keeps the price it was ordered at. Sent twice, the second one changes nothing.
 */
export async function changeOneTimeOrder(params: {
  orderId: string;
  requesterUid: string;
  requesterRole: UserRole;
  routineType: DeliverySlot;
  items: { productId: string; quantityKey?: string; quantity: number }[];
  deliveryDate?: string;
  /** The order as the customer saw it; missing means it is not checked. */
  revision?: number;
}): Promise<Order> {
  const { order, changed } = await withOrderRetry(async () => {
    const order = await orderRepository.getById(params.orderId);
    if (!order) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    assertOrderAccess(order, params.requesterUid, params.requesterRole);

    const slot = oneTimeSlotOf(order);
    if (!slot || (order.status !== "pending" && order.status !== "in-progress")) {
      throw new AppError("This order can no longer be changed.", 409, "ORDER_CLOSED");
    }
    if (order.paymentDetails?.success === true) {
      throw new AppError("This order is already marked as paid, so it cannot be changed. Please contact us.", 409, "ORDER_PAID");
    }
    const now = new Date();
    if (!isOneTimeOpen(order, now)) {
      throw new AppError("This order can no longer be changed.", 409, "SLOT_LOCKED");
    }

    const wanted = new Map(params.items.map((item) => [keyOf(item), item.quantity]));
    const existing = new Set(order.orderItems.map(keyOf));
    if (!wanted.size || wanted.size !== params.items.length || [...wanted.keys()].some((key) => !existing.has(key))) {
      throw new AppError("These items do not match the order.", 400, "INVALID_ITEMS");
    }
    const orderItems = order.orderItems.flatMap((item): OrderItem[] => {
      const quantity = wanted.get(keyOf(item));
      if (quantity === undefined) return [];
      return pieceCount(item.quantity) === quantity
        ? [item]
        : [{ ...item, quantity, totalPrice: roundMoney(item.price * quantity) }];
    });
    const sameItems = orderItems.length === order.orderItems.length &&
      orderItems.every((item, index) => item === order.orderItems[index]);
    if (sameItems && slot === params.routineType) return { order, changed: false };
    if (params.revision !== undefined && params.revision !== (order.revision ?? 0)) {
      throw new AppError("This order was just changed. Please check it and try again.", 409, "ORDER_CHANGED");
    }

    const more = orderItems.filter((item) => {
      const before = order.orderItems.find((old) => keyOf(old) === keyOf(item));
      return pieceCount(item.quantity) > pieceCount(before?.quantity);
    });
    if (more.length > 0) {
      const products = new Map((await productRepository.getByIds(more.map((item) => item.productId))).map((product) => [product.id, product]));
      const isSold = (id: string) => {
        const product = products.get(id);
        return Boolean(product && !product.isOutOfStock && (!product.deletedAt || new Date(product.deletedAt) > now));
      };
      if (more.some((item) => !isSold(item.productId))) {
        throw new AppError("There is no more of this item at the moment.", 409, "PRODUCT_UNAVAILABLE");
      }
    }

    const totalPrice = roundMoney(orderItems.reduce((sum, item) => sum + item.totalPrice, 0));
    const date = oneTimeDateOf(order);
    const next: Order = {
      ...order,
      orderItems,
      totalPrice,
      routineType: params.routineType,
      ...(order.paymentDetails ? { paymentDetails: { ...order.paymentDetails, amount: totalPrice } } : {}),
      updatedAt: now.toISOString(),
    };
    const updated = date
      ? withOneTimeDelivery(next, slot === params.routineType ? date : deliveryDayFor(params.routineType, params.deliveryDate, now))
      : next;
    await orderRepository.saveOrderWithPaymentAmount(updated, order.paymentId, totalPrice, undefined, { previous: order });
    // Saving raised the stored number by one; the next change must name that one.
    return { order: { ...updated, revision: (order.revision ?? 0) + 1 }, changed: true };
  });

  if (changed) {
    try {
      const customer = await userRepository.getProfileById(order.userId);
      const names = order.orderItems.map((item) => `${item.productName ?? item.productId} x ${item.quantity}`).join(", ");
      await notificationService.notifyAdmins({
        title: `${customer?.name ?? "User"} - Order Changed`,
        body: `The order is now ${names}, ${order.routineType}${oneTimeDateOf(order) ? ` of ${oneTimeDateOf(order)}` : ""}. Order ID: ${order.id}`,
        type: "order_changed",
        orderId: order.id,
      });
      if (params.requesterUid !== order.userId) {
        await notificationService.notifyUser({
          userId: order.userId,
          userToken: customer?.notificationToken,
          title: "Order Changed",
          body: `We changed your order. It is now ${names}. Open it to see the details.`,
          type: "order_changed",
          orderId: order.id,
        });
      }
    } catch (error) {
      console.warn("Order changed, but notifications failed:", error);
    }
  }
  return order;
}
