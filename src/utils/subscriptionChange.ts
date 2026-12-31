import { AppError } from "../middleware/errorHandler";
import {
  Address,
  BottleCounts,
  ChangeRecord,
  DeliverySlot,
  DeliveryStatusValue,
  Order,
  OrderPricingSnapshot,
  OrderSchedule,
  PendingAddressChange,
  PreviousAddress,
  RoutineType,
  ScheduleFrequency,
  UserRole,
} from "../models/domain";
import {
  buildSlotBottlePlan,
  formatBottleSummary,
  priceSlotBottlePlan,
  resolveBottlePriceFromMap,
} from "./milkBottles";
import {
  activateApprovedOrder,
  buildDefaultSlotStatus,
  calculateScheduledItemsTotal,
  parseQuantityToMl,
} from "./pricing";
import {
  businessToday,
  datesForRule,
  isBeforeActivation,
  isRealDate,
  slotCutoffMs,
} from "./schedule";

// Rules for changes to a running subscription (plan v6, section 5). Everything here is
// pure: no database, no clock (`now` is passed in) and the order that is passed in is
// never modified. Dates are IST calendar dates ("YYYY-MM-DD") compared as text, and
// cut-offs are compared as instants, so the server's time zone does not matter.

export interface SlotRef {
  date: string;
  slot: DeliverySlot;
}

/** Changes of single days. */
export type SingleDayChange =
  | { type: "skip"; date: string; slots: DeliverySlot[] }
  | { type: "restore"; date: string; slots: DeliverySlot[] }
  | { type: "add"; date: string; slots: DeliverySlot[]; bottles?: BottleCounts }
  | { type: "move"; fromDate: string; toDate: string; slots: DeliverySlot[] };

/** Frequency, time slot and/or size from `fromDate` to the end of the month (R10). One of them is needed. */
export interface PlanChange {
  type: "plan";
  fromDate: string;
  frequency?: ScheduleFrequency;
  weekdays?: number[];
  dates?: string[];
  routineType?: RoutineType;
  /** The new size of all remaining deliveries, for each time of day that gets another one. */
  quantities?: Partial<Record<DeliverySlot, string>>;
}

/** The delivery address of the order changes to one of the customer's saved addresses (R11-R14). */
export interface AddressChange {
  type: "address";
  addressId: string;
}

/** Removes a waiting address request. */
export interface CancelAddressChange {
  type: "cancelAddress";
}

/** Every change the changes endpoint accepts. */
export type DayChange = SingleDayChange | PlanChange | AddressChange | CancelAddressChange;

export interface ChangeSummary {
  removed: SlotRef[];
  added: SlotRef[];
  deliveriesBefore: number;
  deliveriesAfter: number;
  totalBefore: number;
  totalAfter: number;
  /** Address change: the price of one delivery before and after, for the order's own size. */
  priceBefore?: number;
  priceAfter?: number;
  /** Address change: how many open deliveries get another price. */
  priceChangedDeliveries?: number;
  /** Address change: the first delivery that is affected. */
  firstDate?: string;
  firstSlot?: DeliverySlot;
  /** Address change: the address waits for an admin; nothing is applied yet. */
  needsApproval?: boolean;
  /** Plan change with a new size: what changes for each time of day. */
  quantities?: SlotQuantityChange[];
}

export interface SlotQuantityChange {
  slot: DeliverySlot;
  /** The size until now, several ones as "500 ml / 1 litre". Missing for a new time of day. */
  before?: string;
  after: string;
  /** The price of one delivery; missing when the deliveries had different ones. */
  priceBefore?: number;
  priceAfter?: number;
  /** How many deliveries to come have the new size. */
  deliveries: number;
}

export interface ApplyOptions {
  /**
   * For the old /skip and /restore endpoints: a slot that cannot be skipped or restored
   * because there is nothing there, or it is already delivered, is ignored as before,
   * instead of being refused. The new rules (cut-off, last delivery, agent skips, order
   * state) still refuse.
   */
  lenient?: boolean;
}

const SLOTS: readonly DeliverySlot[] = ["morning", "evening"];
const TOTAL_TOLERANCE = 0.01;

const refuse = (code: string, statusCode: number, message: string, details?: unknown) =>
  new AppError(message, statusCode, code, details);

const slotLocked = () =>
  refuse("SLOT_LOCKED", 409, "This delivery can no longer be modified.");
const slotNotFound = () =>
  refuse("SLOT_NOT_FOUND", 400, "There is no delivery to change on this date.");
const slotTaken = () =>
  refuse("SLOT_TAKEN", 409, "There is already a delivery at this time.");

/** The order's owner or an admin. */
export function assertOrderAccess(
  order: Order,
  requesterUid: string,
  requesterRole: UserRole,
) {
  if (requesterRole !== "admin" && order.userId !== requesterUid) {
    throw new AppError("Insufficient permissions", 403, "FORBIDDEN");
  }
}

/**
 * R3: a subscription that is waiting or running, not marked as paid, and with delivery
 * dates. An admin can mark a subscription paid mid-month, so "paid" is a safety check (D24).
 */
export function assertOrderOpen(order: Order) {
  if (
    !order.isRecurring || order.pricingAcceptanceRequired ||
    (order.status !== "pending" && order.status !== "in-progress")
  ) {
    throw refuse("ORDER_CLOSED", 409, "This subscription can no longer be changed.");
  }
  if (order.billingClosedAt || order.paymentDetails?.success === true) {
    throw refuse(
      "ORDER_PAID",
      409,
      "This subscription is already marked as paid, so it cannot be changed. Please contact us.",
    );
  }
  if (Object.keys(order.deliveryDates ?? {}).length === 0) {
    throw refuse("NOTHING_TO_CHANGE", 409, "There are no deliveries left to change.");
  }
}

type SlotState =
  | "none" // no delivery was ever planned here
  | "open" // a delivery is planned and not delivered or skipped
  | "delivered"
  | "agent_skipped" // skipped by the delivery agent: fixed (R2)
  | "skipped" // skipped by the customer or an admin
  | "moved"; // moved to another date: status "skipped" with movedTo (D14)

const isAgentName = (value: string | null | undefined) =>
  typeof value === "string" && value.trim() !== "" && value.trim() !== "N/A";

function slotState(order: Order, date: string, slot: DeliverySlot): SlotState {
  const quantity = order.deliveryDates?.[date]?.[slot];
  const status = order.deliveryStatus?.[date]?.[slot];
  if (quantity === undefined && status === undefined) return "none";
  if (
    status?.status === "delivered" ||
    (status === undefined && order.deliveredDates?.[date]?.[slot])
  ) {
    return "delivered";
  }
  if (status?.status === "skipped") {
    if (status.movedTo) return "moved";
    return isAgentName(status.deliveredBy) ? "agent_skipped" : "skipped";
  }
  // Older data has no status; a quantity of 0 means the delivery was skipped.
  if (Number(quantity ?? 0) <= 0) return "skipped";
  return "open";
}

/**
 * R2: a slot is fixed when its cut-off has passed, or it was delivered, or the agent
 * skipped it. Per slot, not per day. Open means `now < cut-off`.
 */
export function isSlotFixed(
  order: Order,
  date: string,
  slot: DeliverySlot,
  now: Date,
): boolean {
  if (now.getTime() >= slotCutoffMs(date, slot)) return true;
  const state = slotState(order, date, slot);
  return state === "delivered" || state === "agent_skipped";
}

const ownQuantityKey = (order: Order) => {
  const item = order.orderItems?.[0];
  return String(item?.quantityKey ?? item?.quantity ?? "");
};

/** The size planned for a time of day: the evening may have its own, else it is the order's size. */
export const slotQuantityKey = (order: Order, slot: DeliverySlot): string =>
  (slot === "evening" ? order.eveningQuantityKey : undefined) ?? ownQuantityKey(order);

/**
 * R6: the order's price for a size. The price snapshot first, then the item's price for
 * the order's own size. Null when the order has no price for that size.
 */
