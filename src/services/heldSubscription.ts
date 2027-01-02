import { AppError } from "../middleware/errorHandler";
import { Address, DeliverySlot, Order } from "../models/domain";
import { productRepository } from "../repositories/productRepository";
import { priceSlotBottlePlan, resolveBottlePriceFromMap } from "../utils/milkBottles";
import { activateApprovedOrder, calculateScheduledItemsTotal } from "../utils/pricing";
import { slotCutoffMs } from "../utils/schedule";
import { buildOrderPricingSnapshot, getDeliveryDistance } from "./pricingService";

// A subscription on hold: placed on an address that was not approved yet. What it costs once
// every address is approved, and how it is started.

/** Every size an order uses: its own, that of the evening and those of single deliveries. */
export const sizesOfOrder = (order: Order): string[] => {
  const item = order.orderItems[0];
  return [...new Set([
    item.quantityKey ?? String(item.quantity),
    order.eveningQuantityKey,
    ...Object.values(order.deliveryStatus ?? {}).flatMap((day) => [day.morning?.quantityKey, day.evening?.quantityKey]),
  ].filter((size): size is string => Boolean(size)))];
};

export type HeldPricingQuote = {
  order: Order;
  ready: boolean;
  next?: Order;
  breakdown?: Record<DeliverySlot, Record<string, { unitPrice: number; deliveries: number }>>;
  firstDelivery?: { date: string; slot: DeliverySlot };
};

export const isHeldSubscription = (order: Order) =>
  order.status === "pending" && order.pricingAcceptanceRequired === true;

/**
 * The approved prices and the started order (`next`) of a subscription on hold. `address` and
 * `evening` are the addresses as they are saved now; not ready while one is not approved.
 */
export async function priceHeldSubscription(
  order: Order,
  address: Address | null,
  evening: Address | null,
  now: Date,
  options: { allowOutOfStock?: boolean } = {},
): Promise<HeldPricingQuote> {
  const withAddresses = { ...order, address: address ?? order.address, eveningAddress: evening ?? order.eveningAddress };
  if (address?.isApproved !== "approved" || (order.eveningAddress && evening?.isApproved !== "approved")) {
    return { order: withAddresses, ready: false };
  }

  const item = order.orderItems[0];
  const product = (await productRepository.getByIds([item.productId]))[0];
  if (!product || (product.isOutOfStock && !options.allowOutOfStock) ||
      (product.deletedAt && new Date(product.deletedAt) <= now)) {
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
}

export type HeldStart =
  | { state: "started"; order: Order; firstDate: string }
  /** The other address of the order is not approved yet. */
  | { state: "waiting" }
  /** The other address of the order was declined; the customer has to change it. */
  | { state: "declined" }
  /** The item is gone, a size has no price, or no delivery day is left. */
  | { state: "blocked"; reason: string };

/**
 * Starts a subscription on hold because an admin approved its address. Nobody confirms the
 * price any more, so an item that is only out of stock for now does not stop it. What cannot
 * start stays on hold: it must not stop the approval of the address. Nothing is saved here.
 */
export async function startHeldSubscription(
  order: Order,
  address: Address | null,
  evening: Address | null,
  now: Date,
): Promise<HeldStart> {
  try {
    const { ready, next, firstDelivery } = await priceHeldSubscription(order, address, evening, now, { allowOutOfStock: true });
    if (!next) return { state: [address, evening].some((one) => one?.isApproved === "declined") ? "declined" : "waiting" };
    if (!ready || !firstDelivery) return { state: "blocked", reason: "Its delivery days have passed." };
    return { state: "started", order: next, firstDate: firstDelivery.date };
  } catch (error) {
    // Only what is known to be about this order; a broken database must stop the approval.
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
    console.warn(`Subscription ${order.id} stays on hold after the approval: ${error.code}`);
    return { state: "blocked", reason: error.message };
  }
}
