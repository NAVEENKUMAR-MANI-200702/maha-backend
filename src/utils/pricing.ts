import dayjs from "dayjs";
import { Address, DeliverySlot, DeliveryStatusValue, Order, OrderPricingSnapshot, Product, QuantityPricing } from "../models/domain";
import { priceForDistance } from "./priceRule";
import { businessToday, isBeforeActivation, istDayStartMs, nextDeliveryDate } from "./schedule";

export const ADDRESS_DECLINED_MESSAGE =
  "Sorry, delivery is not available to this address. Please contact 9600900258.";

export function parseQuantityToMl(
  quantity: string | number | null | undefined,
): number {
  if (quantity === null || quantity === undefined) return 0;
  if (typeof quantity === "number") return quantity;

  const normalized = quantity.toString().trim().toLowerCase();
  if (!normalized) return 0;

  const kgMatch = normalized.match(
    /^(\d+(?:\.\d+)?)\s*(kg|kilogram|kilograms)$/,
  );
  if (kgMatch) return Math.round(Number(kgMatch[1]) * 1000);

  const gMatch = normalized.match(/^(\d+(?:\.\d+)?)\s*(g|gram|grams|gm|gms)$/);
  if (gMatch) return Number(gMatch[1]);

  const liquidMl = liquidPackageMl(normalized);
  if (liquidMl !== null) return liquidMl;

  const bareNumberMatch = normalized.match(/^(\d+(?:\.\d+)?)$/);
  if (bareNumberMatch) return Number(bareNumberMatch[1]);

  const numberInTextMatch = normalized.match(/(\d+(?:\.\d+)?)/);
  if (numberInTextMatch) {
    const value = Number(numberInTextMatch[1]);
    if (normalized.includes("kg") || normalized.includes("l")) {
      return Math.round(value * 1000);
    }
    return value;
  }

  return 0;
}

export function liquidPackageMl(quantityKey: string): number | null {
  const match = quantityKey.trim().match(/^(\d+(?:\.\d+)?|\d+\s*\/\s*\d+)\s*(ml|millilit(?:re|er)s?|l|lit(?:re|er)s?)$/i);
  if (!match) return null;
  const [numerator, denominator = "1"] = match[1].split("/");
  const ml = Math.round(Number(numerator) / Number(denominator) * (match[2][0].toLowerCase() === "m" ? 1 : 1000));
  return Number.isSafeInteger(ml) && ml > 0 ? ml : null;
}

export function priceForLiquidPackage(litrePrice: number, ml: number): number {
  return Math.round(Math.round(litrePrice * 100) * ml / 1000) / 100;
}

/** The ml of an amount above 1 litre that needs no entry in the product: whole steps of 250 ml, up to 10 litres. Written "1.75 litre" or "1750 ml", so that orders hold no other spellings. */
export function largeSizeMl(quantityKey: string): number | null {
  const ml = liquidPackageMl(quantityKey);
  if (ml === null || ml <= 1000 || ml > 10000 || ml % 250 !== 0) return null;
  return quantityKey === `${ml / 1000} litre` || quantityKey === `${ml} ml` ? ml : null;
}

/** The 1 litre price times the litres, rounded up to a full rupee. The app has the same rule (distancePricing.ts). */
export function priceForLargeSize(litrePrice: number, ml: number): number {
  return Math.ceil((Math.round(litrePrice * 100) * ml) / 100000);
}

const keyWithMl = (keys: string[], ml: number) => keys.find((key) => liquidPackageMl(key) === ml);

/**
 * Where the price of a size comes from: its own entry in the product, or for an amount above
 * 1 litre the entry of 1 litre (then with `ml`). Null when the product cannot be sold in this size.
 */
export function productSizeSource(product: Product, quantityKey: string): { key: string; ml?: number } | null {
  if (product.quantities?.[quantityKey]) return { key: quantityKey };
  const ml = largeSizeMl(quantityKey);
  if (ml === null || !product.isRecurringOrder) return null;
  const keys = Object.keys(product.quantities ?? {});
  const listed = keyWithMl(keys, ml);
  if (listed) return { key: listed };
  const litre = keyWithMl(keys, 1000);
  return litre ? { key: litre, ml } : null;
}

