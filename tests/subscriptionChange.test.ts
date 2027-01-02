import { describe, expect, it } from "vitest";
import { Order } from "../src/models/domain";
import { calculateScheduledItemsTotal } from "../src/utils/pricing";
import { slotCutoffMs } from "../src/utils/schedule";
import {
  applyDayChange,
  assertDeliveryRemains,
  assertOrderOpen,
  isSlotFixed,
  orderUnitPrice,
  withScheduledTotal,
} from "../src/utils/subscriptionChange";

// Pure rules of plan v6 slice S2 (day changes). No database, no clock: `now` is passed in.
// Run also with TZ=UTC; the results must not change.
//
// Base order: 16-31 Dec 2026, 500 ml morning at 30, 16 Dec delivered, total 480.
// "Now" is 17 Dec 10:00 IST unless a test says otherwise.

const NOW = new Date("2026-12-17T04:30:00Z");
const ist = (text: string) => new Date(`${text}+05:30`);

const pendingSlot = (quantityKey = "500 ml", unitPrice: number | undefined = 30) => ({
  status: "pending" as const,
  quantity: quantityKey === "1 litre" ? 1000 : 500,
  quantityKey,
  ...(unitPrice === undefined ? {} : { unitPrice }),
  deliveredBy: "N/A",
  deliveredAt: null,
  note: "N/A",
});

function base(extra: Partial<Order> = {}): Order {
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  for (let day = 16; day <= 31; day++) {
    const date = `2026-12-${day}`;
    deliveryDates[date] = { morning: 500 };
    deliveryStatus[date] = {
      morning:
        day === 16
          ? { ...pendingSlot(), status: "delivered", deliveredBy: "agent-1", deliveredAt: "2026-12-16T01:00:00.000Z", note: "delivered" }
          : pendingSlot(),
    };
  }
  return {
    id: "order-1",
    userId: "user-1",
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, totalPrice: 480 }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": 30, "1 litre": 58 } },
    totalPrice: 480,
    deliveredPrice: 30,
    orderDate: "2026-12-15T06:35:00.000Z",
    status: "in-progress",
    activationDate: Date.parse("2026-12-16T00:00:00+05:30"),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: "morning",
    deliveryDates,
    deliveryStatus,
    deliveredDates: { "2026-12-16": { morning: true } },
    schedule: { frequency: "daily", startDate: "2026-12-16", endDate: "2026-12-31" },
    scheduleVersion: 0,
    paymentId: "pay-1",
    paymentDetails: { id: "pay-1", userId: "user-1", amount: 480, method: "cod", success: false },
    assignedTo: null,
    deliveredBy: null,
    address: { id: "addr-1", isApproved: "approved" },
    ...extra,
  } as unknown as Order;
}

/** Same order with an evening slot on every date as well (both). */
function both(): Order {
  const order = base();
  for (const date of Object.keys(order.deliveryDates!)) {
    order.deliveryDates![date].evening = 500;
    order.deliveryStatus![date].evening = pendingSlot();
  }
  order.routineType = "both";
  order.totalPrice = 960;
  return order;
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const inner of Object.values(value as object)) deepFreeze(inner);
  }
  return value;
};

const refused = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error as { statusCode: number; code: string; details?: any };
  }
  throw new Error("expected the change to be refused");
};

const skip = (order: Order, date: string, slots: ("morning" | "evening")[], now = NOW) =>
  applyDayChange(order, { type: "skip", date, slots }, now);