export function orderUnitPrice(order: Order, quantityKey: string, slot?: DeliverySlot): number | null {
  if (slot === "evening" && order.eveningPricingSnapshot) {
    return order.eveningPricingSnapshot.quantityPrices[quantityKey] ?? null;
  }
  const snapshot = order.pricingSnapshot?.quantityPrices?.[quantityKey];
  if (snapshot !== undefined && snapshot !== null && Number.isFinite(Number(snapshot))) {
    return Number(snapshot);
  }
  const item = order.orderItems?.[0];
  if (quantityKey === ownQuantityKey(order) && Number.isFinite(Number(item?.price))) {
    return Number(item?.price);
  }
  return null;
}

/** Quantity and status of a new planned delivery, at the size and price of its time of day. */
function plannedDelivery(order: Order, slot: DeliverySlot) {
  const quantityKey = slotQuantityKey(order, slot);
  const unitPrice = orderUnitPrice(order, quantityKey, slot);
  const quantity = parseQuantityToMl(
    quantityKey === ownQuantityKey(order) ? order.orderItems?.[0]?.quantity : quantityKey,
  );
  if (unitPrice === null || !(quantity > 0)) {
    throw refuse(
      "QUANTITY_UNAVAILABLE",
      400,
      `The ${quantityKey} size is no longer available for this product.`,
    );
  }
  return { quantity, status: buildDefaultSlotStatus(quantity, quantityKey || undefined, unitPrice) };
}

/** R7: the total of the scheduled deliveries, or null when it cannot be worked out. */
export function scheduledTotalOf(order: Order): number | null {
  return order.isRecurring ? calculateScheduledItemsTotal(order) : null;
}

/**
 * R7: sets the order total, the first item's total and the payment amount from the
 * scheduled deliveries. An order whose total cannot be worked out is returned as it is.
 * (One place for what skip, restore and quantity each did on their own.)
 */
export function withScheduledTotal(order: Order): Order {
  const total = scheduledTotalOf(order);
  if (total === null) return order;
  return {
    ...order,
    totalPrice: total,
    paymentDetails: {
      ...order.paymentDetails,
      userId: order.userId,
      id: order.paymentId,
      method: order.paymentDetails?.method ?? "cod",
      success: order.paymentDetails?.success ?? false,
      amount: total,
    },
    orderItems: order.orderItems.map((item, index) =>
      index === 0 ? { ...item, totalPrice: total } : item,
    ),
  };
}

/** Number of planned deliveries (quantity above 0, not flagged cancelled). */
export function countDeliveries(order: Order): number {
  let count = 0;
  for (const [date, slots] of Object.entries(order.deliveryDates ?? {})) {
    for (const slot of SLOTS) {
      if (Number(slots[slot] ?? 0) > 0 && !order.cancelledDates?.[date]?.[slot]) count++;
    }
  }
  return count;
}

/**
 * R5 (D12): at least one delivery must remain: quantity above 0, a date of today (IST)
 * or later, and not delivered or skipped. A delivery of today that is only fixed by its
 * cut-off still counts, it will still be delivered.
 */
export function assertDeliveryRemains(order: Order, now: Date) {
  const today = businessToday(now);
  for (const [date, slots] of Object.entries(order.deliveryDates ?? {})) {
    if (date < today) continue;
    for (const slot of SLOTS) {
      if (slots[slot] !== undefined && slotState(order, date, slot) === "open") return;
    }
  }
  throw refuse(
    "LAST_DELIVERY",
    400,
    "At least one delivery must remain. To stop all deliveries, cancel the subscription.",
  );
}

/** R4: the period of the subscription. Old orders without `schedule` use their first and last date. */
function periodOf(order: Order): { start: string; end: string } | null {
  if (order.schedule?.startDate && order.schedule?.endDate) {
    return { start: order.schedule.startDate, end: order.schedule.endDate };
  }
  const dates = Object.keys(order.deliveryDates ?? {}).sort();
  return dates.length > 0 ? { start: dates[0], end: dates[dates.length - 1] } : null;
}

function assertInPeriod(order: Order, date: string) {
  const period = periodOf(order);
  if (!period || !isRealDate(date) || date < period.start || date > period.end) {
    throw refuse(
      "DATE_OUTSIDE_PERIOD",
      400,
      "Please choose a date inside your subscription month.",
    );
  }
}

/** A status without the markers of a moved delivery. */
function withoutMoveMarks(status: DeliveryStatusValue | undefined) {
  if (!status) return {};
  const { movedTo: _movedTo, movedFrom: _movedFrom, ...rest } = status;
  return rest;
}

/** A new delivery starts "pending", or "not_activated" before the activation day. */
function startStatus(order: Order, date: string): "pending" | "not_activated" {
  return order.activationDate !== null &&
    order.activationDate !== undefined &&
    isBeforeActivation(date, order.activationDate)
    ? "not_activated"
    : "pending";
}

function clearCancelledFlag(order: Order, date: string, slot: DeliverySlot) {
  if (order.cancelledDates?.[date]?.[slot]) {
    order.cancelledDates[date] = { ...order.cancelledDates[date], [slot]: false };
  }
}

const uniqueSlots = (slots: DeliverySlot[]) => [...new Set(slots)];

/**
 * Applies one day change (skip, restore, add, move) to a copy of the order and returns
 * it with the new totals, a raised `scheduleVersion` and a summary. Throws an AppError
 * with the plan's code when a rule says no. Nothing is changed when `changed` is false.
 */