/** The price of a size in a list of saved prices; an amount above 1 litre follows the 1 litre price in it. */
export function priceFromList(prices: Record<string, number> | undefined, quantityKey: string): number | undefined {
  if (!prices || prices[quantityKey] !== undefined) return prices?.[quantityKey];
  const ml = largeSizeMl(quantityKey);
  if (ml === null) return undefined;
  const listed = keyWithMl(Object.keys(prices), ml);
  if (listed) return prices[listed];
  const litre = keyWithMl(Object.keys(prices), 1000);
  return litre ? priceForLargeSize(prices[litre], ml) : undefined;
}

/** The snapshot with a price for each of these amounts above 1 litre. The prices it already has never change. */
export function withLargeSizes<T extends OrderPricingSnapshot | undefined>(snapshot: T, sizes: string[]): T {
  if (!snapshot) return snapshot;
  const missing = sizes.filter((size) => snapshot.quantityPrices[size] === undefined);
  const added = (prices: Record<string, number> | undefined) =>
    Object.fromEntries(missing.flatMap((size) => {
      const price = priceFromList(prices, size);
      return price === undefined ? [] : [[size, price]];
    }));
  const prices = added(snapshot.quantityPrices);
  if (Object.keys(prices).length === 0) return snapshot;
  return {
    ...snapshot,
    quantityPrices: { ...snapshot.quantityPrices, ...prices },
    ...(snapshot.basePrices ? { basePrices: { ...snapshot.basePrices, ...added(snapshot.basePrices) } } : {}),
  };
}