describe("cut-off (R1): morning closes 05:00 IST, evening 15:30 IST, on the delivery day", () => {
  const order = base();
  order.deliveryDates!["2026-12-18"].evening = 500;
  order.deliveryStatus!["2026-12-18"].evening = pendingSlot();

  it("morning: 04:59:59 is open, 05:00:00 is closed", () => {
    expect(isSlotFixed(order, "2026-12-18", "morning", ist("2026-12-18T04:59:59"))).toBe(false);
    expect(isSlotFixed(order, "2026-12-18", "morning", ist("2026-12-18T05:00:00"))).toBe(true);
  });

  it("evening: 15:29:59 is open, 15:30:00 is closed", () => {
    expect(isSlotFixed(order, "2026-12-18", "evening", ist("2026-12-18T15:29:59"))).toBe(false);
    expect(isSlotFixed(order, "2026-12-18", "evening", ist("2026-12-18T15:30:00"))).toBe(true);
  });

  it("is checked per slot, not per day: at 10:00 the morning is fixed and the evening is not", () => {
    const at = ist("2026-12-18T10:00:00");
    expect(isSlotFixed(order, "2026-12-18", "morning", at)).toBe(true);
    expect(isSlotFixed(order, "2026-12-18", "evening", at)).toBe(false);
  });

  it("a delivered slot is fixed before the cut-off", () => {
    const delivered = base();
    delivered.deliveryStatus!["2026-12-20"].morning = { ...pendingSlot(), status: "delivered", deliveredBy: "agent-1", deliveredAt: "x", note: "d" };
    expect(isSlotFixed(delivered, "2026-12-20", "morning", NOW)).toBe(true);
  });

  it("a slot skipped by the agent is fixed, one skipped by the customer is not", () => {
    const skipped = base();
    skipped.deliveryDates!["2026-12-20"].morning = 0;
    skipped.deliveryStatus!["2026-12-20"].morning = { ...pendingSlot(), status: "skipped", deliveredBy: "Agent Raj", deliveredAt: "x", note: "Skipped by delivery agent" };
    skipped.deliveryDates!["2026-12-21"].morning = 0;
    skipped.deliveryStatus!["2026-12-21"].morning = { ...pendingSlot(), status: "skipped", note: "skipped" };
    expect(isSlotFixed(skipped, "2026-12-20", "morning", NOW)).toBe(true);
    expect(isSlotFixed(skipped, "2026-12-21", "morning", NOW)).toBe(false);
  });

  it("a date before today is fixed", () => {
    expect(isSlotFixed(order, "2026-12-16", "evening", NOW)).toBe(true);
  });
});