export function applyDayChange(
  order: Order,
  change: SingleDayChange,
  now: Date,
  options: ApplyOptions = {},
): { order: Order; summary: ChangeSummary; changed: boolean } {
  const lenient = options.lenient === true;
  const next: Order = structuredClone(order);
  next.deliveryDates ??= {};
  next.deliveryStatus ??= {};
  const dates = next.deliveryDates;
  const statuses = next.deliveryStatus;
  const removed: SlotRef[] = [];
  const added: SlotRef[] = [];
  const slots = uniqueSlots(change.slots);
  const cutoffPassed = (date: string, slot: DeliverySlot) =>
    now.getTime() >= slotCutoffMs(date, slot);

  const day = (date: string) => {
    dates[date] ??= {};
    statuses[date] ??= {};
    return { quantities: dates[date], states: statuses[date] };
  };

  if (change.type === "skip") {
    if (!lenient) assertInPeriod(order, change.date);
    for (const slot of slots) {
      const state = slotState(order, change.date, slot);
      if (state === "skipped") continue; // skipping twice changes nothing
      if (state === "none" || state === "moved") {
        if (lenient) continue;
        throw slotNotFound();
      }
      if (state === "delivered" || state === "agent_skipped") {
        if (lenient) continue;
        throw slotLocked();
      }
      if (cutoffPassed(change.date, slot)) throw slotLocked();
      const previous = order.deliveryStatus?.[change.date]?.[slot];
      const quantity = Number(order.deliveryDates?.[change.date]?.[slot] ?? 0);
      const target = day(change.date);
      target.quantities[slot] = 0;
      target.states[slot] = {
        ...withoutMoveMarks(previous),
        status: "skipped",
        quantity,
        deliveredBy: "N/A",
        deliveredAt: null,
        note: "skipped",
      };
      removed.push({ date: change.date, slot });
    }
  } else if (change.type === "restore") {
    if (!lenient) assertInPeriod(order, change.date);
    for (const slot of slots) {
      const state = slotState(order, change.date, slot);
      if (state === "open") continue; // nothing to restore
      if (state === "none") {
        if (lenient) continue;
        throw slotNotFound();
      }
      if (state === "delivered") {
        if (lenient) continue;
        throw slotLocked();
      }
      if (state === "agent_skipped" || state === "moved") throw slotLocked();
      if (cutoffPassed(change.date, slot)) throw slotLocked();
      const previous = order.deliveryStatus?.[change.date]?.[slot];
      const saved = Number(previous?.quantity ?? 0);
      const planned = Number(order.deliveryDates?.[change.date]?.[slot] ?? 0);
      const quantity =
        saved > 0
          ? saved
          : planned > 0
            ? planned
            : parseQuantityToMl(
                (slot === "evening" ? order.eveningQuantityKey : undefined) ?? order.orderItems?.[0]?.quantity,
              );
      if (!Number.isFinite(quantity) || quantity <= 0) continue;
      const target = day(change.date);
      target.quantities[slot] = quantity;
      target.states[slot] = {
        ...withoutMoveMarks(previous),
        status: startStatus(order, change.date),
        quantity,
        deliveredBy: "N/A",
        deliveredAt: null,
        note: "N/A",
      };
      clearCancelledFlag(next, change.date, slot);
      added.push({ date: change.date, slot });
    }
  } else if (change.type === "add") {
    assertInPeriod(order, change.date);
    let slotPlan: ReturnType<typeof buildSlotBottlePlan> | null = null;
    if (change.bottles) {
      try {
        slotPlan = buildSlotBottlePlan(change.bottles);
      } catch (err) {
        throw refuse(
          "INVALID_QUANTITY",
          400,
          err instanceof Error ? err.message : "Invalid bottle quantities.",
        );
      }
      if (slotPlan.totalBottles <= 0) {
        throw refuse("INVALID_QUANTITY", 400, "Please select at least one bottle.");
      }
    }
    const sizes = slotPlan
      ? null
      : new Map(slots.map((slot) => [slot, plannedDelivery(order, slot)]));
    for (const slot of slots) {
      if (cutoffPassed(change.date, slot)) throw slotLocked();
      const state = slotState(order, change.date, slot);
      if (state === "delivered" || state === "agent_skipped") throw slotLocked();
      if (state === "open") throw slotTaken();
      const target = day(change.date);
      if (slotPlan) {
        const snapshot =
          slot === "evening" && order.eveningPricingSnapshot
            ? order.eveningPricingSnapshot
            : order.pricingSnapshot;
        const unitPrice = priceSlotBottlePlan(slotPlan.bottles, (sizeMl) =>
          resolveBottlePriceFromMap(snapshot?.quantityPrices, sizeMl),
        );
        if (unitPrice === null) {
          throw refuse("QUANTITY_UNAVAILABLE", 400, "This item or size is no longer available.");
        }
        const summaryKey = formatBottleSummary(slotPlan);
        const baseStatus = buildDefaultSlotStatus(
          slotPlan.totalVolumeMl,
          summaryKey,
          unitPrice,
          slotPlan.bottles,
          slotPlan.totalBottles,
        );
        target.quantities[slot] = slotPlan.totalVolumeMl;
        target.states[slot] = {
          ...baseStatus,
          status: startStatus(order, change.date),
        };
      } else {
        const { quantity, status } = sizes!.get(slot)!;
        target.quantities[slot] = quantity;
        target.states[slot] = {
          ...status,
          status: startStatus(order, change.date),
        };
      }
      clearCancelledFlag(next, change.date, slot);
      added.push({ date: change.date, slot });
    }
  } else {
    if (change.fromDate === change.toDate) {
      throw refuse("INVALID_SCHEDULE", 400, "Invalid delivery schedule", {
        reason: "SAME_DATE",
      });
    }
    assertInPeriod(order, change.fromDate);
    assertInPeriod(order, change.toDate);
    // Check every slot first, so a move is all or nothing.
    for (const slot of slots) {
      const from = slotState(order, change.fromDate, slot);
      if (from === "none" || from === "skipped" || from === "moved") throw slotNotFound();
      if (from === "delivered" || from === "agent_skipped") throw slotLocked();
      if (cutoffPassed(change.fromDate, slot)) throw slotLocked();
      if (cutoffPassed(change.toDate, slot)) throw slotLocked();
      const to = slotState(order, change.toDate, slot);
      if (to === "delivered" || to === "agent_skipped") throw slotLocked();
      if (to === "open") throw slotTaken();
    }
    for (const slot of slots) {
      const previous = order.deliveryStatus?.[change.fromDate]?.[slot];
      const quantity = Number(order.deliveryDates?.[change.fromDate]?.[slot] ?? 0);
      const source = day(change.fromDate);
      source.quantities[slot] = 0;
      source.states[slot] = {
        ...withoutMoveMarks(previous),
        status: "skipped",
        quantity,
        deliveredBy: "N/A",
        deliveredAt: null,
        note: "moved",
        movedTo: change.toDate,
      };
      const target = day(change.toDate);
      target.quantities[slot] = quantity;
      target.states[slot] = {
        status: startStatus(order, change.toDate),
        quantity,
        ...(previous?.quantityKey ? { quantityKey: previous.quantityKey } : {}),
        ...(previous?.unitPrice !== undefined ? { unitPrice: previous.unitPrice } : {}),
        deliveredBy: "N/A",
        deliveredAt: null,
        note: "N/A",
        movedFrom: change.fromDate,
      };
      clearCancelledFlag(next, change.toDate, slot);
      removed.push({ date: change.fromDate, slot });
      added.push({ date: change.toDate, slot });
    }
  }

  const deliveriesBefore = countDeliveries(order);
  const totalBefore = scheduledTotalOf(order) ?? order.totalPrice;

  if (removed.length + added.length === 0) {
    return {
      order,
      changed: false,
      summary: {
        removed,
        added,
        deliveriesBefore,
        deliveriesAfter: deliveriesBefore,
        totalBefore,
        totalAfter: totalBefore,
      },
    };
  }

  if (change.type === "skip") assertDeliveryRemains(next, now);

  const priced = withScheduledTotal(next);
  const result: Order = {
    ...priced,
    scheduleVersion: (order.scheduleVersion ?? 0) + 1,
    updatedAt: now.toISOString(),
  };
  return {
    order: result,
    changed: true,
    summary: {
      removed,
      added,
      deliveriesBefore,
      deliveriesAfter: countDeliveries(result),
      totalBefore,
      totalAfter: result.totalPrice,
    },
  };
}

const ROUTINE_SLOTS: Record<RoutineType, DeliverySlot[]> = {
  morning: ["morning"],
  evening: ["evening"],
  both: ["morning", "evening"],
};

/** The time slot choice of an order. Old data without it: read from the slots that exist. */
function routineOf(order: Order): RoutineType {
  if (order.routineType) return order.routineType;
  const found = new Set<DeliverySlot>();
  for (const slots of Object.values(order.deliveryDates ?? {})) {
    for (const slot of SLOTS) if (slots[slot] !== undefined) found.add(slot);
  }
  if (found.has("morning") && found.has("evening")) return "both";
  return found.has("evening") ? "evening" : "morning";
}

const compareSlotRefs = (a: SlotRef, b: SlotRef) =>
  a.date === b.date ? a.slot.localeCompare(b.slot) : a.date.localeCompare(b.date);

/** The deliveries still to come from `fromDate` on: planned, not delivered or skipped, and not fixed. */
function comingSlots(order: Order, fromDate: string, now: Date): SlotRef[] {
  const found: SlotRef[] = [];
  for (const date of Object.keys(order.deliveryDates ?? {})) {
    if (date < fromDate) continue;
    for (const slot of SLOTS) {
      if (slotState(order, date, slot) === "open" && !isSlotFixed(order, date, slot, now)) {
        found.push({ date, slot });
      }
    }
  }
  return found.sort(compareSlotRefs);
}

const sameSlot = (a: SlotRef, b: SlotRef) => a.date === b.date && a.slot === b.slot;

export interface PlanResult {
  order: Order;
  summary: ChangeSummary;
  changed: boolean;
  /** Short texts for the history, like "daily, morning" or "evening 500 ml". */
  planBefore: string;
  planAfter: string;
}

/**
 * The order with the chosen sizes: as the plan for deliveries created later, and in every
 * delivery of that time of day from `fromDate` that is not fixed, also a skipped one (it may
 * be restored). Which days are delivered does not change. Everything else first gets its size
 * and price written down, so that nothing follows the new plan by accident.
 */