export function calculateDistanceKm(
  latitude1: number,
  longitude1: number,
  latitude2: number,
  longitude2: number,
): number {
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const latitudeDelta = toRadians(latitude2 - latitude1);
  const longitudeDelta = toRadians(longitude2 - longitude1);
  const value =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(toRadians(latitude1)) *
      Math.cos(toRadians(latitude2)) *
      Math.sin(longitudeDelta / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

/** Both new prices must be real numbers, base above 0 and highest not below base. Anything else is an old-format size. */
function getDistanceRulePrices(
  quantityPricing: QuantityPricing | undefined,
): { basePrice: number; highestPrice: number } | null {
  const basePrice = quantityPricing?.basePrice;
  const highestPrice = quantityPricing?.highestPrice;
  if (
    typeof basePrice !== "number" ||
    typeof highestPrice !== "number" ||
    !Number.isFinite(basePrice) ||
    !Number.isFinite(highestPrice) ||
    !(basePrice > 0) ||
    highestPrice < basePrice
  ) {
    return null;
  }
  return { basePrice, highestPrice };
}

export function resolveDistancePrice(
  quantityPricing: QuantityPricing | undefined,
  distanceKm: number | null,
  highestPriceKm: number | null,
) {
  const exceedsMaximum =
    distanceKm !== null &&
    quantityPricing?.maxDistanceKm != null &&
    distanceKm > Number(quantityPricing.maxDistanceKm);

  // New format: base price + distance amount. Only this path rounds the distance (inside priceForDistance).
  const rule = getDistanceRulePrices(quantityPricing);
  if (rule) {
    return {
      price: priceForDistance(
        rule.basePrice,
        rule.highestPrice,
        distanceKm,
        highestPriceKm,
      ),
      basePrice: rule.basePrice,
      isAvailable: !exceedsMaximum,
      matchedRange: null,
    };
  }

  const rows = quantityPricing?.distancePricing ?? [];
  const fallback = rows[rows.length - 1] ?? null;
  const normalizedDistance = distanceKm ?? 0;
  const match = rows.find((row) => {
    const minimum = Number(row.minKm ?? 0);
    const maximum = row.maxKm == null ? Infinity : Number(row.maxKm);
    return normalizedDistance >= minimum && normalizedDistance <= maximum;
  });
  const row = match ?? fallback;

  return {
    price: Number(row?.price ?? 0),
    isAvailable:
      rows.length > 0 &&
      !exceedsMaximum &&
      (distanceKm === null || Boolean(match)),
    matchedRange: match
      ? { minKm: match.minKm, maxKm: match.maxKm }
      : null,
  };
}

/** The estimate until the real price is known: the admin's default, else the highest price, so the real one is not higher. */
export function defaultSubscriptionPrice(pricing?: QuantityPricing): number | null {
  if (!pricing) return null;
  const prices = (pricing.distancePricing ?? []).map(({ price }) => price).filter(Number.isFinite);
  return pricing.defaultPrice ?? getDistanceRulePrices(pricing)?.highestPrice ??
    (prices.length ? Math.max(...prices) : null);
}

export function resolveProductQuantityPrice(
  product: Product,
  quantityKey: string,
  distanceKm: number | null,
  highestPriceKm: number | null,
) {
  const pricing = product.quantities?.[quantityKey];
  if (!pricing) return { price: null, isAvailable: false };
  const resolved = resolveDistancePrice(pricing, distanceKm, highestPriceKm);
  return {
    price: resolved.isAvailable ? resolved.price : null,
    isAvailable: resolved.isAvailable,
    matchedRange: resolved.matchedRange,
    ...("basePrice" in resolved && resolved.isAvailable
      ? { basePrice: resolved.basePrice }
      : {}),
  };
}

export function buildQuantityPriceSnapshot(
  product: Product,
  distanceKm: number | null,
  highestPriceKm: number | null,
): Record<string, number> {
  return Object.fromEntries(
    Object.keys(product.quantities ?? {}).flatMap((quantityKey) => {
      const resolved = resolveProductQuantityPrice(
        product,
        quantityKey,
        distanceKm,
        highestPriceKm,
      );
      return resolved.price === null ? [] : [[quantityKey, resolved.price]];
    }),
  );
}

/** Base price of each available new-format size. Old-format sizes have none. */
export function buildBasePriceSnapshot(
  product: Product,
  distanceKm: number | null,
  highestPriceKm: number | null,
): Record<string, number> {
  return Object.fromEntries(
    Object.keys(product.quantities ?? {}).flatMap((quantityKey) => {
      const resolved = resolveProductQuantityPrice(
        product,
        quantityKey,
        distanceKm,
        highestPriceKm,
      );
      return "basePrice" in resolved && resolved.basePrice !== undefined
        ? [[quantityKey, resolved.basePrice]]
        : [];
    }),
  );
}

export function generateAvailableDates(
  startDate: number | Date | string,
  orderDays: number,
) {
  const orderDay = dayjs(startDate).startOf("day");
  const today = dayjs();
  const dates: { label: string; value: string }[] = [];

  for (let i = 0; i < orderDays; i++) {
    const deliveryDay = orderDay.add(i, "day");
    if (deliveryDay.isBefore(today, "day")) {
      continue;
    }
    dates.push({
      label: deliveryDay.format("ddd, DD MMM"),
      value: deliveryDay.format("YYYY-MM-DD"),
    });
  }

  return dates;
}

type DeliveryStatusMap = NonNullable<Order["deliveryStatus"]>;

/** The time of day of a one-time order. Null for subscriptions and for older one-time orders, which have none. */
export function oneTimeSlotOf(order: Pick<Order, "isRecurring" | "routineType">): DeliverySlot | null {
  return !order.isRecurring && (order.routineType === "morning" || order.routineType === "evening")
    ? order.routineType
    : null;
}

/** How many pieces a one-time order has. An older text such as "500 g" is one piece. */
export const pieceCount = (quantity: unknown) => {
  const count = Number(quantity);
  return Number.isFinite(count) && count > 0 ? count : 1;
};

/** A one-time order as one delivery on `date`, in the fields that a subscription uses for its deliveries. */
export function withOneTimeDelivery(order: Order, date: string): Order {
  const slot = oneTimeSlotOf(order);
  if (!slot) return order;
  const quantity = order.orderItems.reduce((sum, item) => sum + pieceCount(item.quantity), 0);
  return {
    ...order,
    activationDate: istDayStartMs(date),
    deliveryDates: { [date]: { [slot]: quantity } },
    deliveryStatus: {
      [date]: { [slot]: { status: "pending", quantity, deliveredBy: null, deliveredAt: null, note: null } },
    },
  };
}

export function calculateDeliveredMetrics(
  order: Order,
  deliveryStatus: DeliveryStatusMap,
) {
  const item = order.orderItems?.[0];
  if (!item) return { quantity: 0, price: 0 };

  // A one-time order comes as a whole: all its products are due, or nothing.
  const oneTimeSlot = oneTimeSlotOf(order);
  if (oneTimeSlot) {
    const delivered = Object.values(deliveryStatus).find((day) => day[oneTimeSlot]?.status === "delivered");
    return delivered
      ? { quantity: Number(delivered[oneTimeSlot]?.quantity ?? 0), price: order.totalPrice }
      : { quantity: 0, price: 0 };
  }

  const packageQuantity = parseQuantityToMl(item.quantity);
  return Object.entries(deliveryStatus).reduce(
    (total, [date, status]) => {
      const scheduled = order.deliveryDates?.[date];
      if (!scheduled) return total;

      const deliveredSlot = (slot: "morning" | "evening") => {
        if (status[slot]?.status !== "delivered") {
          return { quantity: 0, price: 0 };
        }
        const quantity = scheduled[slot] ?? 0;
        if (quantity <= 0) return { quantity: 0, price: 0 };
        const unitPrice = Number(status[slot]?.unitPrice);
        const quantityKey =
          status[slot]?.quantityKey ?? item.quantityKey ?? String(item.quantity);
        const snapshotPrice = order.pricingSnapshot?.quantityPrices?.[quantityKey];
        const price =
          Number.isFinite(unitPrice) && unitPrice >= 0
            ? unitPrice
            : snapshotPrice !== undefined &&
                Number.isFinite(Number(snapshotPrice))
              ? Number(snapshotPrice)
              : packageQuantity > 0
                ? (quantity / packageQuantity) * Number(item.price ?? 0)
                : 0;
        return { quantity, price };
      };

      const morning = deliveredSlot("morning");
      const evening = deliveredSlot("evening");
      return {
        quantity: total.quantity + morning.quantity + evening.quantity,
        price: total.price + morning.price + evening.price,
      };
    },
    { quantity: 0, price: 0 },
  );
}

export function calculateScheduledItemsTotal(order: Order): number | null {
  const item = order.orderItems?.[0];
  const packageQuantity = parseQuantityToMl(item?.quantity);
  const unitPrice = Number(item?.price);
  const scheduledDates = Object.entries(order.deliveryDates ?? {});

  if (
    !item ||
    packageQuantity <= 0 ||
    !Number.isFinite(unitPrice) ||
    scheduledDates.length === 0
  ) {
    return null;
  }

  const scheduledSlotPrices = scheduledDates.reduce((total, [date, slots]) => {
    const priceForSlot = (slot: "morning" | "evening") => {
      if (order.cancelledDates?.[date]?.[slot] ||
          order.deliveryStatus?.[date]?.[slot]?.status === "not_activated") return 0;
      const quantity = slots[slot] ?? 0;
      if (quantity <= 0) return 0;
      const deliveryStatus = order.deliveryStatus?.[date]?.[slot];
      const savedUnitPrice = Number(deliveryStatus?.unitPrice);
      if (Number.isFinite(savedUnitPrice) && savedUnitPrice >= 0) {
        return savedUnitPrice;
      }
      const quantityKey =
        deliveryStatus?.quantityKey ??
        item.quantityKey ??
        String(item.quantity);
      const snapshotPrice = order.pricingSnapshot?.quantityPrices?.[quantityKey];
      if (Number.isFinite(Number(snapshotPrice)) && snapshotPrice != null) {
        return Number(snapshotPrice);
      }
      return packageQuantity > 0 ? (quantity / packageQuantity) * unitPrice : 0;
    };
    return total + priceForSlot("morning") + priceForSlot("evening");
  }, 0);

  return Math.round(scheduledSlotPrices * 100) / 100;
}

export function isDeliveryPlanComplete(
  order: Order,
  deliveryStatus: DeliveryStatusMap,
): boolean {
  const scheduledSlots = Object.entries(order.deliveryDates ?? {}).flatMap(
    ([date, slots]) =>
      (["morning", "evening"] as const).flatMap((slot) =>
        Number(slots[slot] ?? 0) > 0 ? [{ date, slot }] : [],
      ),
  );

  if (scheduledSlots.length === 0) {
    const expectedSlots =
      order.routineType === "both"
        ? (["morning", "evening"] as const)
        : order.routineType
          ? ([order.routineType] as const)
          : (["morning", "evening"] as const);
    const completedDays = new Set<string>();
    const days = new Set([
      ...Object.keys(deliveryStatus),
      ...Object.keys(order.cancelledDates ?? {}),
    ]);
    for (const date of days) {
      const dayComplete = expectedSlots.every(
        (slot) =>
          deliveryStatus[date]?.[slot]?.status === "delivered" ||
          deliveryStatus[date]?.[slot]?.status === "skipped" ||
          order.cancelledDates?.[date]?.[slot] === true,
      );
      if (dayComplete) completedDays.add(date);
    }
    return Boolean(
      order.durationDays && completedDays.size >= order.durationDays,
    );
  }

  return scheduledSlots.every(({ date, slot }) => {
    const status = deliveryStatus[date]?.[slot]?.status;
    return (
      status === "delivered" ||
      status === "skipped" ||
      order.cancelledDates?.[date]?.[slot] === true
    );
  });
}

export function reconcileDeliverySchedule(
  order: Order,
  activationDate: number,
): NonNullable<Order["deliveryStatus"]> {
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};

  Object.entries(order.deliveryDates ?? {}).forEach(([dateKey, slots]) => {
    const existingStatus = order.deliveryStatus?.[dateKey] ?? {};
    const dateIsActive = !isBeforeActivation(dateKey, activationDate);
    const statusEntry: NonNullable<Order["deliveryStatus"]>[string] = {};

    (Object.keys(slots) as Array<"morning" | "evening">).forEach((slot) => {
      const previous = existingStatus[slot];
      const status = previous?.status;
      statusEntry[slot] = {
        ...(previous ?? {
          deliveredBy: "N/A",
          deliveredAt: null,
          note: "N/A",
        }),
        status:
          status === "skipped" || status === "delivered"
            ? status
            : dateIsActive
              ? "pending"
              : "not_activated",
      };
    });

    deliveryStatus[dateKey] = statusEntry;
  });

  return deliveryStatus;
}

/** What a delivery needs from an address: copied into an order when the address is approved. */
export function deliveryFieldsOf(address: Address) {
  return {
    customName: address.customName,
    contactName: address.contactName,
    phoneNumber: address.phoneNumber,
    houseNumber: address.houseNumber,
    locality: address.locality,
    landmark: address.landmark,
    city: address.city,
    state: address.state,
    country: address.country,
    postalCode: address.postalCode,
    latitude: address.latitude,
    longitude: address.longitude,
    addressType: address.addressType,
  };
}

/**
 * An order that waited for its address to be approved starts now: in progress, activation
 * on the later of the wished start and today (an IST day), its delivery rows reconciled
 * with that day. The address copy takes the saved address's text and point (F1), the price
 * the customer agreed to stays. Pure: the order that is passed in is not changed.
 */
export function activateApprovedOrder(
  order: Order,
  address: Address,
  now: Date,
): { order: Order; activationDate: number } {
  const nowIso = now.toISOString();
  const oneTimeSlot = oneTimeSlotOf(order);
  const activationDate = oneTimeSlot
    ? istDayStartMs(nextDeliveryDate(oneTimeSlot, now))
    : Math.max(order.requestedStartDate ?? 0, istDayStartMs(businessToday(now)));
  const deliveryStatus = order.isRecurring
    ? reconcileDeliverySchedule(order, activationDate)
    : order.deliveryStatus;
  const next: Order = {
    ...order,
    address: {
      ...order.address,
      ...deliveryFieldsOf(address),
      isApproved: "approved",
      updatedAt: nowIso,
    },
    activationDate,
    status: "in-progress",
    updatedAt: nowIso,
    ...(deliveryStatus ? { deliveryStatus } : {}),
  };
  delete next.requestedStartDate;
  return {
    order: oneTimeSlot ? withOneTimeDelivery(next, businessToday(new Date(activationDate))) : next,
    activationDate,
  };
}

export function paymentConfirmationBody(
  orderItems: Array<{ productName?: string }>,
): string {
  const productNames = [
    ...new Set(orderItems.map((item) => item.productName).filter(Boolean)),
  ].join(", ");
  return productNames
    ? `Your payment for ${productNames} has been confirmed. Thank you for choosing Mahaas!`
    : "Your payment has been confirmed. Thank you for choosing Mahaas!";
}

export function buildDefaultSlotStatus(
  quantity: number,
  quantityKey: string | undefined,
  unitPrice: number,
  bottles?: { "500": number; "750": number; "1000": number },
  totalBottles?: number,
): DeliveryStatusValue {
  return {
    status: "pending",
    quantity,
    ...(quantityKey ? { quantityKey } : {}),
    ...(bottles ? { bottles: { ...bottles } } : {}),
    ...(totalBottles !== undefined ? { totalBottles } : {}),
    unitPrice,
    deliveredBy: "N/A",
    deliveredAt: null,
    note: "N/A",
  };
}