describe("skip", () => {
  it("skips one slot: quantity 0, status skipped, total lower by the slot price", () => {
    const { order, summary, changed } = skip(base(), "2026-12-19", ["morning"]);
    expect(changed).toBe(true);
    expect(order.deliveryDates!["2026-12-19"].morning).toBe(0);
    expect(order.deliveryStatus!["2026-12-19"].morning).toMatchObject({
      status: "skipped",
      quantity: 500,
      quantityKey: "500 ml",
      unitPrice: 30,
      deliveredBy: "N/A",
      note: "skipped",
    });
    expect(order.totalPrice).toBe(450);
    expect(order.paymentDetails?.amount).toBe(450);
    expect(order.orderItems[0].totalPrice).toBe(450);
    expect(summary).toMatchObject({
      removed: [{ date: "2026-12-19", slot: "morning" }],
      added: [],
      deliveriesBefore: 16,
      deliveriesAfter: 15,
      totalBefore: 480,
      totalAfter: 450,
    });
    expect(order.scheduleVersion).toBe(1);
    expect(order.updatedAt).toBe(NOW.toISOString());
  });

  it("skips both slots of a date", () => {
    const { order, summary } = skip(both(), "2026-12-19", ["morning", "evening"]);
    expect(order.deliveryDates!["2026-12-19"]).toEqual({ morning: 0, evening: 0 });
    expect(summary.removed).toHaveLength(2);
    expect(order.totalPrice).toBe(900);
  });

  it("skipping a skipped slot again changes nothing", () => {
    const first = skip(base(), "2026-12-19", ["morning"]).order;
    const again = skip(first, "2026-12-19", ["morning"]);
    expect(again.changed).toBe(false);
    expect(again.summary.removed).toEqual([]);
    expect(again.order.totalPrice).toBe(450);
  });

  it("refuses a slot whose cut-off has passed (SLOT_LOCKED)", () => {
    const error = refused(() => skip(base(), "2026-12-17", ["morning"], NOW));
    expect(error).toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
  });

  it("today's evening may still be skipped at 13:00, the morning may not", () => {
    const order = both();
    const at = ist("2026-12-17T13:00:00");
    expect(skip(order, "2026-12-17", ["evening"], at).changed).toBe(true);
    expect(refused(() => skip(order, "2026-12-17", ["morning"], at))).toMatchObject({ code: "SLOT_LOCKED" });
  });

  it("refuses a delivered slot and a slot skipped by the agent", () => {
    const order = base();
    order.deliveryDates!["2026-12-20"].morning = 0;
    order.deliveryStatus!["2026-12-20"].morning = { ...pendingSlot(), status: "skipped", deliveredBy: "Agent Raj", deliveredAt: "x", note: "n" };
    expect(refused(() => skip(order, "2026-12-16", ["morning"], ist("2026-12-15T10:00:00")))).toMatchObject({ code: "SLOT_LOCKED" });
    expect(refused(() => skip(order, "2026-12-20", ["morning"]))).toMatchObject({ code: "SLOT_LOCKED" });
  });

  it("a slot that does not exist gives SLOT_NOT_FOUND", () => {
    expect(refused(() => skip(base(), "2026-12-19", ["evening"]))).toMatchObject({ statusCode: 400, code: "SLOT_NOT_FOUND" });
  });

  it("the last remaining delivery cannot be skipped (LAST_DELIVERY)", () => {
    let order = base();
    order.deliveryStatus!["2026-12-17"].morning = { ...pendingSlot(), status: "delivered", deliveredBy: "agent-1", deliveredAt: "x", note: "d" };
    for (let day = 18; day <= 30; day++) order = skip(order, `2026-12-${day}`, ["morning"]).order;
    const error = refused(() => skip(order, "2026-12-31", ["morning"]));
    expect(error).toMatchObject({ statusCode: 400, code: "LAST_DELIVERY" });
  });

  it("today's delivery that only the cut-off fixes still counts as remaining (R5)", () => {
    // 17 Dec morning is past its cut-off but not delivered yet: it will still be delivered.
    let order = base();
    for (let day = 18; day <= 30; day++) order = skip(order, `2026-12-${day}`, ["morning"]).order;
    expect(skip(order, "2026-12-31", ["morning"]).changed).toBe(true);
  });

  it("outside the subscription period gives DATE_OUTSIDE_PERIOD", () => {
    expect(refused(() => skip(base(), "2027-01-02", ["morning"]))).toMatchObject({ statusCode: 400, code: "DATE_OUTSIDE_PERIOD" });
    expect(refused(() => skip(base(), "2026-12-10", ["morning"], ist("2026-12-09T10:00:00")))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });
});

describe("restore (R8)", () => {
  it("brings a skipped slot back at the size and price it had", () => {
    const order = base();
    order.deliveryDates!["2026-12-19"].morning = 1000;
    order.deliveryStatus!["2026-12-19"].morning = pendingSlot("1 litre", 58);
    order.totalPrice = 508;
    const skipped = skip(order, "2026-12-19", ["morning"]).order;
    expect(skipped.totalPrice).toBe(450);

    const { order: restored, summary, changed } = applyDayChange(skipped, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW);
    expect(changed).toBe(true);
    expect(restored.deliveryDates!["2026-12-19"].morning).toBe(1000);
    expect(restored.deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "pending", quantity: 1000, quantityKey: "1 litre", unitPrice: 58, note: "N/A" });
    expect(restored.totalPrice).toBe(508);
    expect(summary.added).toEqual([{ date: "2026-12-19", slot: "morning" }]);
    expect(summary.totalBefore).toBe(450);
    expect(summary.totalAfter).toBe(508);
  });

  it("restoring a slot that is not skipped changes nothing", () => {
    const result = applyDayChange(base(), { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW, { lenient: true });
    expect(result.changed).toBe(false);
  });

  it("a slot skipped by the agent cannot be restored", () => {
    const order = base();
    order.deliveryDates!["2026-12-20"].morning = 0;
    order.deliveryStatus!["2026-12-20"].morning = { ...pendingSlot(), status: "skipped", deliveredBy: "Agent Raj", deliveredAt: "x", note: "Skipped by delivery agent" };
    expect(refused(() => applyDayChange(order, { type: "restore", date: "2026-12-20", slots: ["morning"] }, NOW))).toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
  });

  it("after the cut-off a skipped slot cannot be restored", () => {
    const skipped = skip(base(), "2026-12-18", ["morning"]).order;
    expect(refused(() => applyDayChange(skipped, { type: "restore", date: "2026-12-18", slots: ["morning"] }, ist("2026-12-18T06:00:00")))).toMatchObject({ code: "SLOT_LOCKED" });
  });

  it("clears an old cancelledDates flag of that slot", () => {
    const order = skip(base(), "2026-12-19", ["morning"]).order;
    order.cancelledDates = { "2026-12-19": { morning: true } };
    const restored = applyDayChange(order, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW).order;
    expect(restored.cancelledDates?.["2026-12-19"]?.morning).toBe(false);
    expect(restored.totalPrice).toBe(480);
  });

  it("a legacy skip (quantity 0, no status) is restored at the order's size", () => {
    const order = base();
    order.deliveryDates!["2026-12-19"].morning = 0;
    delete order.deliveryStatus!["2026-12-19"];
    order.totalPrice = 450;
    const restored = applyDayChange(order, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW).order;
    expect(restored.deliveryDates!["2026-12-19"].morning).toBe(500);
    expect(restored.totalPrice).toBe(480);
  });
});

describe("add (R6, R8, D19)", () => {
  it("adds a delivery on a date that has none, at the order's size and price", () => {
    const order = base();
    delete order.deliveryDates!["2026-12-19"];
    delete order.deliveryStatus!["2026-12-19"];
    order.totalPrice = 450;
    const { order: added, summary } = applyDayChange(order, { type: "add", date: "2026-12-19", slots: ["morning"] }, NOW);
    expect(added.deliveryDates!["2026-12-19"].morning).toBe(500);
    expect(added.deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "pending", quantity: 500, quantityKey: "500 ml", unitPrice: 30 });
    expect(added.totalPrice).toBe(480);
    expect(summary.added).toEqual([{ date: "2026-12-19", slot: "morning" }]);
    expect(summary.deliveriesAfter).toBe(summary.deliveriesBefore + 1);
  });

  it("adds on a skipped slot, at the order's size and price, not the old slot's", () => {
    const order = base();
    order.deliveryDates!["2026-12-19"].morning = 1000;
    order.deliveryStatus!["2026-12-19"].morning = pendingSlot("1 litre", 58);
    const skipped = skip(order, "2026-12-19", ["morning"]).order;
    const added = applyDayChange(skipped, { type: "add", date: "2026-12-19", slots: ["morning"] }, NOW).order;
    expect(added.deliveryDates!["2026-12-19"].morning).toBe(500);
    expect(added.deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "pending", quantityKey: "500 ml", unitPrice: 30 });
    expect(added.deliveryStatus!["2026-12-19"].morning).not.toHaveProperty("quantityChange");
  });

  it("an extra evening on a morning-only order", () => {
    const { order: added, summary } = applyDayChange(base(), { type: "add", date: "2026-12-20", slots: ["evening"] }, NOW);
    expect(added.deliveryDates!["2026-12-20"]).toEqual({ morning: 500, evening: 500 });
    expect(added.deliveryStatus!["2026-12-20"].evening).toMatchObject({ status: "pending", unitPrice: 30 });
    expect(added.totalPrice).toBe(510);
    expect(summary.added).toEqual([{ date: "2026-12-20", slot: "evening" }]);
  });

  it("today's evening may be added until 15:30, also when the morning was delivered", () => {
    const order = base();
    order.deliveryDates!["2026-12-17"] = { morning: 500 };
    order.deliveryStatus!["2026-12-17"] = { morning: { ...pendingSlot(), status: "delivered" } };
    const add = (at: string) => applyDayChange(order, { type: "add", date: "2026-12-17", slots: ["evening"] }, ist(at));
    expect(add("2026-12-17T15:29:59").changed).toBe(true);
    expect(refused(() => add("2026-12-17T15:30:00"))).toMatchObject({ code: "SLOT_LOCKED" });
  });

  it("a slot that already has an open delivery is SLOT_TAKEN", () => {
    expect(refused(() => applyDayChange(base(), { type: "add", date: "2026-12-19", slots: ["morning"] }, NOW))).toMatchObject({ statusCode: 409, code: "SLOT_TAKEN" });
  });

  it("clears the cancelledDates flag of the slot", () => {
    const order = base();
    order.cancelledDates = { "2026-12-20": { evening: true } };
    const added = applyDayChange(order, { type: "add", date: "2026-12-20", slots: ["evening"] }, NOW).order;
    expect(added.cancelledDates?.["2026-12-20"]?.evening).toBe(false);
    expect(added.totalPrice).toBe(510);
  });

  it("before the start date and after the month end: DATE_OUTSIDE_PERIOD", () => {
    expect(refused(() => applyDayChange(base(), { type: "add", date: "2026-12-15", slots: ["evening"] }, ist("2026-12-14T10:00:00")))).toMatchObject({ statusCode: 400, code: "DATE_OUTSIDE_PERIOD" });
    expect(refused(() => applyDayChange(base(), { type: "add", date: "2027-01-01", slots: ["evening"] }, NOW))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });

  it("a date that is not a real date is refused", () => {
    expect(refused(() => applyDayChange(base(), { type: "add", date: "2026-12-32", slots: ["evening"] }, NOW))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });
});

describe("move (R9, D14)", () => {
  const move = (order: Order, fromDate: string, toDate: string, slots: ("morning" | "evening")[] = ["morning"], now = NOW) =>
    applyDayChange(order, { type: "move", fromDate, toDate, slots }, now);

  it("moves to a free date: the old slot stays 'skipped' with movedTo, the new one has movedFrom", () => {
    const order = base();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    order.totalPrice = 450;
    const { order: moved, summary } = move(order, "2026-12-19", "2026-12-22");
    expect(moved.deliveryDates!["2026-12-19"].morning).toBe(0);
    expect(moved.deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "skipped", note: "moved", movedTo: "2026-12-22", quantity: 500, unitPrice: 30 });
    expect(moved.deliveryDates!["2026-12-22"].morning).toBe(500);
    expect(moved.deliveryStatus!["2026-12-22"].morning).toMatchObject({ status: "pending", quantity: 500, quantityKey: "500 ml", unitPrice: 30, movedFrom: "2026-12-19" });
    expect(moved.totalPrice).toBe(450);
    expect(summary.removed).toEqual([{ date: "2026-12-19", slot: "morning" }]);
    expect(summary.added).toEqual([{ date: "2026-12-22", slot: "morning" }]);
  });

  it("keeps the size and the price of the moved delivery", () => {
    const order = base();
    order.deliveryDates!["2026-12-19"].morning = 1000;
    order.deliveryStatus!["2026-12-19"].morning = pendingSlot("1 litre", 58);
    order.deliveryDates!["2026-12-22"].morning = 0;
    order.deliveryStatus!["2026-12-22"].morning = { ...pendingSlot(), status: "skipped", note: "skipped" };
    order.totalPrice = 508 - 30;
    const moved = move(order, "2026-12-19", "2026-12-22").order;
    expect(moved.deliveryDates!["2026-12-22"].morning).toBe(1000);
    expect(moved.deliveryStatus!["2026-12-22"].morning).toMatchObject({ quantityKey: "1 litre", unitPrice: 58, status: "pending" });
    expect(moved.totalPrice).toBe(478);
  });

  it("moves both slots of a date together", () => {
    const order = both();
    order.deliveryDates!["2026-12-22"] = {};
    order.deliveryStatus!["2026-12-22"] = {};
    const moved = move(order, "2026-12-19", "2026-12-22", ["morning", "evening"]).order;
    expect(moved.deliveryDates!["2026-12-22"]).toEqual({ morning: 500, evening: 500 });
    expect(moved.deliveryDates!["2026-12-19"]).toEqual({ morning: 0, evening: 0 });
    expect(moved.totalPrice).toBe(900);
  });

  it("refuses a target that is taken (SLOT_TAKEN) and changes nothing", () => {
    expect(refused(() => move(base(), "2026-12-19", "2026-12-22"))).toMatchObject({ statusCode: 409, code: "SLOT_TAKEN" });
  });

  it("refuses the same date", () => {
    expect(refused(() => move(base(), "2026-12-19", "2026-12-19"))).toMatchObject({ statusCode: 400, code: "INVALID_SCHEDULE" });
  });

  it("moving there and back again gives a normal delivery on the first date", () => {
    const order = base();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    order.totalPrice = 450;
    const there = move(order, "2026-12-19", "2026-12-22").order;
    const back = move(there, "2026-12-22", "2026-12-19").order;
    expect(back.deliveryDates!["2026-12-19"].morning).toBe(500);
    expect(back.deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "pending", movedFrom: "2026-12-22" });
    expect(back.deliveryStatus!["2026-12-19"].morning).not.toHaveProperty("movedTo");
    expect(back.deliveryDates!["2026-12-22"].morning).toBe(0);
    expect(back.deliveryStatus!["2026-12-22"].morning).toMatchObject({ status: "skipped", movedTo: "2026-12-19" });
    expect(back.deliveryStatus!["2026-12-22"].morning).not.toHaveProperty("movedFrom");
    expect(back.totalPrice).toBe(450);
  });

  it("a moved slot cannot be restored, but can be added to", () => {
    const order = base();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    const moved = move(order, "2026-12-19", "2026-12-22").order;
    expect(refused(() => applyDayChange(moved, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW))).toMatchObject({ code: "SLOT_LOCKED" });
    const added = applyDayChange(moved, { type: "add", date: "2026-12-19", slots: ["morning"] }, NOW).order;
    expect(added.deliveryDates!["2026-12-19"].morning).toBe(500);
    expect(added.deliveryStatus!["2026-12-19"].morning).not.toHaveProperty("movedTo");
  });

  it("source or target outside the period: DATE_OUTSIDE_PERIOD", () => {
    expect(refused(() => move(base(), "2026-12-19", "2027-01-03"))).toMatchObject({ statusCode: 400, code: "DATE_OUTSIDE_PERIOD" });
    expect(refused(() => move(base(), "2026-12-19", "2026-12-10"))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });

  it("a source that has no delivery is SLOT_NOT_FOUND, a fixed source or target is SLOT_LOCKED", () => {
    const order = base();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    expect(refused(() => move(order, "2026-12-22", "2026-12-23"))).toMatchObject({ code: "SLOT_NOT_FOUND" });
    expect(refused(() => move(order, "2026-12-17", "2026-12-22"))).toMatchObject({ code: "SLOT_LOCKED" });
    expect(refused(() => move(order, "2026-12-19", "2026-12-17"))).toMatchObject({ code: "SLOT_LOCKED" });
  });
});