function withNewSizes(
  order: Order,
  change: PlanChange,
  now: Date,
  routineBefore: RoutineType,
  routineAfter: RoutineType,
  pricingSnapshot?: OrderPricingSnapshot,
): { order: Order; changed: boolean } {
  const sizes = change.quantities ?? {};
  const next: Order = structuredClone(order);
  for (const date of slotDates(order)) {
    for (const slot of SLOTS) {
      const saved = order.deliveryStatus?.[date]?.[slot];
      const quantity = Math.max(Number(order.deliveryDates?.[date]?.[slot] ?? 0), Number(saved?.quantity ?? 0));
      const size = slotQuantityKey(order, slot);
      // An old delivery of another quantity keeps showing that quantity.
      if (!saved?.quantityKey && quantity > 0 && parseQuantityToMl(size) === quantity) {
        ensureStatus(next, date, slot).quantityKey = size;
      }
    }
  }
  fillMissingPrices(order, next);
  if (pricingSnapshot) next.pricingSnapshot = structuredClone(pricingSnapshot);

  // A subscription for evenings only has one size, and that is the order's own.
  const eveningIsOwn = routineBefore === "evening" && routineAfter === "evening" &&
    !order.eveningQuantityKey && !order.eveningAddress;
  const ownBefore = ownQuantityKey(order);
  const own = (eveningIsOwn ? sizes.evening : sizes.morning) ?? ownBefore;
  const evening = sizes.evening ?? slotQuantityKey(order, "evening");
  if (own !== ownBefore) {
    const price = orderUnitPrice(next, own);
    if (price === null) {
      throw refuse("QUANTITY_UNAVAILABLE", 400, `The ${own} size is no longer available for this product.`);
    }
    const oldPrice = orderUnitPrice(order, ownBefore);
    if (next.pricingSnapshot && oldPrice !== null) {
      next.pricingSnapshot.quantityPrices = { [ownBefore]: oldPrice, ...next.pricingSnapshot.quantityPrices };
    }
    const basePrice = next.pricingSnapshot?.basePrices?.[own];
    next.orderItems = withItemPrice(next, { price, ...(basePrice !== undefined ? { basePrice } : {}) })
      .map((item, index) => (index === 0 ? { ...item, quantityKey: own, quantity: own } : item));
    next.quantity = own;
  }
  if (order.eveningQuantityKey || routineAfter !== "morning") {
    if (evening !== own) next.eveningQuantityKey = evening;
    else delete next.eveningQuantityKey;
  }

  // A waiting address request shows and applies the price of the size of now.
  const waiting = next.pendingAddressChange;
  const waitingSlot = waiting?.slot ?? "morning";
  const waitingSize = slotQuantityKey(next, waitingSlot);
  if (waiting && waitingSize !== slotQuantityKey(order, waitingSlot)) {
    const saved = waiting.pricingSnapshot;
    // A size the request has no price for keeps the price it has now, as at the approval.
    waiting.price = saved?.quantityPrices[waitingSize] ?? orderUnitPrice(next, waitingSize, waitingSlot) ?? waiting.price;
    const basePrice = (saved ?? next.pricingSnapshot)?.basePrices?.[waitingSize];
    if (basePrice !== undefined) waiting.basePrice = basePrice;
    else delete waiting.basePrice;
  }

  let changed = own !== ownBefore || evening !== slotQuantityKey(order, "evening");
  for (const slot of SLOTS) {
    const size = sizes[slot];
    if (!size) continue;
    const { quantity, status: planned } = plannedDelivery(next, slot);
    for (const { date } of repriceableSlots(order, now, false).filter((ref) => ref.slot === slot && ref.date >= change.fromDate)) {
      const status = ensureStatus(next, date, slot);
      const scheduled = Number(next.deliveryDates?.[date]?.[slot] ?? 0);
      if (status.movedTo || (status.quantityKey === size && (scheduled || status.quantity) === quantity)) continue;
      changed = true;
      delete status.quantityChange;
      Object.assign(status, { quantity, quantityKey: size, unitPrice: planned.unitPrice });
      if (scheduled > 0) next.deliveryDates![date][slot] = quantity;
    }
  }
  return { order: next, changed };
}

/** What a new size changes for each time of day, for the confirmation, the message and the history. */
function quantityChanges(order: Order, next: Order, change: PlanChange, now: Date): SlotQuantityChange[] {
  const before = comingSlots(order, change.fromDate, now);
  const after = comingSlots(next, change.fromDate, now);
  return SLOTS.flatMap((slot) => {
    const size = change.quantities?.[slot];
    if (!size) return [];
    // 0 when all of them are skipped: still named, because a restored one has the new size.
    const deliveries = after.filter((ref) => ref.slot === slot).length;
    const earlier = before.filter((ref) => ref.slot === slot);
    const planned = slotQuantityKey(order, slot);
    const sizesBefore = [...new Set(earlier.map((ref) => sizeOfSlot(order, ref.date, slot)))]
      .sort((a, b) => Number(b === planned) - Number(a === planned) || a.localeCompare(b));
    const pricesBefore = [...new Set(earlier.map((ref) => slotUnitPrice(order, ref.date, slot)))];
    if (sizesBefore.length === 0 && ROUTINE_SLOTS[routineOf(order)].includes(slot)) sizesBefore.push(planned);
    if (sizesBefore.length === 1 && sizesBefore[0] === size) {
      // Every delivery had the size already, changed one by one: only the plan can still differ.
      if (planned === size) return [];
      sizesBefore[0] = planned;
      pricesBefore.length = 0;
    }
    const priceAfter = orderUnitPrice(next, size, slot);
    return [{
      slot,
      ...(sizesBefore.length > 0 ? { before: sizesBefore.join(" / ") } : {}),
      after: size,
      ...(pricesBefore.length === 1 && pricesBefore[0] !== null ? { priceBefore: pricesBefore[0] } : {}),
      ...(priceAfter !== null ? { priceAfter } : {}),
      deliveries,
    }];
  });
}

/**
 * R10 (D15, D20): changes the frequency and/or the time slot from `fromDate` (today or later)
 * to the end of the subscription month. All deliveries from that date that are not fixed
 * are removed, including skips, extras and moves; then the dates of the rule are created
 * again, only where the slot is open. Delivered, agent-skipped and closed slots stay.
 * A new frequency starts its rule on `fromDate`; only a new time slot keeps the old rule
 * ("alternate" counts from where it started). With Custom and only a new time slot there
 * is no rule: dates with an open delivery are kept, other dates stay as they are.
 * Only a new size removes nothing: skips, extras and moves stay (see `withNewSizes`).
 * `pricingSnapshot` is the order's own one with a price for a size it did not have yet.
 */
