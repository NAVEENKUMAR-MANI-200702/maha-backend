import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  Address,
  ChangeRecord,
  DeliverySlot,
  Order,
  OrderPricingSnapshot,
  UserRole,
} from "../models/domain";
import {
  ChangeAlreadyRecordedError,
  OrderConflictError,
  orderRepository,
  withOrderRetry,
} from "../repositories/orderRepository";
import { userRepository } from "../repositories/userRepository";
import { ADDRESS_DECLINED_MESSAGE, largeSizeMl, liquidPackageMl, priceForLargeSize, withLargeSizes } from "../utils/pricing";
import {
  AddressQuote,
  AddressRecordFields,
  ApplyOptions,
  applyAddressChange,
  applyCancelAddress,
  applyDayChange,
  addressText,
  applyPlanChange,
  assertOrderAccess,
  assertOrderOpen,
  buildChangeRecord,
  ChangeSummary,
  countDeliveries,
  DayChange,
  isSameAddress,
  orderUnitPrice,
  PlanChange,
  sameMapPoint,
  sameTotal,
  scheduledTotalOf,
  settleAddressRequest,
  SettleOutcome,
  sizesForAddressChange,
  slotQuantityKey,
} from "../utils/subscriptionChange";
import {
  BOTTLE_SIZES_ML,
  type BottleSizeKey,
  bottleLabelForMl,
  buildSlotBottlePlan,
  resolveBottlePriceFromMap,
} from "../utils/milkBottles";
import { configService } from "./configService";
import { notificationService } from "./notificationService";
import {
  ADDRESS_NOT_FOUND_MESSAGE,
  buildOrderPricingSnapshot,
  priceOrder,
  priceSizeForOrder,
} from "./pricingService";

// Changes to a running subscription (plan v6, slice S2): day changes. One request is:
// read the order, check who and what, calculate with the pure rules, then save order,
// payment amount, agent-list rows and the history record in ONE transaction. A clash with
// another writer reads the order again and tries again (withOrderRetry). Messages to
// people come after the save, never inside the retry.

export interface ChangeParams {
  orderId: string;
  requesterUid: string;
  requesterRole: UserRole;
  /** 8-64 letters, digits and "-". The same id again is a replay: no second change. */
  requestId: string;
  /** What the person saw in the preview. Missing for the old /skip and /restore endpoints. */
  scheduleVersion?: number;
  totalPrice?: number;
  change: DayChange;
  /** Old endpoints only: see ApplyOptions. */
  lenient?: boolean;
}

export interface ChangeResult {
  order: Order;
  changed: boolean;
  replayed: boolean;
  summary: ChangeSummary;
}

const orderChanged = () =>
  new AppError(
    "This order was just changed. Please check it and try again.",
    409,
    "ORDER_CHANGED",
  );

/** The order as the save left it: the saved copy carries the revision it was read with, so it is one behind. */
const asStored = (saved: Order, read: Order): Order => ({
  ...saved,
  revision: (read.revision ?? 0) + 1,
});

function summaryOfRecord(record: ChangeRecord, order: Order): ChangeSummary {
  const now = countDeliveries(order);
  return {
    removed: record.removed ?? [],
    added: record.added ?? [],
    deliveriesBefore: record.deliveriesBefore ?? now,
    deliveriesAfter: record.deliveriesAfter ?? now,
    totalBefore: record.totalBefore,
    totalAfter: record.totalAfter,
    ...(record.priceBefore !== undefined ? { priceBefore: record.priceBefore } : {}),
    ...(record.priceAfter !== undefined ? { priceAfter: record.priceAfter } : {}),
    ...(record.type === "address" && record.fromDate ? { firstDate: record.fromDate } : {}),
    ...(record.type === "address_requested" ? { needsApproval: true } : {}),
  };
}

// Messages after a saved change (plan v6, slice S6, D13). One push to the customer (not stored in
// the app) and one message to the admins (push + in-app) per saved change, sent after the save and
// never inside the retry block. The agent gets none. A failed message never undoes the change.

export interface ChangeMessage {
  title: string;
  body: string;
  type: string;
  /** Results of an address request are stored in the customer's list: the customer waits for them. */
  persistInApp: boolean;
  addressId?: string;
  /** "Mahaas changed your subscription." comes first. */
  byAdmin?: boolean;
}