describe("old orders", () => {
  it("without `schedule`: the period is the first to the last date of deliveryDates", () => {
    const order = base();
    delete order.schedule;
    expect(skip(order, "2026-12-19", ["morning"]).order.totalPrice).toBe(450);
    expect(refused(() => skip(order, "2026-12-14", ["morning"], ist("2026-12-13T10:00:00")))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
    expect(refused(() => applyDayChange(order, { type: "add", date: "2027-01-01", slots: ["evening"] }, NOW))).toMatchObject({ code: "DATE_OUTSIDE_PERIOD" });
  });

  it("without slot prices: totals come from the snapshot and a skip, restore and add work", () => {
    const order = base();
    for (const date of Object.keys(order.deliveryStatus!)) {
      const { unitPrice: _price, ...rest } = order.deliveryStatus![date].morning!;
      order.deliveryStatus![date].morning = rest as never;
    }
    const skipped = skip(order, "2026-12-19", ["morning"]);
    expect(skipped.order.totalPrice).toBe(450);
    expect(applyDayChange(skipped.order, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW).order.totalPrice).toBe(480);
    expect(applyDayChange(order, { type: "add", date: "2026-12-20", slots: ["evening"] }, NOW).order.totalPrice).toBe(510);
  });

  it("without snapshot: the item price is the order price", () => {
    const order = base();
    delete order.pricingSnapshot;
    for (const date of Object.keys(order.deliveryStatus!)) {
      const { unitPrice: _price, ...rest } = order.deliveryStatus![date].morning!;
      order.deliveryStatus![date].morning = rest as never;
    }
    expect(orderUnitPrice(order, "500 ml")).toBe(30);
    expect(orderUnitPrice(order, "1 litre")).toBeNull();
    const added = applyDayChange(order, { type: "add", date: "2026-12-20", slots: ["evening"] }, NOW).order;
    expect(added.deliveryStatus!["2026-12-20"].evening).toMatchObject({ unitPrice: 30 });
    expect(added.totalPrice).toBe(510);
  });

  it("without deliveryDates: nothing to change", () => {
    const order = base();
    delete order.deliveryDates;
    expect(refused(() => assertOrderOpen(order))).toMatchObject({ statusCode: 409, code: "NOTHING_TO_CHANGE" });
  });

  it("orderUnitPrice: snapshot first, then the item price for the order's own size", () => {
    const order = base();
    expect(orderUnitPrice(order, "500 ml")).toBe(30);
    expect(orderUnitPrice(order, "1 litre")).toBe(58);
    expect(orderUnitPrice(order, "2 litre")).toBeNull();
  });
});

describe("totals (R7)", () => {
  it("withScheduledTotal sets total, item total and payment amount from the scheduled deliveries", () => {
    const order = base();
    order.deliveryDates!["2026-12-19"].morning = 0;
    order.deliveryStatus!["2026-12-19"].morning = { ...pendingSlot(), status: "skipped" };
    const next = withScheduledTotal(order);
    expect(next.totalPrice).toBe(450);
    expect(next.orderItems[0].totalPrice).toBe(450);
    expect(next.paymentDetails).toMatchObject({ amount: 450, id: "pay-1", userId: "user-1", method: "cod", success: false });
    expect(next.totalPrice).toBe(calculateScheduledItemsTotal(order));
  });

  it("an order without a computable total is returned as it is", () => {
    const order = base({ deliveryDates: {} });
    expect(withScheduledTotal(order)).toBe(order);
  });

  it("a one-time order keeps its total", () => {
    const order = base({ isRecurring: false });
    expect(withScheduledTotal(order)).toBe(order);
  });
});

describe("order state (R3, D24)", () => {
  it("pending and in-progress orders are open, also one waiting for approval", () => {
    expect(() => assertOrderOpen(base())).not.toThrow();
    expect(() => assertOrderOpen(base({ status: "pending", activationDate: null }))).not.toThrow();
  });

  it("cancelled and delivered orders are closed (ORDER_CLOSED)", () => {
    expect(refused(() => assertOrderOpen(base({ status: "cancelled" })))).toMatchObject({ statusCode: 409, code: "ORDER_CLOSED" });
    expect(refused(() => assertOrderOpen(base({ status: "delivered" })))).toMatchObject({ code: "ORDER_CLOSED" });
  });

  it("an order marked as paid is refused (ORDER_PAID)", () => {
    const paid = base();
    paid.paymentDetails = { ...paid.paymentDetails!, success: true };
    expect(refused(() => assertOrderOpen(paid))).toMatchObject({ statusCode: 409, code: "ORDER_PAID" });
  });

  it("a one-time order is not a subscription", () => {
    expect(refused(() => assertOrderOpen(base({ isRecurring: false })))).toMatchObject({ code: "ORDER_CLOSED" });
  });

  it("assertDeliveryRemains: needs a delivery today or later that is not delivered or skipped", () => {
    expect(() => assertDeliveryRemains(base(), NOW)).not.toThrow();
    const done = base();
    for (const [date, slots] of Object.entries(done.deliveryDates!)) {
      if (date !== "2026-12-16") {
        slots.morning = 0;
        done.deliveryStatus![date].morning = { ...pendingSlot(), status: "skipped" };
      }
    }
    expect(refused(() => assertDeliveryRemains(done, NOW))).toMatchObject({ statusCode: 400, code: "LAST_DELIVERY" });
  });
});

describe("the input is never changed", () => {
  it("every change leaves a deep-frozen input untouched", () => {
    const source = base();
    delete source.deliveryDates!["2026-12-22"];
    delete source.deliveryStatus!["2026-12-22"];
    const input = deepFreeze(source);
    const snapshot = JSON.stringify(input);
    const skipped = skip(input, "2026-12-19", ["morning"]);
    applyDayChange(skipped.order, { type: "restore", date: "2026-12-19", slots: ["morning"] }, NOW);
    applyDayChange(input, { type: "add", date: "2026-12-20", slots: ["evening"] }, NOW);
    applyDayChange(input, { type: "move", fromDate: "2026-12-19", toDate: "2026-12-22", slots: ["morning"] }, NOW);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});