export function applyPlanChange(
  order: Order,
  change: PlanChange,
  now: Date,
  pricingSnapshot?: OrderPricingSnapshot,
): PlanResult {
  const period = periodOf(order);
  const today = businessToday(now);
  const { fromDate } = change;
  if (
    !period ||
    !isRealDate(fromDate) ||
    fromDate < today ||
    fromDate < period.start ||
    fromDate > period.end
  ) {
    throw refuse(
      "DATE_OUTSIDE_PERIOD",
      400,
      "Please choose a date inside your subscription month.",
    );
  }
  const newSizes = SLOTS.filter((slot) => change.quantities?.[slot]);
  if (change.frequency === undefined && change.routineType === undefined && newSizes.length === 0) {
    throw refuse("INVALID_SCHEDULE", 400, "Invalid delivery schedule", { reason: "NO_CHANGE" });
  }

  const routineBefore = routineOf(order);
  const routineAfter = change.routineType ?? routineBefore;
  if (newSizes.some((slot) => !ROUTINE_SLOTS[routineAfter].includes(slot))) {
    throw refuse("INVALID_SCHEDULE", 400, "Invalid delivery schedule", { reason: "QUANTITY_TIME" });
  }
  const scheduleBefore: OrderSchedule = order.schedule ?? {
    frequency: "daily",
    startDate: period.start,
    endDate: period.end,
  };
  const frequencyChanged = change.frequency !== undefined;
  const planBefore = `${scheduleBefore.frequency}, ${routineBefore}`;
  const planAfter = `${change.frequency ?? scheduleBefore.frequency}, ${routineAfter}`;
  const sizesText = (quantities: SlotQuantityChange[], when: "before" | "after") =>
    quantities.filter((entry) => entry[when]).map((entry) => `${entry.slot} ${entry[when]}`);

  const deliveriesBefore = countDeliveries(order);
  const totalBefore = scheduledTotalOf(order) ?? order.totalPrice;
  const sized = newSizes.length > 0
    ? withNewSizes(order, change, now, routineBefore, routineAfter, pricingSnapshot)
    : { order, changed: false };
  if (!frequencyChanged && routineAfter === routineBefore) {
    if (newSizes.length > 0 && !repriceableSlots(order, now, false)
      .some((ref) => newSizes.includes(ref.slot) && ref.date >= fromDate)) {
      throw noDeliveryLeft();
    }
    const result: Order = sized.changed
      ? {
          ...withScheduledTotal(sized.order),
          scheduleVersion: (order.scheduleVersion ?? 0) + 1,
          updatedAt: now.toISOString(),
        }
      : order;
    const quantities = sized.changed ? quantityChanges(order, result, change, now) : [];
    return {
      order: result,
      changed: sized.changed,
      planBefore: quantities.length > 0 ? sizesText(quantities, "before").join(", ") : planBefore,
      planAfter: quantities.length > 0 ? sizesText(quantities, "after").join(", ") : planAfter,
      summary: {
        removed: [],
        added: [],
        deliveriesBefore,
        deliveriesAfter: deliveriesBefore,
        totalBefore,
        totalAfter: sized.changed ? result.totalPrice : totalBefore,
        ...(newSizes.length > 0 ? { quantities } : {}),
      },
    };
  }

  // The dates the new plan delivers on, or (Custom, only a new time slot) the dates that are kept.
  let targetDates: Set<string>;
  let datesToRebuild: (existing: string[]) => string[];
  const keepsCustomDates = !frequencyChanged && scheduleBefore.frequency === "custom";
  if (keepsCustomDates) {
    targetDates = new Set(
      Object.keys(order.deliveryDates ?? {}).filter(
        (date) =>
          date >= fromDate && SLOTS.some((slot) => slotState(order, date, slot) === "open"),
      ),
    );
    datesToRebuild = () => [...targetDates];
  } else {
    const rule = frequencyChanged
      ? datesForRule(
          { frequency: change.frequency!, weekdays: change.weekdays, dates: change.dates },
          fromDate,
          period.end,
        )
      : datesForRule(
          { frequency: scheduleBefore.frequency, weekdays: scheduleBefore.weekdays },
          fromDate,
          period.end,
          scheduleBefore.patternStart ?? scheduleBefore.startDate,
        );
    if (!rule.ok) {
      if (rule.error === "DATE_OUTSIDE_PERIOD") {
        throw refuse(
          "DATE_OUTSIDE_PERIOD",
          400,
          "Please choose a date inside your subscription month.",
        );
      }
      throw refuse("INVALID_SCHEDULE", 400, "Invalid delivery schedule", {
        reason: rule.error,
        ...(rule.date ? { date: rule.date } : {}),
      });
    }
    targetDates = new Set(rule.dates);
    datesToRebuild = (existing) => [...new Set([...existing, ...rule.dates])];
  }

  const next: Order = structuredClone(sized.order);
  next.deliveryDates ??= {};
  next.deliveryStatus ??= {};
  const slotsAfter = ROUTINE_SLOTS[routineAfter];
  const sizes = new Map(slotsAfter.map((slot) => [slot, plannedDelivery(sized.order, slot)]));

  const existingDates = [
    ...new Set([
      ...Object.keys(next.deliveryDates),
      ...Object.keys(next.deliveryStatus),
      ...Object.keys(next.cancelledDates ?? {}),
    ]),
  ].filter((date) => date >= fromDate);

  for (const date of datesToRebuild(existingDates)) {
    if (keepsCustomDates && !targetDates.has(date)) continue;
    for (const slot of SLOTS) {
      // Delivered, agent-skipped and closed slots stay as they are.
      if (isSlotFixed(order, date, slot, now)) continue;
      // Custom, only a new time slot: a skipped or moved slot of the new routine stays as it is (R10).
      if (keepsCustomDates && slotsAfter.includes(slot)) {
        const state = slotState(order, date, slot);
        if (state === "skipped" || state === "moved") continue;
      }
      delete next.deliveryDates[date]?.[slot];
      delete next.deliveryStatus[date]?.[slot];
      if (next.cancelledDates?.[date]) delete next.cancelledDates[date][slot];
      if (!targetDates.has(date) || !slotsAfter.includes(slot)) continue;
      next.deliveryDates[date] ??= {};
      next.deliveryStatus[date] ??= {};
      const { quantity, status } = sizes.get(slot)!;
      next.deliveryDates[date][slot] = quantity;
      next.deliveryStatus[date][slot] = {
        ...status,
        status: startStatus(order, date),
      };
    }
    if (Object.keys(next.deliveryDates[date] ?? {}).length === 0) delete next.deliveryDates[date];
    if (Object.keys(next.deliveryStatus[date] ?? {}).length === 0) delete next.deliveryStatus[date];
    if (next.cancelledDates?.[date] && Object.keys(next.cancelledDates[date]).length === 0) {
      delete next.cancelledDates[date];
    }
  }

  assertDeliveryRemains(next, now);

  const weekdays =
    frequencyChanged && change.frequency === "weekdays"
      ? [...new Set(change.weekdays ?? [])].sort((a, b) => a - b)
      : undefined;
  next.routineType = routineAfter;
  next.schedule = frequencyChanged
    ? {
        frequency: change.frequency!,
        ...(weekdays ? { weekdays } : {}),
        startDate: period.start,
        endDate: period.end,
        ...(change.frequency === "alternate" ? { patternStart: fromDate } : {}),
      }
    : {
        ...scheduleBefore,
        startDate: period.start,
        endDate: period.end,
      };

  const before = comingSlots(order, fromDate, now);
  const after = comingSlots(next, fromDate, now);
  const removed = before.filter((ref) => !after.some((other) => sameSlot(ref, other)));
  const added = after.filter((ref) => !before.some((other) => sameSlot(ref, other)));

  const priced = withScheduledTotal(next);
  const result: Order = {
    ...priced,
    scheduleVersion: (order.scheduleVersion ?? 0) + 1,
    updatedAt: now.toISOString(),
  };
  const quantities = newSizes.length > 0 ? quantityChanges(order, result, change, now) : undefined;
  return {
    order: result,
    changed: true,
    planBefore: [planBefore, ...sizesText(quantities ?? [], "before")].join(", "),
    planAfter: [planAfter, ...sizesText(quantities ?? [], "after")].join(", "),
    summary: {
      removed,
      added,
      deliveriesBefore,
      deliveriesAfter: countDeliveries(result),
      totalBefore,
      totalAfter: result.totalPrice,
      ...(quantities ? { quantities } : {}),
    },
  };
}

// ---- Address changes (R11-R14, D21-D23) ---------------------------------------------------

const normalized = (value: string | null | undefined) => String(value ?? "").trim();

const hasPoint = (address: Address) =>
  normalized(address.latitude) !== "" &&
  normalized(address.longitude) !== "" &&
  Number.isFinite(Number(address.latitude)) &&
  Number.isFinite(Number(address.longitude));

/** Both addresses have a map point and it is the same one. */
export function sameMapPoint(a: Address, b: Address): boolean {
  return (
    hasPoint(a) &&
    hasPoint(b) &&
    Number(a.latitude) === Number(b.latitude) &&
    Number(a.longitude) === Number(b.longitude)
  );
}

/** SAME_ADDRESS: map point, house number, locality, landmark, contact, phone and postal code are all equal. */
export function isSameAddress(a: Address, b: Address): boolean {
  return (
    sameMapPoint(a, b) &&
    (["houseNumber", "locality", "landmark", "contactName", "phoneNumber", "postalCode"] as const).every(
      (field) => normalized(a[field]) === normalized(b[field]),
    )
  );
}

/** A short text of an address for the history ("12, Behind test school"). */
export function addressText(address: Address): string {
  return [address.houseNumber, address.locality].map(normalized).filter(Boolean).join(", ");
}

/**
 * R12: the address a delivery goes to. The first entry of `previousAddresses` (oldest first)
 * that was replaced at or after the slot's cut-off; else the order's address. So a slot that
 * had closed when the address was replaced still goes to the old address.
 */
