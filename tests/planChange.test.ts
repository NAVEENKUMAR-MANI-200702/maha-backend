import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Order } from "../src/models/domain";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { notificationService } from "../src/services/notificationService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { calculateScheduledItemsTotal } from "../src/utils/pricing";
import { applyPlanChange } from "../src/utils/subscriptionChange";
import { scheduleKeys } from "../scripts/dynamodb/legacy/dynamoKeys";
import { installMemoryTable, Item, MemoryTable } from "./helpers/memoryTable";

// Changes of frequency and time slot from a date on (plan v6, slice S3, rule R10, D15, D20).
// Part 1: the pure rules, "now" passed in. Part 2: through the service (one transaction).
// Run also with TZ=UTC; the results must not change.
//
// Base order: December 2026, 500 ml at 30, morning only, daily from 1 Dec, 1-8 Dec delivered.
// "Now" is 9 Dec 10:00 IST: the morning of the 9th is closed, its evening is still open.

const NOW = new Date("2026-12-09T04:30:00Z");
const date = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const slotValue = (status = "pending", key = "500 ml", price = 30) => ({
  status,
  quantity: key === "1 litre" ? 1000 : 500,
  quantityKey: key,
  unitPrice: price,
  deliveredBy: status === "delivered" ? "agent-1" : "N/A",
  deliveredAt: status === "delivered" ? "2026-12-01T01:00:00.000Z" : null,
  note: status === "delivered" ? "delivered" : "N/A",
});

function build(
  options: {
    days?: number[];
    slots?: ("morning" | "evening")[];
    schedule?: Order["schedule"] | null;
    delivered?: number[];
    status?: Order["status"];
  } = {},
): Order {
  const days = options.days ?? range(1, 31);
  const slots = options.slots ?? ["morning"];
  const delivered = options.delivered ?? range(1, 8);
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  const deliveredDates: NonNullable<Order["deliveredDates"]> = {};
  for (const day of days) {
    deliveryDates[date(day)] = {};
    deliveryStatus[date(day)] = {};
    for (const slot of slots) {
      const done = delivered.includes(day);
      deliveryDates[date(day)][slot] = 500;
      deliveryStatus[date(day)][slot] = slotValue(done ? "delivered" : "pending") as never;
      if (done) deliveredDates[date(day)] = { ...deliveredDates[date(day)], [slot]: true };
    }
  }
  const order = {
    id: "order-plan",
    userId: "user-1",
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, totalPrice: 0 }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": 30, "1 litre": 58 } },
    totalPrice: 0,
    deliveredPrice: delivered.length * slots.length * 30,
    orderDate: "2026-11-30T06:35:00.000Z",
    status: options.status ?? "in-progress",
    activationDate: options.status === "pending" ? null : Date.parse("2026-12-01T00:00:00+05:30"),
    ...(options.status === "pending" ? { requestedStartDate: Date.parse("2026-12-01T00:00:00+05:30") } : {}),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0],
    deliveryDates,
    deliveryStatus,
    deliveredDates,
    ...(options.schedule === null
      ? {}
      : { schedule: options.schedule ?? { frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31" } }),
    scheduleVersion: 0,
    paymentId: "pay-plan",
    paymentDetails: { id: "pay-plan", userId: "user-1", amount: 0, method: "cod", success: false },
    assignedTo: null,
    deliveredBy: null,
    address: { id: "addr-1", isApproved: options.status === "pending" ? "pending" : "approved" },
  } as unknown as Order;
  return withTotal(order);
}

function withTotal(order: Order): Order {
  const total = calculateScheduledItemsTotal(order) as number;
  return {
    ...order,
    totalPrice: total,
    orderItems: [{ ...order.orderItems[0], totalPrice: total }],
    paymentDetails: { ...order.paymentDetails!, amount: total },
  };
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/** Day numbers where the slot is a delivery still to come: quantity above 0, not delivered, not skipped. */
const open = (order: Order, slot: "morning" | "evening") =>
  Object.keys(order.deliveryDates ?? {})
    .filter((d) => {
      const status = order.deliveryStatus?.[d]?.[slot]?.status;
      return Number(order.deliveryDates![d][slot] ?? 0) > 0 && status !== "delivered" && status !== "skipped";
    })
    .map((d) => Number(d.slice(8)))
    .sort((a, b) => a - b);

const plan = (order: Order, change: Record<string, unknown>, now = NOW) =>
  applyPlanChange(order, { type: "plan", ...change } as never, now);
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as { code: string; statusCode: number; details?: any };
  }
  throw new Error("expected a refusal");
};

