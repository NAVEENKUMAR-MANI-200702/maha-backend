import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  Address,
  DeliveryBottlePlan,
  DeliverySlot,
  DeliveryStatusValue,
  Order,
  OrderHold,
  OrderItem,
  OrderPricingSnapshot,
  OrderWithHold,
  Payment,
  Product,
  RoutineType,
  ScheduleFrequency,
  UserRole,
} from "../models/domain";
import { orderRepository, withOrderRetry } from "../repositories/orderRepository";
import { productRepository } from "../repositories/productRepository";
import { userRepository } from "../repositories/userRepository";
import {
  buildDefaultSlotStatus,
  activateApprovedOrder,
  calculateDeliveredMetrics,
  calculateScheduledItemsTotal,
  deliveryFieldsOf,
  generateAvailableDates,
  isDeliveryPlanComplete,
  parseQuantityToMl,
  priceFromList,
} from "../utils/pricing";
import {
  buildSchedule,
  businessToday,
  istDayEndMs,
  istDayStartMs,
  slotCutoffMs,
} from "../utils/schedule";
import {
  assertOrderAccess,
  assertOrderOpen,
  buildChangeRecord,
  countBySize,
  countDeliveries,
  isSlotFixed,
  openDeliveriesForRequest,
  orderUnitPrice,
  scheduledTotalOf,
  withScheduledTotal,
} from "../utils/subscriptionChange";
import { notificationService } from "./notificationService";
import {
  BOTTLE_SIZES_ML,
  type BottleCounts,
  type BottleSizeKey,
  bottleLabelForMl,
  buildDeliveryBottlePlan,
  buildSlotBottlePlan,
  formatBottleSummary,
  priceSlotBottlePlan,
  resolveBottlePriceFromMap,
} from "../utils/milkBottles";
import {
  PRICE_CHANGED_MESSAGE,
  buildOrderPricingSnapshot,
  getDeliveryDistance,
  priceBottleSlot,
  priceOrder,
  priceSizeForOrder,
  snapshotCenter,
} from "./pricingService";
import { subscriptionChangeService } from "./subscriptionChangeService";

const roundMoney = (value: number) => Math.round(value * 100) / 100;
const TOTAL_TOLERANCE = 0.01;

/** Every size an order uses: its own, that of the evening and those of single deliveries. */
const sizesOfOrder = (order: Order): string[] => {
  const item = order.orderItems[0];
  return [...new Set([
    item.quantityKey ?? String(item.quantity),
    order.eveningQuantityKey,
    ...Object.values(order.deliveryStatus ?? {}).flatMap((day) => [day.morning?.quantityKey, day.evening?.quantityKey]),
  ].filter((size): size is string => Boolean(size)))];
};
type HeldPricingQuote = {
  order: Order;
  ready: boolean;
  next?: Order;
  breakdown?: Record<DeliverySlot, Record<string, { unitPrice: number; deliveries: number }>>;
  firstDelivery?: { date: string; slot: DeliverySlot };
};

/** Adds the reason to every subscription on hold. Each address is read once; other orders stay as they are. */
async function withHolds(orders: Order[], now = Date.now()): Promise<OrderWithHold[]> {
  const saved = new Map<string, Promise<Address | null>>();
  const statusOf = async (uid: string, address: Address) => {
    const key = `${uid}#${address.id}`;
    if (!saved.has(key)) saved.set(key, userRepository.getAddressById(uid, address.id));
    return { id: address.id, status: (await saved.get(key))?.isApproved ?? "pending" };
  };
  const holdOf = async (order: Order): Promise<OrderHold> => {
    const open = Object.entries(order.deliveryStatus ?? {}).some(([date, day]) =>
      (["morning", "evening"] as const).some((slot) =>
        day[slot]?.status === "pending" && slotCutoffMs(date, slot) > now));
    if (!open) return { state: "ended" };
    const addresses = await Promise.all([order.address, ...(order.eveningAddress ? [order.eveningAddress] : [])]
      .map((address) => statusOf(order.userId, address)));
    const declined = addresses.find(({ status }) => status === "declined");
    if (declined) return { state: "declined", addressId: declined.id };
    return { state: addresses.every(({ status }) => status === "approved") ? "accept" : "waiting" };
  };
  return Promise.all(orders.map(async (order) =>
    order.status === "pending" && order.pricingAcceptanceRequired ? { ...order, hold: await holdOf(order) } : order));
}

/** Whole number above 0, else null. An empty text is not 0 and not valid. */
function parseItemCount(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  const count = Number(value);
  return Number.isInteger(count) && count > 0 ? count : null;
}

/** The slots a routine type covers: "both" is morning and evening. */
function slotsOf(routineType: RoutineType): DeliverySlot[] {
  return routineType === "both" ? ["morning", "evening"] : [routineType];
}