export function addressForSlot(order: Order, date: string, slot: DeliverySlot): Address {
  const saved = order.deliveryStatus?.[date]?.[slot]?.deliveryAddress;
  if (saved) return saved;
  const cutoff = slotCutoffMs(date, slot);
  for (const entry of order.previousAddresses ?? []) {
    // Entries from before `slot` existed were for the morning when there was a separate evening address.
    const entrySlot = entry.slot ?? (order.eveningAddress ? "morning" : slot);
    if (entrySlot !== slot) continue;
    if (cutoff <= Date.parse(entry.replacedAt)) return entry.address;
  }
  return slot === "evening" ? (order.eveningAddress ?? order.address) : order.address;
}

function slotDates(order: Order): string[] {
  return [
    ...new Set([
      ...Object.keys(order.deliveryDates ?? {}),
      ...Object.keys(order.deliveryStatus ?? {}),
    ]),
  ].sort();
}

/** The price of a slot as the order's totals read it now: its own price, else the snapshot, else the item price. */
function slotUnitPrice(order: Order, date: string, slot: DeliverySlot): number | null {
  const status = order.deliveryStatus?.[date]?.[slot];
  const saved = Number(status?.unitPrice);
  if (status?.unitPrice !== undefined && Number.isFinite(saved) && saved >= 0) return saved;
  const planned = Number(order.deliveryDates?.[date]?.[slot] ?? 0);
  const quantity = planned > 0 ? planned : Number(status?.quantity ?? 0);
  if (!(quantity > 0)) return null;
  const item = order.orderItems?.[0];
  const key = status?.quantityKey ?? slotQuantityKey(order, slot);
  const snapshot = order.pricingSnapshot?.quantityPrices?.[key];
  if (snapshot !== undefined && snapshot !== null && Number.isFinite(Number(snapshot))) {
    return Number(snapshot);
  }
  const packageQuantity = parseQuantityToMl(item?.quantity);
  return packageQuantity > 0 ? (quantity / packageQuantity) * Number(item?.price) : 0;
}

/** The slot's status entry; old orders may have none, then one is made from what the order says. */
function ensureStatus(order: Order, date: string, slot: DeliverySlot): DeliveryStatusValue {
  order.deliveryStatus ??= {};
  order.deliveryStatus[date] ??= {};
  let status = order.deliveryStatus[date][slot];
  if (!status) {
    status = {
      status: order.deliveredDates?.[date]?.[slot]
        ? "delivered"
        : order.cancelledDates?.[date]?.[slot]
          ? "skipped"
          : "pending",
      quantity: Number(order.deliveryDates?.[date]?.[slot] ?? 0),
      deliveredBy: "N/A",
      deliveredAt: null,
      note: "N/A",
    };
    order.deliveryStatus[date][slot] = status;
  }
  return status;
}

/** R11 step 1: writes the current price into every delivery that has none, so a new snapshot never changes it. */
function fillMissingPrices(order: Order, next: Order) {
  for (const date of slotDates(next)) {
    for (const slot of SLOTS) {
      const status = next.deliveryStatus?.[date]?.[slot];
      const planned = Number(next.deliveryDates?.[date]?.[slot] ?? 0);
      if (!(planned > 0) && !(Number(status?.quantity ?? 0) > 0)) continue;
      const saved = Number(status?.unitPrice);
      if (status?.unitPrice !== undefined && Number.isFinite(saved) && saved >= 0) continue;
      const price = slotUnitPrice(order, date, slot);
      if (price === null) continue;
      ensureStatus(next, date, slot).unitPrice = price;
    }
  }
}

/**
 * The deliveries an address change can reprice: open or skipped by the customer (a skipped
 * one may be restored later). On a running order only slots whose cut-off has not passed;
 * on an order that still waits for approval no delivery was possible yet, so all of them.
 */
function repriceableSlots(order: Order, now: Date, all: boolean): SlotRef[] {
  const found: SlotRef[] = [];
  for (const date of slotDates(order)) {
    for (const slot of SLOTS) {
      const state = slotState(order, date, slot);
      if (state !== "open" && state !== "skipped") continue;
      if (!all && isSlotFixed(order, date, slot, now)) continue;
      found.push({ date, slot });
    }
  }
  return found;
}

const sizeOfSlot = (order: Order, date: string, slot: DeliverySlot) =>
  order.deliveryStatus?.[date]?.[slot]?.quantityKey ?? slotQuantityKey(order, slot);

/** How many of these deliveries there are of each size, the order's own size first. */
export function countBySize(order: Order, refs: SlotRef[]): { quantityKey: string; deliveries: number }[] {
  const counts = new Map<string, number>();
  for (const { date, slot } of refs) {
    const size = sizeOfSlot(order, date, slot);
    counts.set(size, (counts.get(size) ?? 0) + 1);
  }
  const own = ownQuantityKey(order);
  return [...counts]
    .map(([quantityKey, deliveries]) => ({ quantityKey, deliveries }))
    .sort((a, b) => Number(b.quantityKey === own) - Number(a.quantityKey === own) ||
      a.quantityKey.localeCompare(b.quantityKey));
}

/**
 * The sizes the server must price for an address change: the planned size of the time of day
 * the request is about, the order's own and those of the deliveries that change.
 */
export function sizesForAddressChange(order: Order, now: Date, slot?: "evening"): string[] {
  const sizes = new Set(
    repriceableSlots(order, now, order.status === "pending").map((ref) =>
      sizeOfSlot(order, ref.date, ref.slot),
    ),
  );
  sizes.add(ownQuantityKey(order));
  if (slot) sizes.add(slotQuantityKey(order, slot));
  return [...sizes].filter(Boolean).sort();
}

/** What the server worked out for a new address; `pricing` is null when the map point is the same (prices stay). */
export interface AddressQuote {
  address: Address;
  /** The new address replaces only the separate evening address. */
  slot?: "evening";
  pricing: { price: number; basePrice?: number; snapshot: OrderPricingSnapshot } | null;
}

export interface AddressRecordFields {
  type: ChangeRecord["type"];
  fromDate?: string;
  addressBefore?: string;
  addressAfter?: string;
  priceBefore?: number;
  priceAfter?: number;
  note?: string;
}

export interface AddressResult {
  order: Order;
  summary: ChangeSummary;
  changed: boolean;
  record: AddressRecordFields;
}

function withItemPrice(order: Order, pricing: { price: number; basePrice?: number }): Order["orderItems"] {
  return order.orderItems.map((item, index) => {
    if (index !== 0) return item;
    const { basePrice: _basePrice, ...rest } = item;
    return {
      ...rest,
      price: pricing.price,
      ...(pricing.basePrice !== undefined ? { basePrice: pricing.basePrice } : {}),
    };
  });
}

/** The price of the planned size now, at the address (and for the time of day) the request is about. */
const currentPrice = (order: Order, slot?: "evening"): number =>
  (slot ? orderUnitPrice(order, slotQuantityKey(order, slot), slot) : null) ?? Number(order.orderItems[0]?.price);

/** Morning and evening already use the same saved address, and it is the one that changes: both change together. */
const changesBoth = (order: Order, addressId: string) =>
  order.eveningAddress?.id === order.address.id && order.address.id === addressId;

/** The deliveries an approved address applies to: with a separate evening address, only its own time of day. */
function slotsForAddress(order: Order, now: Date, change: { address: Address; slot?: "evening" }): SlotRef[] {
  const all = !order.eveningAddress || changesBoth(order, change.address.id);
  return repriceableSlots(order, now, false).filter((ref) => all || ref.slot === (change.slot ?? "morning"));
}

/** True when a delivery that can still change goes to this saved address. */
export function hasOpenDeliveryTo(order: Order, addressId: string, now: Date): boolean {
  return repriceableSlots(order, now, false).some((ref) =>
    (ref.slot === "evening" ? (order.eveningAddress ?? order.address) : order.address).id === addressId);
}

/** True when the waiting request came from an edit of the address the order already uses. */
export function isRequestOfOwnAddress(order: Order): boolean {
  const waiting = order.pendingAddressChange;
  return Boolean(waiting) && addressToReplace(order, waiting).id === waiting!.address.id;
}

/** The deliveries that would still go to the address of the waiting request. */
export function openDeliveriesForRequest(order: Order, now: Date): SlotRef[] {
  if (!order.pendingAddressChange) return [];
  return slotsForAddress(order, now, order.pendingAddressChange)
    .filter((ref) => slotState(order, ref.date, ref.slot) === "open");
}