describe("plan change, frequency from a date (D15)", () => {
  it("daily -> alternate from the 10th: the rhythm starts on the 10th, the odd dates disappear", () => {
    const base = build();
    const result = plan(base, { fromDate: date(10), frequency: "alternate" });

    expect(result.changed).toBe(true);
    expect(open(result.order, "morning")).toEqual([9, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]);
    // Removed dates are gone, not skipped (D14 is only for moves).
    for (const day of [11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]) {
      expect(result.order.deliveryDates).not.toHaveProperty(date(day));
      expect(result.order.deliveryStatus).not.toHaveProperty(date(day));
    }
    // Everything before the 10th is as it was.
    for (const day of range(1, 9)) {
      expect(result.order.deliveryDates![date(day)]).toEqual(base.deliveryDates![date(day)]);
      expect(result.order.deliveryStatus![date(day)]).toEqual(base.deliveryStatus![date(day)]);
    }
    expect(result.order.schedule).toEqual({ frequency: "alternate", startDate: "2026-12-01", endDate: "2026-12-31", patternStart: "2026-12-10" });
    // 9 dates before the 10th + 11 from the 10th, at 30 each.
    expect(result.order.totalPrice).toBe(600);
    expect(result.order.orderItems[0].totalPrice).toBe(600);
    expect(result.order.paymentDetails?.amount).toBe(600);
    expect(result.order.scheduleVersion).toBe(1);
    expect(result.summary).toMatchObject({ deliveriesBefore: 31, deliveriesAfter: 20, totalBefore: 930, totalAfter: 600 });
    expect(result.summary.removed).toEqual([11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31].map((d) => ({ date: date(d), slot: "morning" })));
    expect(result.summary.added).toEqual([]);
    expect(result.planBefore).toBe("daily, morning");
    expect(result.planAfter).toBe("alternate, morning");
  });

  it("selected weekdays from the 10th", () => {
    // 10 Dec 2026 is a Thursday. Monday, Wednesday, Friday = 1, 3, 5.
    const result = plan(build(), { fromDate: date(10), frequency: "weekdays", weekdays: [5, 1, 3, 1] });
    expect(open(result.order, "morning")).toEqual([9, 11, 14, 16, 18, 21, 23, 25, 28, 30]);
    expect(result.order.schedule).toEqual({ frequency: "weekdays", weekdays: [1, 3, 5], startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(result.order.totalPrice).toBe(8 * 30 + 10 * 30);
  });

  it("custom dates from the 10th: only those dates", () => {
    const result = plan(build(), { fromDate: date(10), frequency: "custom", dates: [date(20), date(12), date(15), date(20)] });
    expect(open(result.order, "morning")).toEqual([9, 12, 15, 20]);
    expect(result.order.schedule).toEqual({ frequency: "custom", startDate: "2026-12-01", endDate: "2026-12-31" });
  });

  it("a custom date before the start, or after the month, is refused with DATE_OUTSIDE_PERIOD", () => {
    for (const bad of [date(9), "2027-01-02"]) {
      const error = refusal(() => plan(build(), { fromDate: date(10), frequency: "custom", dates: [bad] }));
      expect(error).toMatchObject({ code: "DATE_OUTSIDE_PERIOD", statusCode: 400 });
    }
  });

  it("weekdays without a weekday, a bad weekday and an empty result are INVALID_SCHEDULE with a reason", () => {
    expect(refusal(() => plan(build(), { fromDate: date(10), frequency: "weekdays" }))).toMatchObject({
      code: "INVALID_SCHEDULE",
      statusCode: 400,
      details: { reason: "NO_WEEKDAYS" },
    });
    expect(refusal(() => plan(build(), { fromDate: date(10), frequency: "weekdays", weekdays: [8] }))).toMatchObject({
      details: { reason: "INVALID_WEEKDAY" },
    });
    // Mondays from the 29th: none (the 28th is the last Monday).
    expect(refusal(() => plan(build(), { fromDate: date(29), frequency: "weekdays", weekdays: [1] }))).toMatchObject({
      code: "INVALID_SCHEDULE",
      details: { reason: "EMPTY_SCHEDULE" },
    });
  });
});

describe("plan change, time slot from a date (D20)", () => {
  it("only 'evening' from the 20th on a daily order: no morning from the 20th, an evening every day", () => {
    const result = plan(build(), { fromDate: date(20), routineType: "evening" });
    expect(open(result.order, "morning")).toEqual(range(9, 19));
    expect(open(result.order, "evening")).toEqual(range(20, 31));
    expect(result.order.routineType).toBe("evening");
    expect(result.order.schedule).toMatchObject({ frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(result.order.totalPrice).toBe(8 * 30 + 11 * 30 + 12 * 30);
    expect(result.summary.removed).toHaveLength(12);
    expect(result.summary.added).toHaveLength(12);
    expect(result.summary.added[0]).toEqual({ date: date(20), slot: "evening" });
    expect(result.summary.removed[0]).toEqual({ date: date(20), slot: "morning" });
  });

  it("only 'evening' on an alternate order keeps its rhythm (it counts from the start date)", () => {
    const alternate = build({
      days: range(1, 31).filter((d) => d % 2 === 1),
      schedule: { frequency: "alternate", startDate: "2026-12-01", endDate: "2026-12-31" },
    });
    const result = plan(alternate, { fromDate: date(20), routineType: "evening" });
    // The odd days 21, 23, ..., 31 (the rhythm of the 1st), not the 20th, 22nd, ...
    expect(open(result.order, "evening")).toEqual([21, 23, 25, 27, 29, 31]);
    expect(open(result.order, "morning")).toEqual([9, 11, 13, 15, 17, 19]);
  });

  it("an alternate order whose rhythm was moved by an earlier plan change counts from patternStart", () => {
    const alternate = build({
      days: [...range(1, 9), 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30],
      schedule: { frequency: "alternate", startDate: "2026-12-01", endDate: "2026-12-31", patternStart: "2026-12-10" },
    });
    const result = plan(alternate, { fromDate: date(20), routineType: "evening" });
    expect(open(result.order, "evening")).toEqual([20, 22, 24, 26, 28, 30]);
  });

  it("only 'evening' on a custom order: dates with an open delivery are kept, skipped ones stay skipped", () => {
    const custom = build({ days: [2, 12, 15, 22, 28], schedule: { frequency: "custom", startDate: "2026-12-01", endDate: "2026-12-31" }, delivered: [2] });
    custom.deliveryDates![date(15)].morning = 0;
    custom.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "skipped" } as never;

    const result = plan(withTotal(custom), { fromDate: date(10), routineType: "evening" });
    expect(open(result.order, "evening")).toEqual([12, 22, 28]);
    expect(open(result.order, "morning")).toEqual([]);
    // The 15th was skipped: it stays skipped, it does not turn into an evening delivery.
    expect(result.order.deliveryStatus![date(15)].morning?.status).toBe("skipped");
    expect(result.order.deliveryDates![date(15)].morning).toBe(0);
    expect(result.order.deliveryStatus![date(15)].evening).toBeUndefined();
    expect(result.order.schedule?.frequency).toBe("custom");
  });

  describe("custom order, only a new time slot: a skipped target slot stays skipped (R10)", () => {
    const customBoth = () => {
      const order = build({
        days: [2, 12, 15, 22],
        slots: ["morning", "evening"],
        schedule: { frequency: "custom", startDate: "2026-12-01", endDate: "2026-12-31" },
        delivered: [2],
      });
      order.deliveryDates![date(15)].morning = 0;
      order.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "skipped" } as never;
      order.deliveryDates![date(15)].evening = 500;
      return withTotal(order);
    };

    it("both -> morning: the skipped morning of the 15th stays skipped and is not billed", () => {
      const before = customBoth();
      const result = plan(before, { fromDate: date(10), routineType: "morning" });
      expect(result.order.deliveryStatus![date(15)].morning?.status).toBe("skipped");
      expect(result.order.deliveryDates![date(15)].morning).toBe(0);
      expect(result.order.deliveryStatus![date(15)].evening).toBeUndefined();
      expect(open(result.order, "morning")).toEqual([12, 22]);
      expect(open(result.order, "evening")).toEqual([]);
      expect(result.order.totalPrice).toBe(calculateScheduledItemsTotal(result.order));
    });

    it("both -> evening: the skipped evening of the 15th stays skipped", () => {
      const order = customBoth();
      order.deliveryDates![date(15)] = { morning: 500, evening: 0 };
      order.deliveryStatus![date(15)] = {
        morning: slotValue("pending") as never,
        evening: { ...slotValue("skipped"), note: "skipped" } as never,
      };
      const result = plan(withTotal(order), { fromDate: date(10), routineType: "evening" });
      expect(result.order.deliveryStatus![date(15)].evening?.status).toBe("skipped");
      expect(result.order.deliveryDates![date(15)].evening).toBe(0);
      expect(result.order.deliveryStatus![date(15)].morning).toBeUndefined();
      expect(open(result.order, "evening")).toEqual([12, 22]);
    });

    it("morning -> both: a skipped morning stays skipped, the evening is added", () => {
      const order = build({
        days: [2, 12, 15],
        schedule: { frequency: "custom", startDate: "2026-12-01", endDate: "2026-12-31" },
        delivered: [2],
      });
      order.deliveryDates![date(15)].morning = 0;
      order.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "skipped" } as never;
      const result = plan(withTotal(order), { fromDate: date(10), routineType: "both" });
      expect(result.order.deliveryStatus![date(15)].morning?.status).toBe("skipped");
      expect(result.order.deliveryDates![date(15)].morning).toBe(0);
      expect(open(result.order, "morning")).toEqual([12]);
      expect(open(result.order, "evening")).toEqual([12]);
    });

    it("a slot moved away stays moved and is not recreated", () => {
      const order = customBoth();
      order.deliveryDates![date(15)].morning = 0;
      order.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "moved", movedTo: date(22) } as never;
      const result = plan(withTotal(order), { fromDate: date(10), routineType: "morning" });
      expect(result.order.deliveryStatus![date(15)].morning?.movedTo).toBe(date(22));
      expect(result.order.deliveryDates![date(15)].morning).toBe(0);
    });

    it("nothing would remain: still LAST_DELIVERY", () => {
      const order = build({
        days: [2, 15],
        slots: ["morning", "evening"],
        schedule: { frequency: "custom", startDate: "2026-12-01", endDate: "2026-12-31" },
        delivered: [2],
      });
      order.deliveryDates![date(15)].morning = 0;
      order.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "skipped" } as never;
      expect(refusal(() => plan(withTotal(order), { fromDate: date(10), routineType: "morning" }))).toMatchObject({ code: "LAST_DELIVERY" });
    });
  });

  it("both -> morning from the 10th: the evenings from the 10th go, the mornings are made fresh", () => {
    const result = plan(build({ slots: ["morning", "evening"] }), { fromDate: date(10), routineType: "morning" });
    expect(open(result.order, "evening")).toEqual([9]);
    expect(open(result.order, "morning")).toEqual(range(9, 31));
    expect(result.order.routineType).toBe("morning");
  });

  it("morning -> both from the 10th adds the evenings", () => {
    const result = plan(build(), { fromDate: date(10), routineType: "both" });
    expect(open(result.order, "evening")).toEqual(range(10, 31));
    expect(open(result.order, "morning")).toEqual(range(9, 31));
    expect(result.order.routineType).toBe("both");
  });

  it("today at 10:00: the closed morning stays, the evening of today is changed", () => {
    const result = plan(build(), { fromDate: date(9), routineType: "evening" });
    // The morning of the 9th is closed (cut-off 01:00) and stays a delivery.
    expect(result.order.deliveryDates![date(9)].morning).toBe(500);
    expect(result.order.deliveryStatus![date(9)].morning?.status).toBe("pending");
    expect(open(result.order, "evening")).toEqual(range(9, 31));
    expect(open(result.order, "morning")).toEqual([9]);
    // After 14:00 the evening of the 9th is closed too and is not created.
    const later = plan(build(), { fromDate: date(9), routineType: "evening" }, new Date("2026-12-09T08:30:00Z"));
    expect(later.order.deliveryDates![date(9)].evening).toBeUndefined();
    expect(open(later.order, "evening")).toEqual(range(10, 31));
  });
});

