import { AppError } from "../middleware/errorHandler";
import {
  ChangeRecord,
  DeliverySlot,
  DeliveryStatusValue,
  Order,
  UserRole,
} from "../models/domain";
import {
  buildDefaultSlotStatus,
  calculateScheduledItemsTotal,
  parseQuantityToMl,
} from "./pricing";
import {
  businessToday,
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

export type DayChange =
  | { type: "skip"; date: string; slots: DeliverySlot[] }
  | { type: "restore"; date: string; slots: DeliverySlot[] }
  | { type: "add"; date: string; slots: DeliverySlot[] }
  | { type: "move"; fromDate: string; toDate: string; slots: DeliverySlot[] };

export interface ChangeSummary {
  removed: SlotRef[];
  added: SlotRef[];
  deliveriesBefore: number;
  deliveriesAfter: number;
  totalBefore: number;
  totalAfter: number;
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
    !order.isRecurring ||
    (order.status !== "pending" && order.status !== "in-progress")
  ) {
    throw refuse("ORDER_CLOSED", 409, "This subscription can no longer be changed.");
  }
  if (order.paymentDetails?.success === true) {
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

/**
 * R6: the order's price for a size. The price snapshot first, then the item's price for
 * the order's own size. Null when the order has no price for that size.
 */
export function orderUnitPrice(order: Order, quantityKey: string): number | null {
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
  change: DayChange,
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
            : parseQuantityToMl(order.orderItems?.[0]?.quantity);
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
    const quantityKey = ownQuantityKey(order);
    const unitPrice = orderUnitPrice(order, quantityKey);
    const quantity = parseQuantityToMl(order.orderItems?.[0]?.quantity);
    if (unitPrice === null || !(quantity > 0)) {
      throw refuse(
        "QUANTITY_UNAVAILABLE",
        400,
        `The ${quantityKey} size is no longer available for this product.`,
      );
    }
    for (const slot of slots) {
      if (cutoffPassed(change.date, slot)) throw slotLocked();
      const state = slotState(order, change.date, slot);
      if (state === "delivered" || state === "agent_skipped") throw slotLocked();
      if (state === "open") throw slotTaken();
      const target = day(change.date);
      target.quantities[slot] = quantity;
      target.states[slot] = {
        ...buildDefaultSlotStatus(quantity, quantityKey || undefined, unitPrice),
        status: startStatus(order, change.date),
      };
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
    totalBefore: summary.totalBefore,
    totalAfter: summary.totalAfter,
    deliveriesBefore: summary.deliveriesBefore,
    deliveriesAfter: summary.deliveriesAfter,
  };
}