const money = (amount: number) =>
  `₹${Number(amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dayLabel = (date: string) => dayjs(date).format("D MMM");

/** "24 Dec morning, 25 Dec morning and evening" */
function refsText(refs: { date: string; slot: DeliverySlot }[]): string {
  const byDate = new Map<string, DeliverySlot[]>();
  for (const ref of refs) byDate.set(ref.date, [...(byDate.get(ref.date) ?? []), ref.slot]);
  return [...byDate.entries()]
    .map(([date, slots]) => `${dayLabel(date)} ${slots.join(" and ")}`)
    .join(", ");
}

const FREQUENCY_LABEL: Record<string, string> = {
  daily: "Every day",
  alternate: "Alternate days",
  weekdays: "Selected days",
  custom: "Custom dates",
};

const routineLabel = (order: Order) =>
  order.routineType === "both" ? "morning and evening" : (order.routineType ?? "morning");

const updated = (body: string, type: string): ChangeMessage => ({
  title: "Delivery updated",
  body,
  type,
  persistInApp: false,
});

/** The customer's text for a saved change; `order` is the order as saved, `summary` the change's summary. */
function messageFor(order: Order, change: DayChange, summary: ChangeSummary): ChangeMessage {
  const total = `New total ${money(summary.totalAfter)}.`;
  switch (change.type) {
    case "skip":
      return updated(`Skipped: ${refsText(summary.removed)}. ${total}`, "delivery_skipped");
    case "restore":
      return updated(`Restored: ${refsText(summary.added)}. ${total}`, "delivery_restored");
    case "add":
      return updated(`Added: ${refsText(summary.added)}. ${total}`, "subscription_changed");
    case "move":
      return updated(
        `Moved: ${refsText(summary.removed)} to ${dayLabel(change.toDate)}. ${total}`,
        "subscription_changed",
      );
    case "plan": {
      const sizes = (summary.quantities ?? []).map((entry) =>
        `${entry.slot} ${entry.before ? `${entry.before} to ` : ""}${entry.after}`);
      const plan = [FREQUENCY_LABEL[order.schedule?.frequency ?? "daily"], routineLabel(order), ...sizes].join(", ");
      const onlySizes = sizes.length > 0 && !change.frequency && !change.routineType;
      return {
        title: "Delivery plan updated",
        body: `${onlySizes ? `Quantity changed: ${sizes.join(", ")}` : plan}, from ${dayLabel(change.fromDate)}. ${total}`,
        type: "subscription_changed",
        persistInApp: false,
      };
    }
    case "cancelAddress":
      return updated(
        "The request for a new address was cancelled. We deliver to your current address.",
        "subscription_changed",
      );
    case "address":
      if (summary.needsApproval) {
        return {
          title: "Address change requested",
          body: "We deliver to your current address until the new one is approved.",
          type: "subscription_changed",
          persistInApp: false,
        };
      }
      return addressAppliedMessage(order, summary, false);
  }
}

function addressAppliedMessage(order: Order, summary: ChangeSummary, stored: boolean, address = order.address): ChangeMessage {
  const from = summary.firstDate
    ? `From ${dayLabel(summary.firstDate)}${summary.firstSlot ? ` ${summary.firstSlot}` : ""} we deliver to`
    : "We deliver to";
  const price = summary.priceAfter !== undefined ? ` ${money(summary.priceAfter)} per delivery.` : "";
  return {
    title: "Delivery address changed",
    body: `${from} ${addressText(address)}.${price}`,
    type: stored ? "address_approval" : "subscription_changed",
    persistInApp: stored,
    ...(stored ? { addressId: address.id } : {}),
  };
}

/** The customer's text when an admin decided on a waiting address request (stored in the app list). */
export function settledAddressMessage(
  outcome: SettleOutcome,
  order: Order,
  summary: ChangeSummary,
  addressId: string,
): ChangeMessage {
  if (outcome === "applied") {
    const evening = order.address.id !== addressId && order.eveningAddress?.id === addressId ? order.eveningAddress : undefined;
    return addressAppliedMessage(order, summary, true, evening);
  }
  if (outcome === "declined") {
    return {
      title: "New address not approved",
      body: "Your deliveries continue to your current address.",
      type: "address_declined",
      persistInApp: true,
      addressId,
    };
  }
  return {
    title: "Address approved",
    body: "There were no deliveries left to change in this subscription.",
    type: "address_approval",
    persistInApp: true,
    addressId,
  };
}

/** One push to the customer and one message to the admins. Each is tried on its own; none can fail the caller. */
export async function sendChangeMessages(params: {
  order: Order;
  message: ChangeMessage;
  /** The admin who made or decided the change; named in the admin message. */
  adminName?: string;
}): Promise<void> {
  const { order, message } = params;
  // The profile is read once; both sends then run at the same time, so the reply waits for the
  // slower one and not for the sum of both (still awaited: Lambda may freeze work after the reply).
  let customer: Awaited<ReturnType<typeof userRepository.getProfileById>> | undefined;
  let profileError: unknown;
  try {
    customer = await userRepository.getProfileById(order.userId);
  } catch (error) {
    profileError = error;
  }
  const customerName = customer?.name ?? "User";
  await Promise.allSettled([
    (async () => {
      try {
        if (profileError) throw profileError;
        await notificationService.notifyUser({
          userId: order.userId,
          userToken: customer?.notificationToken,
          title: message.title,
          body: message.byAdmin ? `Mahaas changed your subscription. ${message.body}` : message.body,
          type: message.type,
          orderId: order.id,
          ...(message.addressId ? { addressId: message.addressId, orderIds: [order.id] } : {}),
          persistInApp: message.persistInApp,
          retry: true,
        });
      } catch (error) {
        console.warn("Change saved, but the customer message failed:", error);
      }
    })(),
    (async () => {
      try {
        await notificationService.notifyAdmins({
          title: `${customerName} - Subscription changed`,
          body: params.adminName
            ? `${message.body.replace(/\.$/, "")}, by ${params.adminName}.`
            : message.body,
          type: message.type,
          orderId: order.id,
          retry: true,
        });
      } catch (error) {
        console.warn("Change saved, but the admin message failed:", error);
      }
    })(),
  ]);
}

async function adminNameOf(uid: string, role: UserRole, known?: string): Promise<string | undefined> {
  if (role !== "admin") return undefined;
  if (known) return known;
  return (await userRepository.getProfileById(uid))?.name ?? "an admin";
}

async function notifyAfterChange(
  order: Order,
  change: DayChange,
  summary: ChangeSummary,
  requester: { uid: string; role: UserRole; name?: string },
) {
  try {
    const byAdmin = requester.role === "admin" && requester.uid !== order.userId;
    await sendChangeMessages({
      order,
      message: { ...messageFor(order, change, summary), byAdmin },
      adminName: byAdmin ? await adminNameOf(requester.uid, requester.role, requester.name) : undefined,
    });
  } catch (error) {
    console.warn("Change saved, but notifications failed:", error);
  }
}

export interface AppliedChange {
  order: Order;
  summary: ChangeSummary;
  changed: boolean;
  /** What the history record adds to the common fields (and its type, when it is not the type of the change). */
  record: Partial<AddressRecordFields> & {
    toDate?: string;
    planBefore?: string;
    planAfter?: string;
  };
}

const addressTooFar = () =>
  new AppError(
    "We do not deliver to this address. Your current address stays the same.",
    422,
    "ADDRESS_TOO_FAR",
  );

/**
 * What a new address means for the order: the saved address, and (when its map point is not
 * the order's) the delivery area and the prices at the new distance, from today's product
 * prices (D26). Too far, or outside the area, is refused and nothing is changed (D23).
 */
async function quoteAddress(
  order: Order,
  address: Address,
  now: Date,
  edited: { slot?: "evening" } | null = null,
): Promise<AddressQuote> {
  const slot = edited?.slot ? { slot: edited.slot } : {};
  const current = edited?.slot ? (order.eveningAddress ?? order.address) : order.address;
  if (sameMapPoint(current, address)) return { address, ...slot, pricing: null };

  try {
    await configService.matchCoverageArea(address);
  } catch (error) {
    if ((error as { code?: string }).code === "ADDRESS_OUTSIDE_COVERAGE") throw addressTooFar();
    throw error;
  }

  const item = order.orderItems[0];
  const ownSize = slotQuantityKey(order, edited?.slot ?? "morning");
  let priced;
  try {
    priced = await priceOrder(
      order.userId,
      address.id,
      sizesForAddressChange(order, now, edited?.slot).map((size) => ({
        productId: item.productId,
        quantityKey: size,
        quantity: size,
        price: 0,
        totalPrice: 0,
      })),
      "address-change",
      edited ? address : undefined,
    );
  } catch (error) {
    if ((error as { code?: string }).code === "DELIVERY_UNAVAILABLE") throw addressTooFar();
    throw error;
  }
  const own = priced.items.find((pricedItem) => pricedItem.quantityKey === ownSize);
  const product = priced.products.get(item.productId);
  if (!own || !product) {
    throw new AppError("This item or size is no longer available.", 400, "QUANTITY_UNAVAILABLE");
  }
  return {
    address,
    ...slot,
    pricing: {
      price: own.price,
      ...(own.basePrice !== undefined ? { basePrice: own.basePrice } : {}),
      snapshot: buildOrderPricingSnapshot(
        product, priced.distanceKm, priced.center, address, false, priced.items.map((entry) => entry.quantityKey as string),
      ),
    },
  };
}

async function applyAddress(
  order: Order,
  change: { addressId: string },
  now: Date,
  actor: { uid: string; role: UserRole },
): Promise<AppliedChange> {
  const address = await userRepository.getAddressById(order.userId, change.addressId);
  if (!address) throw new AppError(ADDRESS_NOT_FOUND_MESSAGE, 404, "ADDRESS_NOT_FOUND");
  if (address.isApproved === "declined") {
    throw new AppError(ADDRESS_DECLINED_MESSAGE, 400, "ADDRESS_DECLINED");
  }
  if (isSameAddress(order.address, address)) {
    // The current address picked again takes a waiting request back.
    if (order.pendingAddressChange) return applyCancelAddress(order, now);
    throw new AppError("This is already the delivery address.", 400, "SAME_ADDRESS");
  }
  return applyAddressChange(order, await quoteAddress(order, address, now), now, actor);
}

/**
 * The customer edited an address in the address book that a running subscription uses. The order
 * keeps its address and price; the edited address waits for the admin, as with "Change address".
 */
export async function requestEditedAddress(order: Order, edited: Address, now: Date): Promise<AppliedChange> {
  const slot = order.address.id !== edited.id && order.eveningAddress?.id === edited.id
    ? { slot: "evening" as const } : {};
  const inUse = slot.slot ? order.eveningAddress! : order.address;
  // Edited back to what the order already has: nothing to wait for.
  if (isSameAddress(inUse, edited)) return applyCancelAddress(order, now);
  let quote: AddressQuote;
  try {
    quote = await quoteAddress(order, edited, now, slot);
  } catch (error) {
    // Out of stock or no longer sold: the address can still be edited, the price stays
    // unless the admin types another one.
    if (!["PRODUCT_NOT_FOUND", "QUANTITY_UNAVAILABLE"].includes(String((error as { code?: string }).code))) throw error;
    quote = { address: edited, ...slot, pricing: null };
  }
  return applyAddressChange(order, quote, now, { uid: order.userId, role: "user" });
}

/** The line in the order's history for an edit in the address book. */
export function editedAddressRecord(before: Order, applied: AppliedChange, now: Date): ChangeRecord {
  const { type, ...fields } = applied.record;
  return buildChangeRecord({
    id: randomUUID(),
    order: before,
    type: type as ChangeRecord["type"],
    now,
    requesterUid: before.userId,
    requesterRole: "user",
    summary: applied.summary,
    ...fields,
  });
}

/** The same messages as "Change address", after an edit in the address book was saved. */
export async function notifyEditedAddress(applied: AppliedChange, addressId: string): Promise<void> {
  const change = applied.order.pendingAddressChange
    ? { type: "address" as const, addressId }
    : { type: "cancelAddress" as const };
  await notifyAfterChange(applied.order, change, applied.summary, { uid: applied.order.userId, role: "user" });
}

/** The order's price snapshot with a price for every new size it has none for; undefined when it has them all. */
async function snapshotForSizes(order: Order, change: PlanChange): Promise<OrderPricingSnapshot | undefined> {
  let pricingSnapshot: OrderPricingSnapshot | undefined;
  for (const slot of ["morning", "evening"] as const) {
    const size = change.quantities?.[slot];
    // A separate evening address has only the prices agreed for it, as with one delivery.
    if (!size || (slot === "evening" && order.eveningPricingSnapshot)) continue;
    const current = pricingSnapshot ? { ...order, pricingSnapshot } : order;
    if (orderUnitPrice(current, size, slot) !== null) continue;
    pricingSnapshot = (await priceSizeForOrder(current, size)).pricingSnapshot;
  }
  return pricingSnapshot;
}

/**
 * The order with a price for new amounts above 1 litre in its other price lists too: that of a
 * separate evening address and that of an address that waits for approval.
 */
function withLargeSizesEverywhere(order: Order, sizes: string[]): Order {
  const waiting = order.pendingAddressChange;
  return {
    ...order,
    ...(order.eveningPricingSnapshot
      ? { eveningPricingSnapshot: withLargeSizes(order.eveningPricingSnapshot, sizes) } : {}),
    ...(waiting?.pricingSnapshot
      ? { pendingAddressChange: { ...waiting, pricingSnapshot: withLargeSizes(waiting.pricingSnapshot, sizes) } } : {}),
  };
}

/**
 * Before a waiting address is settled: amounts above 1 litre get the 1 litre price that will
 * count, the one the admin typed or else the one of the request. They are not in the admin's list.
 */
function withReviewedLargeSizes(order: Order, address: Address, now: Date): Order {
  const waiting = order.pendingAddressChange;
  if (!waiting || waiting.address.id !== address.id) return order;
  const sizes = sizesForAddressChange(order, now, waiting.slot).filter((size) => largeSizeMl(size) !== null);
  if (sizes.length === 0) return order;
  const reviewed = address.deliveryPricing;
  const typed = Object.fromEntries([
    ...(reviewed?.litrePrices?.length ? reviewed.approvedPrices ?? [] : []),
    ...(reviewed?.overrides ?? []),
  ].filter((entry) => entry.productId === order.orderItems[0]?.productId).map((entry) => [entry.quantityKey, entry.price]));
  const litre = Object.keys(typed).find((key) => liquidPackageMl(key) === 1000);
  // The product may list the same amount under another name ("1750 ml" for "1.75 litre").
  const sameAmount = Object.fromEntries(sizes.flatMap((size) => {
    const key = size in typed ? size : Object.keys(typed).find((name) => liquidPackageMl(name) === largeSizeMl(size));
    return key ? [[size, typed[key]]] : [];
  }));
  const before = waiting.pricingSnapshot ??
    (litre ? (waiting.slot === "evening" ? order.eveningPricingSnapshot : undefined) ?? order.pricingSnapshot : undefined);
  if (!before) return order;
  // Only prices that were worked out from the old 1 litre price follow the new one; a listed size keeps its own.
  const oldLitre = Object.keys(before.quantityPrices).find((key) => liquidPackageMl(key) === 1000);
  const followsLitre = (size: string) => oldLitre !== undefined &&
    before.quantityPrices[size] === priceForLargeSize(before.quantityPrices[oldLitre], largeSizeMl(size)!);
  const replaced = sizes.filter((size) => size in sameAmount ||
    (litre && size in before.quantityPrices && followsLitre(size)));
  const without = (prices: Record<string, number>) =>
    Object.fromEntries(Object.entries(prices).filter(([size]) => !replaced.includes(size)));
  const pricingSnapshot = withLargeSizes({
    ...before,
    quantityPrices: { ...without(before.quantityPrices), ...typed, ...sameAmount },
    // A typed price has no split into base price and distance amount.
    ...(before.basePrices ? { basePrices: without(before.basePrices) } : {}),
  }, sizes);
  if (pricingSnapshot.basePrices) pricingSnapshot.basePrices = without(pricingSnapshot.basePrices);
  const own = slotQuantityKey(order, waiting.slot ?? "morning");
  const price = largeSizeMl(own) !== null ? pricingSnapshot.quantityPrices[own] : undefined;
  const next = { ...waiting, pricingSnapshot, ...(price !== undefined ? { price } : {}) };
  if (replaced.includes(own)) delete next.basePrice;
  return { ...order, pendingAddressChange: next };
}

/** Works out one change with the pure rules. Nothing is read from the clock here: `now` comes in. */
async function applyChange(
  order: Order,
  change: DayChange,
  now: Date,
  options: ApplyOptions,
  actor: { uid: string; role: UserRole },
): Promise<AppliedChange> {
  if (change.type === "address") return applyAddress(order, change, now, actor);
  if (change.type === "cancelAddress") return applyCancelAddress(order, now);
  if (change.type === "plan") {
    const sizes = Object.values(change.quantities ?? {}).filter((size) => size !== undefined);
    const prepared = withLargeSizesEverywhere(order, sizes);
    const result = applyPlanChange(prepared, change, now, await snapshotForSizes(prepared, change));
    return {
      ...result,
      record: {
        fromDate: change.fromDate,
        planBefore: result.planBefore,
        planAfter: result.planAfter,
      },
    };
  }
  let preparedOrder = order;
  if (change.type === "add" && change.bottles) {
    let slotPlan: ReturnType<typeof buildSlotBottlePlan>;
    try {
      slotPlan = buildSlotBottlePlan(change.bottles);
    } catch (err) {
      throw new AppError(
        err instanceof Error ? err.message : "Invalid bottle quantities.",
        400,
        "INVALID_QUANTITY",
      );
    }
    if (slotPlan.totalBottles <= 0) {
      throw new AppError("Please select at least one bottle.", 400, "INVALID_QUANTITY");
    }
    const needsSharedSnapshot = change.slots.some(
      (slot) => !(slot === "evening" && order.eveningPricingSnapshot),
    );
    if (needsSharedSnapshot) {
      let updatedSnapshot = order.pricingSnapshot;
      for (const sizeMl of BOTTLE_SIZES_ML) {
        const key = String(sizeMl) as BottleSizeKey;
        if (slotPlan.bottles[key] <= 0) continue;
        if (resolveBottlePriceFromMap(updatedSnapshot?.quantityPrices, sizeMl) !== null) {
          continue;
        }
        const priced = await priceSizeForOrder(
          { ...order, pricingSnapshot: updatedSnapshot },
          bottleLabelForMl(sizeMl),
        );
        updatedSnapshot = priced.pricingSnapshot;
      }
      if (updatedSnapshot && updatedSnapshot !== order.pricingSnapshot) {
        preparedOrder = { ...order, pricingSnapshot: updatedSnapshot };
      }
    }
  }
  const result = applyDayChange(preparedOrder, change, now, options);
  const nextOrder =
    preparedOrder.pricingSnapshot && preparedOrder.pricingSnapshot !== order.pricingSnapshot
      ? { ...result.order, pricingSnapshot: preparedOrder.pricingSnapshot }
      : result.order;
  return {
    ...result,
    order: nextOrder,
    record: change.type === "move" ? { fromDate: change.fromDate, toDate: change.toDate } : {},
  };
}

/** Order, payment amount, agent-list rows and the history record in one transaction. */
async function saveWithRecord(previous: Order, next: Order, record: ChangeRecord) {
  const saveOptions = { previous, change: record };
  const total = scheduledTotalOf(next);
  if (total !== null && previous.paymentId) {
    await orderRepository.saveOrderWithPaymentAmount(
      next,
      previous.paymentId,
      total,
      undefined,
      saveOptions,
    );
  } else {
    await orderRepository.saveOrder(next, saveOptions);
  }
}

async function loadForRequester(
  orderId: string,
  requesterUid: string,
  requesterRole: UserRole,
): Promise<Order> {
  const order = await orderRepository.getById(orderId);
  if (!order) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
  assertOrderAccess(order, requesterUid, requesterRole);
  return order;
}

export const subscriptionChangeService = {
  /** What a change would do, saving nothing. `scheduleVersion` and `summary.totalAfter` go with the confirm. */
  async preview(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    change: DayChange;
  }): Promise<{ scheduleVersion: number; summary: ChangeSummary }> {
    const order = await loadForRequester(
      params.orderId,
      params.requesterUid,
      params.requesterRole,
    );
    assertOrderOpen(order);
    const { summary } = await applyChange(order, params.change, new Date(), {}, {
      uid: params.requesterUid,
      role: params.requesterRole,
    });
    return { scheduleVersion: order.scheduleVersion ?? 0, summary };
  },

  async change(params: ChangeParams): Promise<ChangeResult> {
    const profile = await userRepository.getProfileById(params.requesterUid);
    const options: ApplyOptions = { lenient: params.lenient === true };

    const outcome = await withOrderRetry(async () => {
      const order = await loadForRequester(
        params.orderId,
        params.requesterUid,
        params.requesterRole,
      );

      // The same request again (a second tap, or a retry after a lost answer): no second change.
      const replay = async (current: Order): Promise<{ kind: "replayed"; result: ChangeResult }> => {
        const record = await orderRepository.getChange(params.orderId, params.requestId);
        if (!record) throw new OrderConflictError();
        return {
          kind: "replayed",
          result: {
            order: current,
            changed: false,
            replayed: true,
            summary: summaryOfRecord(record, current),
          },
        };
      };
      if (await orderRepository.getChange(params.orderId, params.requestId)) {
        return replay(order);
      }

      assertOrderOpen(order);
      if (
        params.scheduleVersion !== undefined &&
        params.scheduleVersion !== (order.scheduleVersion ?? 0)
      ) {
        throw orderChanged();
      }

      const now = new Date();
      const applied = await applyChange(order, params.change, now, options, {
        uid: params.requesterUid,
        role: params.requesterRole,
      });
      if (
        params.totalPrice !== undefined &&
        !sameTotal(params.totalPrice, applied.summary.totalAfter)
      ) {
        throw orderChanged();
      }
      if (!applied.changed) {
        return {
          kind: "unchanged" as const,
          result: {
            order,
            changed: false,
            replayed: false,
            summary: applied.summary,
          },
        };
      }

      const { type: recordType, ...recordFields } = applied.record;
      const record = buildChangeRecord({
        id: params.requestId,
        order,
        type: recordType ?? (params.change.type as ChangeRecord["type"]),
        now,
        requesterUid: params.requesterUid,
        requesterRole: params.requesterRole,
        requesterName: profile?.name,
        summary: applied.summary,
        ...recordFields,
      });
      try {
        await saveWithRecord(order, applied.order, record);
      } catch (error) {
        if (error instanceof ChangeAlreadyRecordedError) {
          // Only the history record clashed: the same tap was saved a moment ago.
          return replay((await orderRepository.getById(params.orderId)) ?? order);
        }
        throw error;
      }

      return {
        kind: "saved" as const,
        order,
        // A waiting address: the admin may have approved it while this was being saved.
        requestedAddressId:
          applied.record.type === "address_requested" && params.change.type === "address"
            ? params.change.addressId
            : undefined,
        result: {
          order: asStored(applied.order, order),
          changed: true,
          replayed: false,
          summary: applied.summary,
        },
      };
    });

    if (outcome.kind === "saved") {
      let result = outcome.result;
      let message: ChangeMessage | undefined;
      const requester = { uid: params.requesterUid, role: params.requesterRole, name: profile?.name };
      if (outcome.requestedAddressId) {
        const fresh = await userRepository.getAddressById(
          outcome.order.userId,
          outcome.requestedAddressId,
        );
        if (fresh?.isApproved === "approved" || fresh?.isApproved === "declined") {
          const settled = await subscriptionChangeService.settlePendingAddressDetailed({
            orderId: params.orderId,
            address: fresh,
            decision: fresh.isApproved,
            reviewer: requester,
          });
          if (settled !== "none") {
            const current = await orderRepository.getById(params.orderId);
            // The request is closed: the reply and the messages show what the settling did
            // (applied, declined or not needed), not the numbers of the request.
            result = {
              ...result,
              order: current ?? result.order,
              summary: { ...settled.summary, needsApproval: false },
            };
            message = settledAddressMessage(
              settled.outcome,
              current ?? settled.order,
              settled.summary,
              fresh.id,
            );
          }
        }
      }
      if (message) {
        await sendChangeMessages({
          order: result.order,
          message,
          adminName: await adminNameOf(requester.uid, requester.role, requester.name),
        });
      } else {
        await notifyAfterChange(result.order, params.change, result.summary, requester);
      }
      return result;
    }
    return outcome.result;
  },

  /**
   * An admin approved or declined an address that a running order waits for (or the address was
   * approved while the request was saved). Settles the request in its own save, with its own
   * history record. "none" when the order has no request for this address. The pure rules are
   * in `settleAddressRequest`.
   */
  async settlePendingAddress(params: {
    orderId: string;
    address: Address;
    decision: "approved" | "declined";
    reviewer?: { uid?: string; role?: UserRole; name?: string };
  }): Promise<SettleOutcome | "none"> {
    const settled = await subscriptionChangeService.settlePendingAddressDetailed(params);
    return settled === "none" ? "none" : settled.outcome;
  },

  /** As `settlePendingAddress`, with the settled order and summary (for the customer's message). */
  async settlePendingAddressDetailed(params: {
    orderId: string;
    address: Address;
    decision: "approved" | "declined";
    reviewer?: { uid?: string; role?: UserRole; name?: string };
  }): Promise<{ outcome: SettleOutcome; order: Order; summary: ChangeSummary } | "none"> {
    return withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) return "none" as const;
      const now = new Date();
      const settled = settleAddressRequest(
        params.decision === "approved" ? withReviewedLargeSizes(order, params.address, now) : order,
        params.address, params.decision, now,
      );
      if (!settled) return "none" as const;
      const { type, ...fields } = settled.record;
      const record = buildChangeRecord({
        id: randomUUID(),
        order,
        type: type as ChangeRecord["type"],
        now,
        requesterUid: params.reviewer?.uid ?? "admin",
        requesterRole: params.reviewer?.role ?? "admin",
        requesterName: params.reviewer?.name,
        summary: settled.summary,
        ...fields,
      });
      await saveWithRecord(order, settled.order, record);
      return { outcome: settled.outcome, order: settled.order, summary: settled.summary };
    });
  },

  /**
   * The messages for a quantity change (made in `orderService.updateOrderQuantity`): the same
   * pair as for every other change. `order` is the order as saved, `changedSlots` are
   * "YYYY-MM-DD slot" texts. Never throws.
   */
  async notifyQuantityChanged(params: {
    order: Order;
    changedSlots: string[];
    quantityKey: string;
    requester: { uid: string; role: UserRole };
  }): Promise<void> {
    try {
      const refs = params.changedSlots.map((entry) => {
        const [date, slot] = entry.split(" ");
        return { date, slot: slot as DeliverySlot };
      });
      const byAdmin = params.requester.role === "admin" && params.requester.uid !== params.order.userId;
      await sendChangeMessages({
        order: params.order,
        message: {
          ...updated(
            `Quantity changed: ${refsText(refs)} to ${params.quantityKey}. New total ${money(params.order.totalPrice)}.`,
            "delivery_quantity_updated",
          ),
          byAdmin,
        },
        adminName: byAdmin
          ? await adminNameOf(params.requester.uid, params.requester.role)
          : undefined,
      });
    } catch (error) {
      console.warn("Quantity saved, but notifications failed:", error);
    }
  },

  /** The order's change history, newest first. Names of admins are for admins only. */
  async listChanges(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
  }): Promise<Array<Omit<ChangeRecord, "byUid"> & { byUid?: string }>> {
    await loadForRequester(params.orderId, params.requesterUid, params.requesterRole);
    const records = await orderRepository.listChanges(params.orderId);
    if (params.requesterRole === "admin") return records;
    // Names are for admins only; the id of someone else (an admin) is hidden too.
    return records.map(({ byName: _byName, ...rest }) => {
      if (rest.byUid === params.requesterUid) return rest;
      const { byUid: _byUid, ...others } = rest;
      return others;
    });
  },

  /** A new request id for changes made by the server itself (the old endpoints). */
  newRequestId(): string {
    return randomUUID();
  },
};