describe("plan change, what is replaced and what stays", () => {
  it("earlier skips, extra evenings and moves from the date on are replaced (D15)", () => {
    const order = build();
    order.deliveryDates![date(15)].morning = 0;
    order.deliveryStatus![date(15)].morning = { ...slotValue("skipped"), note: "skipped" } as never;
    order.deliveryDates![date(17)].evening = 500;
    order.deliveryStatus![date(17)].evening = slotValue() as never;
    order.deliveryDates![date(20)].morning = 0;
    order.deliveryStatus![date(20)].morning = { ...slotValue("skipped"), note: "moved", movedTo: date(22) } as never;
    order.deliveryStatus![date(22)].morning = { ...slotValue(), movedFrom: date(20) } as never;

    const result = plan(withTotal(order), { fromDate: date(10), frequency: "daily" });
    expect(open(result.order, "morning")).toEqual(range(9, 31));
    expect(open(result.order, "evening")).toEqual([]);
    expect(result.order.deliveryStatus![date(17)].evening).toBeUndefined();
    expect(result.order.deliveryStatus![date(20)].morning).toMatchObject({ status: "pending" });
    expect(result.order.deliveryStatus![date(20)].morning).not.toHaveProperty("movedTo");
    expect(result.order.deliveryStatus![date(22)].morning).not.toHaveProperty("movedFrom");
    // The holiday skip of the 15th and the moved date come back as deliveries; the extra evening goes.
    expect(result.summary.added).toEqual([date(15), date(20)].map((d) => ({ date: d, slot: "morning" })));
    expect(result.summary.removed).toEqual([{ date: date(17), slot: "evening" }]);
  });

  it("delivered and agent-skipped slots stay, whatever the new rule says", () => {
    const order = build({ delivered: [...range(1, 8), 12] });
    order.deliveryDates![date(13)].morning = 0;
    order.deliveryStatus![date(13)].morning = { ...slotValue("skipped"), deliveredBy: "agent-1", note: "Skipped by delivery agent" } as never;

    // Mondays only (14, 21, 28).
    const result = plan(withTotal(order), { fromDate: date(10), frequency: "weekdays", weekdays: [1] });
    expect(result.order.deliveryStatus![date(12)].morning).toEqual(order.deliveryStatus![date(12)].morning);
    expect(result.order.deliveryStatus![date(13)].morning).toEqual(order.deliveryStatus![date(13)].morning);
    expect(result.order.deliveryDates![date(13)].morning).toBe(0);
    expect(open(result.order, "morning")).toEqual([9, 14, 21, 28]);
    expect(result.order.deliveryDates).not.toHaveProperty(date(11));
  });

  it("a changed size returns to the order's own size and price", () => {
    const order = build();
    order.deliveryDates![date(14)].morning = 1000;
    order.deliveryStatus![date(14)].morning = slotValue("pending", "1 litre", 58) as never;

    const result = plan(withTotal(order), { fromDate: date(10), frequency: "daily" });
    expect(result.order.deliveryDates![date(14)].morning).toBe(500);
    expect(result.order.deliveryStatus![date(14)].morning).toMatchObject({ quantityKey: "500 ml", unitPrice: 30, quantity: 500 });
  });

  it("a closed slot that is not delivered keeps what it had, including a bigger size", () => {
    const order = build();
    order.deliveryDates![date(9)].morning = 1000;
    order.deliveryStatus![date(9)].morning = slotValue("pending", "1 litre", 58) as never;
    const result = plan(withTotal(order), { fromDate: date(9), frequency: "alternate" });
    expect(result.order.deliveryDates![date(9)].morning).toBe(1000);
    expect(result.order.deliveryStatus![date(9)].morning).toMatchObject({ quantityKey: "1 litre", unitPrice: 58 });
  });

  it("a cancelled flag of a removed or a new slot is cleared", () => {
    const order = build();
    order.cancelledDates = { [date(11)]: { morning: true }, [date(12)]: { morning: true } };
    const result = plan(withTotal(order), { fromDate: date(10), frequency: "alternate" });
    // 11 is removed (rhythm 10, 12, ...), 12 is a new delivery.
    expect(result.order.cancelledDates?.[date(11)]?.morning).toBeFalsy();
    expect(result.order.cancelledDates?.[date(12)]?.morning).toBeFalsy();
    expect(open(result.order, "morning")).toContain(12);
  });

  it("an old order without schedule gets one, from its first and last date", () => {
    const result = plan(build({ schedule: null }), { fromDate: date(10), routineType: "both" });
    expect(result.order.schedule).toEqual({ frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31" });
  });

  it("an order that has not started (waiting for approval) can be changed from its start date", () => {
    const waiting = build({ status: "pending", delivered: [] });
    const result = plan(waiting, { fromDate: date(1), frequency: "alternate" }, new Date("2026-11-30T05:00:00Z"));
    expect(open(result.order, "morning")).toEqual(range(1, 31).filter((d) => d % 2 === 1));
    expect(result.order.deliveryStatus![date(3)].morning?.status).toBe("pending");
    expect(result.order.status).toBe("pending");
  });

  it("the same time slot and no frequency is nothing to change; neither is a mistake", () => {
    const base = build();
    const same = plan(base, { fromDate: date(10), routineType: "morning" });
    expect(same.changed).toBe(false);
    expect(same.order).toBe(base);
    expect(refusal(() => plan(base, { fromDate: date(10) }))).toMatchObject({ code: "INVALID_SCHEDULE", details: { reason: "NO_CHANGE" } });
  });
});

describe("plan change, refusals", () => {
  it("a date before today, or outside the period, is DATE_OUTSIDE_PERIOD", () => {
    expect(refusal(() => plan(build(), { fromDate: date(8), frequency: "alternate" }))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD", statusCode: 400 });
    expect(refusal(() => plan(build(), { fromDate: "2027-01-01", frequency: "alternate" }))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
    expect(refusal(() => plan(build(), { fromDate: "2026-12-32", frequency: "alternate" }))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
    const notStarted = build({ status: "pending", delivered: [], days: range(5, 31), schedule: { frequency: "daily", startDate: "2026-12-05", endDate: "2026-12-31" } });
    expect(refusal(() => plan(notStarted, { fromDate: date(3), frequency: "alternate" }, new Date("2026-12-02T05:00:00Z")))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });

  it("nothing left to deliver after the change is LAST_DELIVERY", () => {
    // 31 Dec 15:00 IST: both cut-offs of the 31st are over and the 31st was delivered.
    const order = build({ delivered: range(1, 31) });
    const after = new Date("2026-12-31T09:30:00Z");
    expect(refusal(() => plan(order, { fromDate: date(31), routineType: "evening" }, after))).toMatchObject({ code: "LAST_DELIVERY", statusCode: 400 });
  });
});

describe("plan change is pure", () => {
  it("does not change its input", () => {
    const frozen = deepFreeze(build());
    const result = plan(frozen, { fromDate: date(10), frequency: "alternate" });
    expect(result.order).not.toBe(frozen);
    expect(frozen.schedule).toEqual({ frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(open(frozen, "morning")).toEqual(range(9, 31));
  });

  it("the total after the change is the total of the scheduled deliveries, each time", () => {
    for (const change of [
      { fromDate: date(10), frequency: "alternate" },
      { fromDate: date(10), frequency: "weekdays", weekdays: [0, 6] },
      { fromDate: date(20), routineType: "both" },
      { fromDate: date(12), routineType: "evening" },
    ]) {
      const result = plan(build(), change);
      expect(result.order.totalPrice).toBe(calculateScheduledItemsTotal(result.order));
      expect(result.summary.totalAfter).toBe(result.order.totalPrice);
    }
  });
});

// ---- Part 2: through the service ---------------------------------------------------------

const UID = "user-1";
let table: MemoryTable;
let notifyAdmins: any;

function seed(order: Order) {
  table.put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA" });
  table.put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
  // The agent's list rows as the order has them now.
  for (const op of deliveryRepository.buildScheduleRowWrites(undefined, order)) {
    const entry = (op as any).replaceOne.replacement;
    table.put({ ...entry, ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus) });
  }
}
const stored = () => table.get("ORDER#order-plan") as Order & Item;
const row = (day: number, slot: string) => table.get(`SCHEDULE#${date(day)}#${slot}`, "ORDER#order-plan");
const records = () => table.where("ORDER#order-plan").filter((item) => String(item.SK).startsWith("CHANGE#"));
const customer = { requesterUid: UID, requesterRole: "user" as const };
let seq = 0;
const run = (change: any, extra: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({
    orderId: "order-plan",
    ...customer,
    requestId: `req-plan-${String(++seq).padStart(4, "0")}`,
    change,
    ...extra,
  } as any);

function freshTable() {
  table = installMemoryTable();
  table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: "ExponentPushToken[test]" });
  table.put({ PK: "USER#admin-1", SK: "PROFILE", uid: "admin-1", name: "Admin Anu", role: "admin", notificationToken: "" });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  freshTable();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("plan change through the service", () => {
  it("saves order, payment, rows and one history record in one transaction", async () => {
    seed(build());
    const result = await run({ type: "plan", fromDate: date(10), frequency: "alternate" });

    expect(result).toMatchObject({ changed: true, replayed: false });
    expect(result.summary).toMatchObject({ totalBefore: 930, totalAfter: 600, deliveriesBefore: 31, deliveriesAfter: 20 });
    expect(table.transactCount()).toBe(1);

    const saved = stored();
    expect(saved.schedule?.frequency).toBe("alternate");
    expect(saved.totalPrice).toBe(600);
    expect(saved.revision).toBe(1);
    expect(saved.scheduleVersion).toBe(1);
    expect((table.get("PAYMENT#pay-plan") as Item).amount).toBe(600);
    // Removed dates lose their row, kept dates keep it.
    expect(row(11, "morning")).toBeUndefined();
    expect(row(10, "morning")).toMatchObject({ slotStatus: "pending" });
    expect(row(12, "morning")).toMatchObject({ slotStatus: "pending" });

    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      type: "plan",
      byUid: UID,
      byRole: "customer",
      fromDate: date(10),
      planBefore: "daily, morning",
      planAfter: "alternate, morning",
      totalBefore: 930,
      totalAfter: 600,
    });
    expect(result.order.revision).toBe(saved.revision);
  });

  it("the biggest save of S3, a time slot change that changes every row, is 65 items", async () => {
    // 1 Dec 00:30 IST, nothing delivered. Morning only -> evening only from today: 31 rows go, 31 are new.
    vi.setSystemTime(new Date("2026-11-30T19:00:00Z"));
    seed(build({ delivered: [] }));
    await run({ type: "plan", fromDate: date(1), routineType: "evening" });

    expect(table.transactions).toHaveLength(1);
    const writes = table.transactions[0];
    expect(writes).toHaveLength(65);
    expect(writes[0]).toMatchObject({ collection: "orders", doc: { id: "order-plan" } });
    expect(writes[1]).toMatchObject({ collection: "payments", filter: { id: "pay-plan" } });
    expect(writes[64]).toMatchObject({ collection: "orderChanges", type: "insert" });
    expect(writes.filter((write) => write.type === "delete")).toHaveLength(31);
    expect(writes.filter((write) => write.collection === "deliverySlots" && write.type === "replace")).toHaveLength(31);
    expect(row(1, "morning")).toBeUndefined();
    expect(row(31, "evening")).toMatchObject({ slotStatus: "pending" });
  });

  it("the same requestId twice is one change, one record, one message", async () => {
    seed(build());
    const change = { type: "plan", fromDate: date(10), frequency: "alternate" };
    const first = await run(change, { requestId: "req-plan-same" });
    const second = await run(change, { requestId: "req-plan-same" });
    expect(first.changed).toBe(true);
    expect(second).toMatchObject({ changed: false, replayed: true });
    expect(records()).toHaveLength(1);
    expect(table.transactCount()).toBe(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ type: "subscription_changed", orderId: "order-plan" });
  });

  it("an old version or a changed total is 409 ORDER_CHANGED and nothing is saved", async () => {
    seed(build());
    const change = { type: "plan", fromDate: date(10), frequency: "alternate" };
    await expect(run(change, { scheduleVersion: 3, totalPrice: 600 })).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    await expect(run(change, { scheduleVersion: 0, totalPrice: 931 })).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    expect(table.transactCount()).toBe(0);
    await expect(run(change, { scheduleVersion: 0, totalPrice: 600 })).resolves.toMatchObject({ changed: true });
  });

  it("the preview saves nothing and gives the version and the new total", async () => {
    seed(build());
    const preview = await subscriptionChangeService.preview({
      orderId: "order-plan",
      ...customer,
      change: { type: "plan", fromDate: date(10), frequency: "alternate" } as never,
    });
    expect(preview).toMatchObject({ scheduleVersion: 0, summary: { totalBefore: 930, totalAfter: 600 } });
    expect(preview.summary.removed).toHaveLength(11);
    expect(table.transactCount()).toBe(0);
    expect(table.outside).toEqual([]);
  });

  it("an admin can change the plan and the history says admin; a stranger is refused", async () => {
    seed(build());
    await run({ type: "plan", fromDate: date(10), routineType: "both" }, { requesterUid: "admin-1", requesterRole: "admin" });
    expect(records()[0]).toMatchObject({ byRole: "admin", byUid: "admin-1", byName: "Admin Anu", type: "plan" });
    await expect(
      run({ type: "plan", fromDate: date(12), routineType: "morning" }, { requesterUid: "stranger", requesterRole: "user" }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("a paid or cancelled order is refused; an order waiting for approval is allowed", async () => {
    const paid = build();
    paid.paymentDetails = { ...paid.paymentDetails!, success: true };
    seed(paid);
    await expect(run({ type: "plan", fromDate: date(10), frequency: "alternate" })).rejects.toMatchObject({ code: "ORDER_PAID", statusCode: 409 });

    freshTable();
    seed(build({ status: "cancelled" }));
    await expect(run({ type: "plan", fromDate: date(10), frequency: "alternate" })).rejects.toMatchObject({ code: "ORDER_CLOSED" });

    freshTable();
    seed(build({ status: "pending", delivered: [] }));
    vi.setSystemTime(new Date("2026-11-30T05:00:00Z"));
    await expect(run({ type: "plan", fromDate: date(1), frequency: "alternate" })).resolves.toMatchObject({ changed: true });
  });

  it("a rule that gives no date is 400 INVALID_SCHEDULE and nothing is saved", async () => {
    seed(build());
    await expect(run({ type: "plan", fromDate: date(29), frequency: "weekdays", weekdays: [1] })).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_SCHEDULE",
      details: { reason: "EMPTY_SCHEDULE" },
    });
    expect(table.transactCount()).toBe(0);
    expect(records()).toHaveLength(0);
  });
});