export const orderService = {
  async listMyOrders(uid: string, limit = 20, cursor?: string | null) {
    const page = await orderRepository.listByUserPaginated(uid, limit, cursor);
    return { ...page, items: await withHolds(page.items) };
  },

  async listAllOrdersForUser(uid: string): Promise<OrderWithHold[]> {
    return withHolds(await orderRepository.listAllByUser(uid));
  },

  async listAllOrders(): Promise<Order[]> {
    return orderRepository.listAll();
  },

  async listPendingApprovals(): Promise<Order[]> {
    const pendingOrders = await orderRepository.listByStatus("pending");
    const waitingNew = pendingOrders.filter(
      (order) => !order.pricingAcceptanceRequired &&
        order.address?.isApproved === "pending" && order.status === "pending",
    );
    // Running orders whose customer asked for another address that is not approved yet.
    const running = await orderRepository.listByStatus("in-progress");
    const waitingChange = running.filter((order) => order.pendingAddressChange);

    // The admin sees the address as it is saved now (house number and landmark may have been edited).
    const saved = new Map<string, Address | null>();
    const fresh = async (uid: string, addressId: string) => {
      const key = `${uid}#${addressId}`;
      if (!saved.has(key)) saved.set(key, await userRepository.getAddressById(uid, addressId));
      return saved.get(key) ?? null;
    };
    const newOrders = await Promise.all(
      waitingNew.map(async (order) => {
        const current = order.address?.id ? await fresh(order.userId, order.address.id) : null;
        if (!current) return order;
        return { ...order, address: { ...order.address, ...deliveryFieldsOf(current) } };
      }),
    );
    const requests = await Promise.all(
      waitingChange.map(async (order) => {
        const waiting = order.pendingAddressChange!;
        const current = await fresh(order.userId, waiting.address.id);
        // The admin can type another price for this address, as for a subscription on hold.
        const open = openDeliveriesForRequest(order, new Date());
        const adminPricingSuggestion = {
          unitPrice: waiting.price,
          deliveries: open.length,
          sizes: countBySize(order, open).map((line) => ({
            ...line,
            unitPrice: priceFromList(waiting.pricingSnapshot?.quantityPrices, line.quantityKey) ??
              orderUnitPrice(order, line.quantityKey, waiting.slot),
          })),
        };
        return current
          ? { ...order, adminPricingSuggestion,
              pendingAddressChange: { ...waiting, address: { ...waiting.address, ...deliveryFieldsOf(current) } } }
          : order;
      }),
    );
    const holds = await Promise.all(pendingOrders.filter((order) => order.pricingAcceptanceRequired)
      .flatMap((order) => [order.address, order.eveningAddress].flatMap((saved) => saved ? [{ order, saved }] : []))
      .map(async ({ order, saved }) => {
        const address = await fresh(order.userId, saved.id);
        if (!address || (address.isApproved ?? "pending") !== "pending") return null;
        const item = order.orderItems[0];
        const pricing = address.deliveryPricing ?? await getDeliveryDistance(address);
        const product = (await productRepository.getByIds([item.productId]))[0];
        const snapshot = product && buildOrderPricingSnapshot(
          product, pricing.distanceKm, pricing.center, undefined, false, sizesOfOrder(order),
        );
        const quantityKey = item.quantityKey ?? String(item.quantity);
        const price = snapshot?.quantityPrices[quantityKey];
        const slots = Object.entries(order.deliveryStatus ?? {}).flatMap(([date, day]) =>
          (["morning", "evening"] as const).filter((slot) =>
            day[slot]?.status === "pending" &&
            (slot === "evening" ? (order.eveningAddress ?? order.address) : order.address).id === address.id,
          ).map((slot) => ({ date, slot })));
        return {
          ...order,
          address: { ...address, isApproved: "pending" as const, deliveryPricing: pricing },
          adminPricingSuggestion: {
            unitPrice: price ?? null,
            deliveries: slots.length,
            sizes: countBySize(order, slots).map((line) => ({
              ...line, unitPrice: snapshot?.quantityPrices[line.quantityKey] ?? null,
            })),
          },
        };
      }));
    return [...newOrders, ...requests, ...holds.flatMap((order) => order ? [order] : [])];
  },

  async getOrderById(
    orderId: string,
    requesterUid: string,
    requesterRole: UserRole,
  ): Promise<OrderWithHold> {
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
    return (await withHolds([order]))[0];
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
      eveningQuantityKey?: string;
      bottlePlan?: DeliveryBottlePlan;
      routineType?: RoutineType;
      activationDate: number | null;
      endDate?: number | null;
      durationDays?: number;
      address: Order["address"];
      paymentDetails: Omit<Payment, "id" | "paidAt">;
      pricingSnapshot?: OrderPricingSnapshot;
      eveningAddressId?: string;
      eveningUnitPrice?: number;
      approvedPricingAccepted?: boolean;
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
    const requestedItem = { ...sentItem, quantityKey: sentItem.quantityKey ?? String(sentItem.quantity) };
    const normalizedBottlePlan = payload.bottlePlan
      ? (() => {
          try {
            return buildDeliveryBottlePlan(
              payload.bottlePlan.morning.bottles,
              payload.bottlePlan.evening.bottles,
            );
          } catch (error) {
            throw new AppError(
              error instanceof Error ? error.message : "Invalid bottle selection.",
              400,
              "INVALID_QUANTITY",
            );
          }
        })()
      : undefined;
    const derivedRoutine: RoutineType | undefined = normalizedBottlePlan
      ? normalizedBottlePlan.morning.totalBottles > 0 &&
        normalizedBottlePlan.evening.totalBottles > 0
        ? "both"
        : normalizedBottlePlan.morning.totalBottles > 0
          ? "morning"
          : normalizedBottlePlan.evening.totalBottles > 0
            ? "evening"
            : (() => {
                throw new AppError(
                  "Select at least one bottle for morning or evening delivery.",
                  400,
                  "INVALID_QUANTITY",
                );
              })()
      : payload.routineType;
    const effectiveRoutine = derivedRoutine ?? payload.routineType;
    const quote = await this.quoteSubscriptionPrices(
      uid,
      payload.address.id,
      requestedItem,
      effectiveRoutine === "both" ? payload.eveningAddressId : undefined,
      payload.approvedPricingAccepted === false,
      normalizedBottlePlan,
      effectiveRoutine === "both" ? payload.eveningQuantityKey : undefined,
    );
    // eveningQuantityKey is only set when the evening size differs from the morning size.
    const { priced, evening, approved, unitPrice, eveningUnitPrice, eveningQuantityKey } = quote;
    const address = priced.address;
    const pricedItem = { ...priced.items[0], price: unitPrice };
    const morningSummary = normalizedBottlePlan
      ? formatBottleSummary(normalizedBottlePlan.morning)
      : undefined;
    const eveningSummary = normalizedBottlePlan
      ? formatBottleSummary(normalizedBottlePlan.evening)
      : undefined;
    const quantityKey = normalizedBottlePlan
      ? normalizedBottlePlan.morning.totalBottles > 0
        ? morningSummary!
        : eveningSummary!
      : (pricedItem.quantityKey as string);
    if (
      approved &&
      (Math.abs(unitPrice - Number(sentItem.price)) > TOTAL_TOLERANCE ||
        ((evening || eveningQuantityKey || (normalizedBottlePlan && effectiveRoutine === "both")) &&
          (payload.eveningUnitPrice === undefined ||
            Math.abs(eveningUnitPrice - payload.eveningUnitPrice) > TOTAL_TOLERANCE)))
    ) {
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
    if (!generated && payload.activationDate !== null && businessToday(new Date(payload.activationDate)) < businessToday()) {
      throw new AppError("Invalid delivery schedule", 400, "INVALID_SCHEDULE");
    }
    const endDate = generated ? istDayEndMs(generated.endDate) : null;

    const initialQuantityKey = quantityKey;

    const snapshotProduct = priced.products.get(sentItem.productId) as Product;
    const pricingSnapshot = buildOrderPricingSnapshot(
      snapshotProduct,
      priced.distanceKm,
      priced.center,
      address,
      !approved,
      normalizedBottlePlan
        ? undefined
        : evening || !eveningQuantityKey
          ? [quantityKey]
          : [quantityKey, eveningQuantityKey],
    );
    const eveningPricingSnapshot = evening ? buildOrderPricingSnapshot(
      snapshotProduct,
      evening.distanceKm,
      evening.center,
      evening.address,
      !approved,
      normalizedBottlePlan ? undefined : [eveningQuantityKey ?? quantityKey],
    ) : undefined;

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
      status: approved ? "in-progress" : "pending",
      activationDate:
        approved
          ? (activationInput ?? tomorrow.valueOf())
          : null,
      endDate,
      requestedStartDate: activationInput ?? null,
      isRecurring: true,
      recurrenceType: generated
        ? (`${durationDays}days` as Order["recurrenceType"])
        : payload.recurrenceType,
      quantity: quantityKey,
      ...(normalizedBottlePlan ? { bottlePlan: normalizedBottlePlan } : {}),
      ...(normalizedBottlePlan
        ? effectiveRoutine === "both" && eveningSummary !== morningSummary
          ? { eveningQuantityKey: eveningSummary }
          : {}
        : eveningQuantityKey
          ? { eveningQuantityKey }
          : {}),
      routineType: effectiveRoutine,
      completedAt: null,
      assignedTo: null,
      deliveredBy: null,
      address,
      paymentId,
      billingFromDeliveries: true,
      billingMethod: payload.paymentDetails.method,
      pricingAcceptanceRequired: !approved,
      ...(evening ? { eveningAddress: evening.address, eveningPricingSnapshot } : {}),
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
      const eveningQty = normalizedBottlePlan
        ? normalizedBottlePlan.evening.totalVolumeMl
        : eveningQuantityKey
          ? parseQuantityToMl(eveningQuantityKey)
          : qty;
      // Without an amount the evening deliveries would be left out of the bill.
      if (!normalizedBottlePlan && eveningQuantityKey && !(eveningQty > 0)) {
        throw new AppError("This item or size is no longer available.", 400, "INVALID_QUANTITY");
      }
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
          const slotQty = normalizedBottlePlan
            ? normalizedBottlePlan.morning.totalVolumeMl
            : qty;
          const slotKey = normalizedBottlePlan
            ? morningSummary
            : initialQuantityKey || undefined;
          entry.morning = slotQty;
          statusEntry.morning = buildDefaultSlotStatus(
            slotQty,
            slotKey,
            initialUnitPrice,
            normalizedBottlePlan?.morning.bottles,
            normalizedBottlePlan?.morning.totalBottles,
          );
        }
        if (order.routineType === "evening" || order.routineType === "both") {
          const slotQty = normalizedBottlePlan
            ? normalizedBottlePlan.evening.totalVolumeMl
            : eveningQty;
          const slotKey = normalizedBottlePlan
            ? eveningSummary
            : (eveningQuantityKey ?? initialQuantityKey) || undefined;
          entry.evening = slotQty;
          statusEntry.evening = buildDefaultSlotStatus(
            slotQty,
            slotKey,
            eveningUnitPrice,
            normalizedBottlePlan?.evening.bottles,
            normalizedBottlePlan?.evening.totalBottles,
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
    if (!generated) {
      const lastDate = Object.keys(order.deliveryDates ?? {}).sort().at(-1);
      if (lastDate) order.endDate = istDayEndMs(lastDate);
    }
    if (serverTotal === null) {
      throw new AppError("Invalid delivery schedule", 400, "INVALID_SCHEDULE", {
        reason: "EMPTY_SCHEDULE",
      });
    }
    if (approved && Math.abs(serverTotal - payload.totalPrice) > TOTAL_TOLERANCE) {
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
    await orderRepository.saveSubscription(order);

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
          approved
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

  async quoteSubscriptionPrices(
    uid: string,
    addressId: string,
    item: OrderItem,
    eveningAddressId?: string,
    estimateOnly = false,
    bottlePlan?: DeliveryBottlePlan,
    eveningSize?: string,
  ) {
    const eveningQuantityKey = eveningSize && eveningSize !== (item.quantityKey ?? String(item.quantity)) ? eveningSize : undefined;
    const [address, eveningAddress] = await Promise.all([
      userRepository.getAddressById(uid, addressId),
      eveningAddressId && eveningAddressId !== addressId
        ? userRepository.getAddressById(uid, eveningAddressId) : null,
    ]);
    if (!address || (eveningAddressId && eveningAddressId !== addressId && !eveningAddress)) {
      throw new AppError("This address no longer exists.", 404, "ADDRESS_NOT_FOUND");
    }
    const approved = !estimateOnly && address.isApproved === "approved" && (!eveningAddress || eveningAddress.isApproved === "approved");
    const mode = approved ? "subscription" : "estimate";

    if (bottlePlan) {
      let normalized: DeliveryBottlePlan;
      try {
        normalized = buildDeliveryBottlePlan(
          bottlePlan.morning.bottles,
          bottlePlan.evening.bottles,
        );
      } catch (error) {
        throw new AppError(
          error instanceof Error ? error.message : "Invalid bottle selection.",
          400,
          "INVALID_QUANTITY",
        );
      }
      if (normalized.morning.totalBottles === 0 && normalized.evening.totalBottles === 0) {
        throw new AppError(
          "Select at least one bottle for morning or evening delivery.",
          400,
          "INVALID_QUANTITY",
        );
      }
      const product = (await productRepository.getByIds([item.productId]))[0];
      const now = new Date();
      if (!product || product.isOutOfStock || (product.deletedAt && new Date(product.deletedAt) <= now)) {
        throw new AppError("This item or size is no longer available.", 404, "PRODUCT_NOT_FOUND");
      }
      const fallbackKey = Object.keys(product.quantities ?? {})[0] ?? "";
      const probeItem = { ...item, quantityKey: fallbackKey };
      const [priced, evening] = await Promise.all([
        priceOrder(uid, addressId, [probeItem], mode),
        eveningAddress ? priceOrder(uid, eveningAddress.id, [probeItem], mode) : null,
      ]);
      if (approved && (priced.address.isApproved !== "approved" || (evening && evening.address.isApproved !== "approved"))) {
        throw new AppError("The delivery address changed. Review the subscription again.", 409, "ADDRESS_CHANGED");
      }
      const morningPrice =
        normalized.morning.totalBottles > 0
          ? priceBottleSlot(
              product,
              normalized.morning.bottles,
              priced.address,
              priced.distanceKm,
              priced.center,
              !approved,
            )
          : 0;
      const eveningPrice =
        normalized.evening.totalBottles > 0
          ? priceBottleSlot(
              product,
              normalized.evening.bottles,
              evening?.address ?? priced.address,
              evening?.distanceKm ?? priced.distanceKm,
              evening?.center ?? priced.center,
              !approved,
            )
          : 0;
      if (morningPrice === null || eveningPrice === null) {
        throw new AppError("Delivery is unavailable for one or more selected bottle sizes.", 400, "DELIVERY_UNAVAILABLE");
      }
      const morningSummary = formatBottleSummary(normalized.morning);
      const eveningSummary = formatBottleSummary(normalized.evening);
      return {
        priced,
        evening,
        approved,
        eveningQuantityKey:
          normalized.morning.totalBottles > 0 &&
          normalized.evening.totalBottles > 0 &&
          eveningSummary !== morningSummary
            ? eveningSummary
            : undefined,
        unitPrice: normalized.morning.totalBottles > 0 ? morningPrice : eveningPrice,
        eveningUnitPrice: normalized.evening.totalBottles > 0 ? eveningPrice : morningPrice,
        bottlePlan: normalized,
      };
    }

    const eveningItem = eveningQuantityKey
      ? { ...item, quantityKey: eveningQuantityKey, quantity: eveningQuantityKey }
      : item;
    const [priced, evening] = await Promise.all([
      priceOrder(uid, addressId, eveningAddress || !eveningQuantityKey ? [item] : [item, eveningItem], mode),
      eveningAddress ? priceOrder(uid, eveningAddress.id, [eveningItem], mode) : null,
    ]);
    if (approved && (priced.address.isApproved !== "approved" || (evening && evening.address.isApproved !== "approved"))) {
      throw new AppError("The delivery address changed. Review the subscription again.", 409, "ADDRESS_CHANGED");
    }
    return {
      priced, evening, approved, eveningQuantityKey,
      unitPrice: priced.items[0].price,
      eveningUnitPrice: (evening?.items[0] ?? priced.items[1] ?? priced.items[0]).price,
      bottlePlan: undefined,
    };
  },

  async quoteHeldSubscription(uid: string, orderId: string, now = new Date()): Promise<HeldPricingQuote> {
    const order = await orderRepository.getById(orderId);
    if (!order || order.userId !== uid) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    if (order.status !== "pending" || !order.pricingAcceptanceRequired) {
      return { order, ready: false };
    }
    const [address, evening] = await Promise.all([
      userRepository.getAddressById(uid, order.address.id),
      order.eveningAddress ? userRepository.getAddressById(uid, order.eveningAddress.id) : null,
    ]);
    const withAddresses = { ...order, address: address ?? order.address, eveningAddress: evening ?? order.eveningAddress };
    if (address?.isApproved !== "approved" || (order.eveningAddress && evening?.isApproved !== "approved")) {
      return { order: withAddresses, ready: false };
    }

    const item = order.orderItems[0];
    const product = (await productRepository.getByIds([item.productId]))[0];
    if (!product || product.isOutOfStock || (product.deletedAt && new Date(product.deletedAt) <= now)) {
      throw new AppError("This item or size is no longer available.", 409, "PRODUCT_NOT_FOUND");
    }
    const snapshotFor = async (saved: Address) => {
      const { distanceKm, center } = saved.deliveryPricing ?? await getDeliveryDistance(saved);
      return buildOrderPricingSnapshot(product, distanceKm, center, saved, false, sizesOfOrder(order));
    };
    const [pricingSnapshot, eveningPricingSnapshot] = await Promise.all([
      snapshotFor(address),
      evening ? snapshotFor(evening) : undefined,
    ]);
    const activated = activateApprovedOrder(withAddresses, address, now).order;
    let remaining = 0;
    let firstDelivery: HeldPricingQuote["firstDelivery"];
    const breakdown = { morning: {} as Record<string, { unitPrice: number; deliveries: number }>,
      evening: {} as Record<string, { unitPrice: number; deliveries: number }> };
    for (const [date, day] of Object.entries(activated.deliveryStatus ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      for (const slot of ["morning", "evening"] as const) {
        const status = day[slot];
        if (status?.status !== "pending") continue;
        if (slotCutoffMs(date, slot) <= now.getTime()) {
          status.status = "not_activated";
          continue;
        }
        const key = status.quantityKey ?? String(item.quantity);
        const snapshot = slot === "evening" && eveningPricingSnapshot ? eveningPricingSnapshot : pricingSnapshot;
        const price = status.bottles
          ? priceSlotBottlePlan(status.bottles, (sizeMl) =>
              resolveBottlePriceFromMap(snapshot.quantityPrices, sizeMl),
            )
          : (snapshot.quantityPrices[key] ?? null);
        if (price === null || price === undefined) throw new AppError("Delivery is unavailable for this size.", 409, "DELIVERY_UNAVAILABLE");
        status.unitPrice = price;
        breakdown[slot][key] ??= { unitPrice: price, deliveries: 0 };
        breakdown[slot][key].deliveries++;
        remaining++;
        firstDelivery ??= { date, slot };
      }
    }
    const totalPrice = calculateScheduledItemsTotal(activated) ?? 0;
    const morningRef = order.bottlePlan?.morning.totalBottles
      ? order.bottlePlan.morning
      : order.bottlePlan?.evening.totalBottles
        ? order.bottlePlan.evening
        : null;
    const unitPrice = morningRef
      ? priceSlotBottlePlan(morningRef.bottles, (sizeMl) =>
          resolveBottlePriceFromMap(pricingSnapshot.quantityPrices, sizeMl),
        )
      : pricingSnapshot.quantityPrices[item.quantityKey ?? String(item.quantity)];
    const next = {
      ...activated, pricingSnapshot, eveningPricingSnapshot, totalPrice,
      orderItems: [{ ...item, price: unitPrice ?? item.price, totalPrice }],
      pricingAcceptanceRequired: false,
      scheduleVersion: (order.scheduleVersion ?? 0) + 1,
    };
    return { order: withAddresses, ready: remaining > 0, next, breakdown, firstDelivery };
  },

  async acceptSubscriptionPricing(uid: string, orderId: string, quote: string) {
    return withOrderRetry(async () => {
      const result = await this.quoteHeldSubscription(uid, orderId);
      if (result.order.status === "in-progress" && result.order.isRecurring) return result.order;
      if (!result.ready || !result.next) {
        throw new AppError("This subscription has no approved deliveries available to confirm.", 409, "SUBSCRIPTION_ON_HOLD");
      }
      if (quote !== this.subscriptionQuoteVersion(result)) {
        throw new AppError(PRICE_CHANGED_MESSAGE, 409, "PRICE_CHANGED");
      }
      return orderRepository.saveOrder(result.next, {
        previous: result.order,
        requireCurrentAddresses: true,
      });
    });
  },

  subscriptionQuoteVersion(result: HeldPricingQuote): string {
    return JSON.stringify([result.order.revision ?? 0, result.next?.totalPrice, result.breakdown,
      result.next?.address.latitude, result.next?.address.longitude,
      result.next?.eveningAddress?.latitude, result.next?.eveningAddress?.longitude]);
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
      if (order.billingClosedAt || order.status === "pending" || order.status === "cancelled" || order.address?.isApproved !== "approved") {
        throw new AppError("This order is not active.", 409, "ORDER_NOT_ACTIVE");
      }

      const formattedDate = dayjs(params.dateString).format("YYYY-MM-DD");
      // A delivery moved to another day is not delivered here: that would bill it twice.
      const requestedSlots =
        params.routineType === "both" ? (["morning", "evening"] as const) : ([params.routineType] as const);
      if (requestedSlots.some((slot) => order.deliveryStatus?.[formattedDate]?.[slot]?.movedTo)) {
        throw new AppError("This delivery can no longer be modified.", 409, "SLOT_LOCKED");
      }
      if (order.billingFromDeliveries && requestedSlots.every(
        (slot) => order.deliveryStatus?.[formattedDate]?.[slot]?.status === "delivered",
      )) return { order, updatedOrder: order, isFinalDelivery: false, formattedDate };
      if (order.billingFromDeliveries && requestedSlots.some(
        (slot) => order.deliveryStatus?.[formattedDate]?.[slot]?.status !== "pending",
      )) throw new AppError("No pending delivery for this shift.", 409, "SLOT_LOCKED");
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

  /**
   * The old /skip endpoint. Same body, reply and messages as before; inside it runs the new
   * rules (cut-off, last delivery, order state) through the change service.
   */
  async skipDeliverySlot(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    routineType: RoutineType;
    selectedDate: string;
  }): Promise<{ order: Order; changed: boolean; message: string }> {
    const formattedDate = dayjs(params.selectedDate).format("YYYY-MM-DD");
    const result = await subscriptionChangeService.change({
      orderId: params.orderId,
      requesterUid: params.requesterUid,
      requesterRole: params.requesterRole,
      requestId: subscriptionChangeService.newRequestId(),
      change: { type: "skip", date: formattedDate, slots: slotsOf(params.routineType) },
      lenient: true,
    });
    if (result.changed) {
      return {
        order: result.order,
        changed: true,
        message: "Tomorrow’s delivery cancelled.",
      };
    }

    const dayEntry = result.order.deliveryDates?.[formattedDate];
    const alreadyCancelled =
      dayEntry !== undefined &&
      ((params.routineType === "both" &&
        dayEntry.morning === 0 &&
        dayEntry.evening === 0) ||
        (params.routineType === "morning" && dayEntry.morning === 0) ||
        (params.routineType === "evening" && dayEntry.evening === 0));
    return {
      order: result.order,
      changed: false,
      message: alreadyCancelled
        ? "Tomorrow’s delivery is already cancelled."
        : "No scheduled delivery is available to skip.",
    };
  },

  /** The old /restore endpoint: see skipDeliverySlot. */
  async restoreDeliverySlot(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    routineType: RoutineType;
    selectedDate: string;
  }): Promise<{ order: Order; changed: boolean; message: string }> {
    const formattedDate = dayjs(params.selectedDate).format("YYYY-MM-DD");
    const result = await subscriptionChangeService.change({
      orderId: params.orderId,
      requesterUid: params.requesterUid,
      requesterRole: params.requesterRole,
      requestId: subscriptionChangeService.newRequestId(),
      change: { type: "restore", date: formattedDate, slots: slotsOf(params.routineType) },
      lenient: true,
    });
    return result.changed
      ? { order: result.order, changed: true, message: "Delivery restored successfully." }
      : {
          order: result.order,
          changed: false,
          message: "No skipped delivery is available to restore.",
        };
  },

  async updateOrderQuantity(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    selectedSlotModify: RoutineType;
    selectedDateModify: string;
    newQuantity?: number | string;
    bottles?: BottleCounts;
  }): Promise<Order> {
    const requester = await userRepository.getProfileById(params.requesterUid);
    const { order, updatedOrder, changedSlots } = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      assertOrderAccess(order, params.requesterUid, params.requesterRole);
      assertOrderOpen(order);

      const item = order.orderItems?.[0];
      let slotBottlePlan: ReturnType<typeof buildSlotBottlePlan> | null = null;
      if (params.bottles) {
        try {
          slotBottlePlan = buildSlotBottlePlan(params.bottles);
        } catch (err) {
          throw new AppError(
            err instanceof Error ? err.message : "Invalid bottle quantities.",
            400,
            "INVALID_QUANTITY",
          );
        }
        if (slotBottlePlan.totalBottles <= 0) {
          throw new AppError(
            "Please select at least one bottle.",
            400,
            "INVALID_QUANTITY",
          );
        }
      }
      const targetQuantityKey = slotBottlePlan
        ? formatBottleSummary(slotBottlePlan)
        : String(params.newQuantity ?? item?.quantityKey ?? item?.quantity ?? "");
      const quantityMl = slotBottlePlan
        ? slotBottlePlan.totalVolumeMl
        : parseQuantityToMl(targetQuantityKey);
      let updatedPricingSnapshot = order.pricingSnapshot;
      let targetUnitPrice = slotBottlePlan
        ? undefined
        : updatedPricingSnapshot?.quantityPrices?.[targetQuantityKey];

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
          return slots
            .filter((slot) => {
              if (delivery[slot] === undefined) return false;
              const status = order.deliveryStatus?.[dateKey]?.[slot]?.status;
              return (
                status !== "skipped" &&
                status !== "delivered" &&
                !(status === undefined && delivery[slot] === 0)
              );
            })
            .map((slot) => ({ dateKey, slot }));
        },
      );

      if (eligibleSlots.length === 0) {
        throw new AppError(
          "No editable delivery slots were found for this date.",
          400,
          "NO_EDITABLE_SLOTS",
        );
      }

      // R1, R2: a slot whose cut-off has passed cannot be changed. One closed slot refuses the whole change.
      const now = new Date();
      if (eligibleSlots.some(({ dateKey, slot }) => isSlotFixed(order, dateKey, slot, now))) {
        throw new AppError(
          "This delivery can no longer be modified.",
          409,
          "SLOT_LOCKED",
        );
      }

      if (slotBottlePlan) {
        const resolveFromSnapshot = (
          snapshot: OrderPricingSnapshot | undefined,
        ) =>
          priceSlotBottlePlan(slotBottlePlan.bottles, (sizeMl) =>
            resolveBottlePriceFromMap(snapshot?.quantityPrices, sizeMl),
          );

        if (
          order.eveningPricingSnapshot &&
          eligibleSlots.every(({ slot }) => slot === "evening")
        ) {
          const eveningPrice = resolveFromSnapshot(order.eveningPricingSnapshot);
          if (eveningPrice === null) {
            throw new AppError(
              "This item or size is no longer available.",
              400,
              "QUANTITY_UNAVAILABLE",
            );
          }
          targetUnitPrice = eveningPrice;
        } else {
          let resolved = resolveFromSnapshot(updatedPricingSnapshot);
          if (resolved === null) {
            for (const sizeMl of BOTTLE_SIZES_ML) {
              const key = String(sizeMl) as BottleSizeKey;
              if (slotBottlePlan.bottles[key] <= 0) continue;
              if (
                resolveBottlePriceFromMap(
                  updatedPricingSnapshot?.quantityPrices,
                  sizeMl,
                ) !== null
              ) {
                continue;
              }
              const priced = await priceSizeForOrder(
                { ...order, pricingSnapshot: updatedPricingSnapshot },
                bottleLabelForMl(sizeMl),
              );
              updatedPricingSnapshot = priced.pricingSnapshot;
            }
            resolved = resolveFromSnapshot(updatedPricingSnapshot);
          }
          if (resolved === null) {
            throw new AppError(
              "This item or size is no longer available.",
              400,
              "QUANTITY_UNAVAILABLE",
            );
          }
          targetUnitPrice = resolved;
        }
      } else {
        if (order.eveningPricingSnapshot && eligibleSlots.every(({ slot }) => slot === "evening")) {
          targetUnitPrice = priceFromList(order.eveningPricingSnapshot.quantityPrices, targetQuantityKey);
          if (targetUnitPrice === undefined) {
            throw new AppError("This item or size is no longer available.", 400, "QUANTITY_UNAVAILABLE");
          }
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
          const priced = await priceSizeForOrder(order, targetQuantityKey);
          updatedPricingSnapshot = priced.pricingSnapshot;
          targetUnitPrice = priced.unitPrice;
        }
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
      let planBefore: string | undefined;
      const nowIso = now.toISOString();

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

          const slotUnitPrice =
            slotBottlePlan
              ? slot === "evening" && order.eveningPricingSnapshot
                ? (priceSlotBottlePlan(slotBottlePlan.bottles, (sizeMl) =>
                    resolveBottlePriceFromMap(
                      order.eveningPricingSnapshot?.quantityPrices,
                      sizeMl,
                    ),
                  ) ?? undefined)
                : targetUnitPrice
              : slot === "evening" && order.eveningPricingSnapshot
                ? priceFromList(order.eveningPricingSnapshot.quantityPrices, targetQuantityKey)
                : targetUnitPrice;
          if (slotUnitPrice === undefined) throw new AppError("This item or size is no longer available.", 400, "QUANTITY_UNAVAILABLE");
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
          const previousBottles = statusEntry?.bottles;
          const bottlesChanged = slotBottlePlan
            ? !previousBottles ||
              previousBottles["500"] !== slotBottlePlan.bottles["500"] ||
              previousBottles["750"] !== slotBottlePlan.bottles["750"] ||
              previousBottles["1000"] !== slotBottlePlan.bottles["1000"]
            : false;
          const quantityChanged =
            previousQuantity !== quantityMl ||
            previousQuantityKey !== targetQuantityKey ||
            bottlesChanged;

          if (quantityChanged) {
            updatedDeliveryDates[dateKey][slot] = quantityMl;
            changedSlots.push(`${dateKey} ${slot}`);
            planBefore ??= previousQuantityKey;
          }

          updatedDeliveryStatus[dateKey] ??= {};
          updatedDeliveryStatus[dateKey][slot] = {
            ...statusEntry,
            status: status ?? "pending",
            quantity: quantityMl,
            quantityKey: targetQuantityKey,
            unitPrice: slotUnitPrice,
            ...(slotBottlePlan
              ? {
                  bottles: slotBottlePlan.bottles,
                  totalBottles: slotBottlePlan.totalBottles,
                }
              : {}),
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
                    toUnitPrice: slotUnitPrice,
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

      const scheduledTotal = scheduledTotalOf(interimOrder);
      const updatedOrder: Order = {
        ...withScheduledTotal(interimOrder),
        scheduleVersion: (order.scheduleVersion ?? 0) + (changedSlots.length > 0 ? 1 : 0),
        updatedAt: nowIso,
      };

      // The history record is saved with the order; a request that changed nothing leaves none.
      const change =
        changedSlots.length > 0
          ? buildChangeRecord({
              id: randomUUID(),
              order,
              type: "quantity",
              now,
              requesterUid: params.requesterUid,
              requesterRole: params.requesterRole,
              requesterName: requester?.name,
              fromDate: effectiveDate.format("YYYY-MM-DD"),
              planBefore,
              planAfter: targetQuantityKey,
              summary: {
                removed: [],
                added: [],
                deliveriesBefore: countDeliveries(order),
                deliveriesAfter: countDeliveries(updatedOrder),
                totalBefore: order.totalPrice,
                totalAfter: updatedOrder.totalPrice,
              },
            })
          : undefined;
      const saveOptions = { previous: order, change };

      if (scheduledTotal !== null && order.paymentId) {
        await orderRepository.saveOrderWithPaymentAmount(
          updatedOrder,
          order.paymentId,
          scheduledTotal,
          undefined,
          saveOptions,
        );
      } else {
        await orderRepository.saveOrder(updatedOrder, saveOptions);
      }

      return { order, updatedOrder, changedSlots };
    });

    if (changedSlots.length > 0) {
      await subscriptionChangeService.notifyQuantityChanged({
        order: updatedOrder,
        changedSlots,
        quantityKey: String(params.newQuantity),
        requester: { uid: params.requesterUid, role: params.requesterRole },
      });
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

      if (order.billingClosedAt) throw new AppError("The monthly bill is already closed.", 409, "BILL_CLOSED");
      const nowIso = new Date().toISOString();
      const delivered = Number(order.deliveredPrice ?? 0);
      const deliveredTotal = Number.isFinite(delivered) ? Math.round(delivered * 100) / 100 : 0;
      const reduce = order.isRecurring && !order.billingFromDeliveries;
      const paid = order.paymentDetails?.success === true;
      const closePayment = reduce && !paid && deliveredTotal <= 0;
      const paymentCancelledAt = closePayment
        ? (order.paymentDetails?.cancelledAt ?? nowIso)
        : undefined;
      // A waiting address request goes with the subscription.
      const { pendingAddressChange: _waiting, ...withoutRequest } = order;
      const updatedOrder: Order = {
        ...withoutRequest,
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