function addressSummary(
  order: Order,
  result: Order,
  quote: AddressQuote,
  changedCount: number,
  first: SlotRef | undefined,
): ChangeSummary {
  const deliveries = countDeliveries(order);
  // With only evenings left, the price that counts is that of the evening's own size.
  const shownSlot = quote.slot ?? (order.routineType === "evening" ? "evening" : undefined);
  const priceBefore = currentPrice(order, shownSlot);
  const priceAfter = shownSlot && !quote.slot
    ? quote.pricing?.snapshot.quantityPrices?.[slotQuantityKey(order, shownSlot)]
    : undefined;
  return {
    removed: [],
    added: [],
    deliveriesBefore: deliveries,
    deliveriesAfter: countDeliveries(result),
    totalBefore: scheduledTotalOf(order) ?? order.totalPrice,
    totalAfter: result.totalPrice,
    priceBefore,
    priceAfter: priceAfter ?? quote.pricing?.price ?? priceBefore,
    priceChangedDeliveries: changedCount,
    ...(first ? { firstDate: first.date, firstSlot: first.slot } : {}),
  };
}

const noDeliveryLeft = () =>
  refuse("NOTHING_TO_CHANGE", 409, "There are no deliveries left to change.");

/** R11 on a running order: the new address and price apply from the deliveries that are still open. */
function applyApprovedAddress(order: Order, quote: AddressQuote, now: Date): AddressResult {
  const evening = quote.slot === "evening";
  const both = changesBoth(order, quote.address.id);
  const slots = slotsForAddress(order, now, quote);
  if (slots.length === 0) throw noDeliveryLeft();

  const next: Order = structuredClone(order);
  const item = order.orderItems[0];
  const oldAddress = evening ? (order.eveningAddress ?? order.address) : order.address;
  const oldSnapshot = evening ? (order.eveningPricingSnapshot ?? order.pricingSnapshot) : order.pricingSnapshot;
  const earlier: PreviousAddress = {
    address: structuredClone(oldAddress),
    ...(order.eveningAddress && !both ? { slot: evening ? "evening" as const : "morning" as const } : {}),
    replacedAt: now.toISOString(),
    price: currentPrice(order, quote.slot),
    ...(!evening && item.basePrice !== undefined ? { basePrice: item.basePrice } : {}),
    ...(oldSnapshot ? { pricingSnapshot: structuredClone(oldSnapshot) } : {}),
  };

  const missing = new Set<string>();
  let changedCount = 0;
  if (quote.pricing) {
    fillMissingPrices(order, next);
    for (const ref of slots) {
      const status = ensureStatus(next, ref.date, ref.slot);
      const size = status.quantityKey ?? slotQuantityKey(order, ref.slot);
      const price = quote.pricing.snapshot.quantityPrices?.[size];
      if (price === undefined || price === null || !Number.isFinite(Number(price))) {
        // A size the request has no price for keeps the price it has.
        missing.add(size);
        continue;
      }
      if (
        slotState(order, ref.date, ref.slot) === "open" &&
        slotUnitPrice(order, ref.date, ref.slot) !== Number(price)
      ) {
        changedCount++;
      }
      status.unitPrice = Number(price);
    }
    if (evening) {
      next.eveningPricingSnapshot = structuredClone(quote.pricing.snapshot);
    } else {
      next.pricingSnapshot = structuredClone(quote.pricing.snapshot);
      next.orderItems = withItemPrice(next, quote.pricing);
    }
  }
  next.previousAddresses = [...(next.previousAddresses ?? []), earlier];
  if (evening) next.eveningAddress = { ...quote.address };
  else next.address = { ...quote.address };
  if (both) {
    // One address for the whole day again: address and prices of the order count for the evening too.
    delete next.eveningAddress;
    delete next.eveningPricingSnapshot;
  }
  delete next.pendingAddressChange;

  const first = slots.find((ref) => slotState(order, ref.date, ref.slot) === "open") ?? slots[0];
  const result: Order = {
    ...withScheduledTotal(next),
    scheduleVersion: (order.scheduleVersion ?? 0) + 1,
    updatedAt: now.toISOString(),
  };
  const summary = addressSummary(order, result, quote, changedCount, first);
  return {
    order: result,
    summary,
    changed: true,
    record: {
      type: "address",
      fromDate: first?.date,
      addressBefore: addressText(oldAddress),
      addressAfter: addressText(quote.address),
      priceBefore: summary.priceBefore,
      priceAfter: summary.priceAfter,
      ...(missing.size > 0
        ? { note: `No new price for ${[...missing].sort().join(", ")}: the price stays.` }
        : {}),
    },
  };
}

/** R13: an order that still waits for approval. Nothing was delivered, so the address is simply replaced. */
function applyToWaitingOrder(order: Order, quote: AddressQuote, now: Date): AddressResult {
  const next: Order = structuredClone(order);
  let changedCount = 0;
  const slots = repriceableSlots(order, now, true);
  if (quote.pricing) {
    for (const ref of slots) {
      const status = ensureStatus(next, ref.date, ref.slot);
      const price = quote.pricing.snapshot.quantityPrices?.[status.quantityKey ?? slotQuantityKey(order, ref.slot)];
      if (price === undefined || price === null || !Number.isFinite(Number(price))) continue;
      if (
        slotState(order, ref.date, ref.slot) === "open" &&
        slotUnitPrice(order, ref.date, ref.slot) !== Number(price)
      ) {
        changedCount++;
      }
      status.unitPrice = Number(price);
    }
    next.pricingSnapshot = structuredClone(quote.pricing.snapshot);
    next.orderItems = withItemPrice(next, quote.pricing);
  }
  delete next.pendingAddressChange;
  let replaced: Order = { ...next, address: { ...quote.address } };
  if (quote.address.isApproved === "approved") {
    // The new address is approved already: the order starts as after a normal approval.
    replaced = activateApprovedOrder(replaced, quote.address, now).order;
  }
  const result: Order = {
    ...withScheduledTotal(replaced),
    scheduleVersion: (order.scheduleVersion ?? 0) + 1,
    updatedAt: now.toISOString(),
  };
  const first = slots.find((ref) => slotState(order, ref.date, ref.slot) === "open") ?? slots[0];
  const summary = addressSummary(order, result, quote, changedCount, first);
  return {
    order: result,
    summary,
    changed: true,
    record: {
      type: "address",
      fromDate: first?.date,
      addressBefore: addressText(order.address),
      addressAfter: addressText(quote.address),
      priceBefore: summary.priceBefore,
      priceAfter: summary.priceAfter,
    },
  };
}

/** R14 (D22): a running order and an address that is not approved yet: only the request is saved. */
function requestAddress(
  order: Order,
  quote: AddressQuote,
  now: Date,
  actor: { uid: string; role: UserRole },
): AddressResult {
  // Works out the numbers as if it were approved now (and refuses when nothing is left to change).
  const asApproved = applyApprovedAddress(order, quote, now);
  const next: Order = structuredClone(order);
  const item = order.orderItems[0];
  const basePrice = quote.pricing ? quote.pricing.basePrice : item.basePrice;
  next.pendingAddressChange = {
    address: { ...quote.address },
    ...(quote.slot ? { slot: quote.slot } : {}),
    price: quote.pricing?.price ?? currentPrice(order, quote.slot),
    ...(basePrice !== undefined ? { basePrice } : {}),
    ...(quote.pricing ? { pricingSnapshot: structuredClone(quote.pricing.snapshot) } : {}),
    requestedAt: now.toISOString(),
    requestedBy: actor.uid,
    requestedByRole: actor.role === "admin" ? "admin" : "customer",
  };
  next.scheduleVersion = (order.scheduleVersion ?? 0) + 1;
  next.updatedAt = now.toISOString();
  return {
    order: next,
    changed: true,
    summary: { ...asApproved.summary, needsApproval: true },
    record: { ...asApproved.record, type: "address_requested" },
  };
}

/**
 * A new address for the order. A running order with an address that is not approved yet only
 * saves the request (the old address keeps being delivered); an approved address applies at
 * once from the open deliveries; an order that still waits for approval is simply changed.
 */
export function applyAddressChange(
  order: Order,
  quote: AddressQuote,
  now: Date,
  actor: { uid: string; role: UserRole },
): AddressResult {
  if (order.status === "pending") return applyToWaitingOrder(order, quote, now);
  if (quote.address.isApproved !== "approved") return requestAddress(order, quote, now, actor);
  return applyApprovedAddress(order, quote, now);
}

/** The address a waiting request would replace. */
const addressToReplace = (order: Order, waiting?: PendingAddressChange): Address =>
  waiting?.slot === "evening" ? (order.eveningAddress ?? order.address) : order.address;

/**
 * The prices of an approved request: those saved with it, and over them every price the admin
 * typed at the approval. Null: same map point and nothing typed, so the prices stay.
 */
function approvedPricing(order: Order, waiting: PendingAddressChange, address: Address): AddressQuote["pricing"] {
  const productId = order.orderItems[0]?.productId;
  const reviewed = address.deliveryPricing;
  const typed = [
    ...(reviewed?.litrePrices?.length ? reviewed.approvedPrices ?? [] : []),
    ...(reviewed?.overrides ?? []),
  ].filter((entry) => entry.productId === productId);
  const saved = waiting.pricingSnapshot
    ? { price: waiting.price, basePrice: waiting.basePrice, snapshot: waiting.pricingSnapshot }
    : null;
  if (!reviewed || typed.length === 0) return saved;
  const before = waiting.slot === "evening"
    ? (order.eveningPricingSnapshot ?? order.pricingSnapshot)
    : order.pricingSnapshot;
  const prices = Object.fromEntries(typed.map((entry) => [entry.quantityKey, entry.price]));
  const ownPrice = prices[slotQuantityKey(order, waiting.slot ?? "morning")];
  const { basePrices, ...snapshot } = { ...(waiting.pricingSnapshot ?? before) };
  // A typed price has no split into base price and distance amount.
  const otherBasePrices = Object.fromEntries(Object.entries(basePrices ?? {}).filter(([size]) => !(size in prices)));
  const { latitude, longitude, name } = reviewed.center;
  return {
    price: ownPrice ?? waiting.price,
    ...(ownPrice === undefined && waiting.basePrice !== undefined ? { basePrice: waiting.basePrice } : {}),
    snapshot: {
      highestPriceKm: reviewed.center.highestPriceKm ?? null,
      center: { latitude, longitude, ...(name ? { name } : {}) },
      ...snapshot,
      ...(Object.keys(otherBasePrices).length > 0 ? { basePrices: otherBasePrices } : {}),
      distanceKm: reviewed.distanceKm,
      quantityPrices: { ...snapshot.quantityPrices, ...prices },
    },
  };
}

function withoutRequest(order: Order, now: Date): { next: Order; waiting?: PendingAddressChange } {
  const { pendingAddressChange: waiting, ...rest } = structuredClone(order);
  return {
    waiting,
    next: {
      ...rest,
      scheduleVersion: (order.scheduleVersion ?? 0) + 1,
      updatedAt: now.toISOString(),
    },
  };
}

function unchangedSummary(order: Order): ChangeSummary {
  const total = scheduledTotalOf(order) ?? order.totalPrice;
  const deliveries = countDeliveries(order);
  return {
    removed: [],
    added: [],
    deliveriesBefore: deliveries,
    deliveriesAfter: deliveries,
    totalBefore: total,
    totalAfter: total,
  };
}

/** The customer takes the waiting address back (or picks the current address again). */
export function applyCancelAddress(order: Order, now: Date): AddressResult {
  if (!order.pendingAddressChange) {
    return { order, changed: false, summary: unchangedSummary(order), record: { type: "address_request_cancelled" } };
  }
  const { next, waiting } = withoutRequest(order, now);
  return {
    order: next,
    changed: true,
    summary: unchangedSummary(order),
    record: {
      type: "address_request_cancelled",
      addressBefore: addressText(addressToReplace(order, waiting)),
      addressAfter: waiting ? addressText(waiting.address) : undefined,
    },
  };
}

export type SettleOutcome = "applied" | "not_needed" | "declined";

/**
 * An admin approved or declined the address of a waiting request. Declined: the request goes,
 * the old address and price stay and the order keeps running. Approved: applied to the
 * deliveries that are still open, at the price saved with the request or typed by the admin. Nothing left to change,
 * a finished order, or a map point that is not the one that was priced: the request just goes.
 * Null when the order has no request for this address.
 */
export function settleAddressRequest(
  order: Order,
  address: Address,
  decision: "approved" | "declined",
  now: Date,
): (AddressResult & { outcome: SettleOutcome }) | null {
  const waiting = order.pendingAddressChange;
  if (!waiting || waiting.address.id !== address.id) return null;

  const remove = (outcome: SettleOutcome, type: ChangeRecord["type"], note?: string) => {
    const { next } = withoutRequest(order, now);
    return {
      order: next,
      changed: true,
      outcome,
      summary: unchangedSummary(order),
      record: {
        type,
        addressBefore: addressText(addressToReplace(order, waiting)),
        addressAfter: addressText(waiting.address),
        ...(note ? { note } : {}),
      },
    };
  };

  if (decision === "declined") return remove("declined", "address_declined");
  if (order.billingClosedAt || order.paymentDetails?.success === true) {
    return remove(
      "not_needed",
      "address_not_needed",
      "The subscription is already marked as paid, so the new address was not applied to the price.",
    );
  }
  if (order.status !== "in-progress" || slotsForAddress(order, now, waiting).length === 0) {
    return remove("not_needed", "address_not_needed");
  }
  if (!sameMapPoint(waiting.address, address)) {
    return remove(
      "not_needed",
      "address_not_needed",
      "The map point of the address changed after the request, so it was not applied.",
    );
  }
  const quote: AddressQuote = {
    address: { ...address, isApproved: "approved" },
    ...(waiting.slot ? { slot: waiting.slot } : {}),
    pricing: approvedPricing(order, waiting, address),
  };
  return { ...applyApprovedAddress(order, quote, now), outcome: "applied" };
}

/** True when the total the customer saw is still the total after the change (to the paisa). */
export function sameTotal(seen: number, actual: number): boolean {
  return Math.abs(seen - actual) <= TOTAL_TOLERANCE;
}

/** The history record of a change (also the double-tap marker, see the repository). */
export function buildChangeRecord(params: {
  id: string;
  order: Order;
  type: ChangeRecord["type"];
  now: Date;
  requesterUid: string;
  requesterRole: UserRole;
  requesterName?: string;
  summary: ChangeSummary;
  fromDate?: string;
  toDate?: string;
  planBefore?: string;
  planAfter?: string;
  addressBefore?: string;
  addressAfter?: string;
  priceBefore?: number;
  priceAfter?: number;
  note?: string;
}): ChangeRecord {
  const { summary } = params;
  return {
    id: params.id,
    orderId: params.order.id,
    type: params.type,
    at: params.now.toISOString(),
    byUid: params.requesterUid,
    byRole: params.requesterRole === "admin" ? "admin" : "customer",
    ...(params.requesterName ? { byName: params.requesterName } : {}),
    removed: summary.removed,
    added: summary.added,
    ...(params.fromDate ? { fromDate: params.fromDate } : {}),
    ...(params.toDate ? { toDate: params.toDate } : {}),
    ...(params.planBefore ? { planBefore: params.planBefore } : {}),
    ...(params.planAfter ? { planAfter: params.planAfter } : {}),
    ...(params.addressBefore ? { addressBefore: params.addressBefore } : {}),
    ...(params.addressAfter ? { addressAfter: params.addressAfter } : {}),
    ...(params.priceBefore !== undefined ? { priceBefore: params.priceBefore } : {}),
    ...(params.priceAfter !== undefined ? { priceAfter: params.priceAfter } : {}),
    ...(params.note ? { note: params.note } : {}),
    totalBefore: summary.totalBefore,
    totalAfter: summary.totalAfter,
    deliveriesBefore: summary.deliveriesBefore,
    deliveriesAfter: summary.deliveriesAfter,
  };
}
