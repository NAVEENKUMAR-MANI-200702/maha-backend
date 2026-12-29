import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, DeliverySlot, Order } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { productRepository } from "../src/repositories/productRepository";
import orderRoutes from "../src/routes/orderRoutes";
import { notificationService } from "../src/services/notificationService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { calculateDeliveredMetrics, calculateScheduledItemsTotal } from "../src/utils/pricing";
import { applyDayChange, applyPlanChange, settleAddressRequest } from "../src/utils/subscriptionChange";
import { scheduleKeys } from "../scripts/dynamodb/legacy/dynamoKeys";
import { installMemoryTable, Item, MemoryTable } from "./helpers/memoryTable";

// The quantity of all remaining deliveries in one change. Made-up data.
// December 2026, both times of day, 500 ml at 30, 1 to 8 December delivered.
// "Now" is 9 Dec 10:00 IST: the morning of the 9th is closed, its evening is still open.
const NOW = new Date("2026-12-09T04:30:00Z");
const UID = "user-1";
const date = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;
const SMALL = ["500 ml", 500, 30];
const LITRE = ["1 litre", 1000, 58];

function build(options: { slots?: DeliverySlot[]; extra?: Partial<Order> } = {}): Order {
  const slots = options.slots ?? ["morning", "evening"];
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  for (let day = 1; day <= 31; day++) {
    deliveryDates[date(day)] = {};
    deliveryStatus[date(day)] = {};
    for (const slot of slots) {
      deliveryDates[date(day)][slot] = 500;
      deliveryStatus[date(day)][slot] = {
        status: day <= 8 ? "delivered" : "pending", quantity: 500, quantityKey: "500 ml", unitPrice: 30,
        deliveredBy: day <= 8 ? "agent-1" : "N/A", deliveredAt: null, note: "N/A",
      } as never;
    }
  }
  return withTotal({
    id: "order-1", userId: UID, quantity: "500 ml",
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, basePrice: 28, totalPrice: 0 }],
    pricingSnapshot: { distanceKm: 3, quantityPrices: { "500 ml": 30, "1 litre": 58 }, basePrices: { "500 ml": 28, "1 litre": 55 } },
    totalPrice: 0, orderDate: "2026-11-30T06:35:00.000Z", status: "in-progress",
    activationDate: Date.parse("2026-12-01T00:00:00+05:30"), isRecurring: true, recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0], deliveryDates, deliveryStatus, deliveredDates: {},
    schedule: { frequency: "daily", startDate: date(1), endDate: date(31) }, scheduleVersion: 0,
    paymentId: "pay-1", paymentDetails: { id: "pay-1", userId: UID, amount: 0, method: "cod", success: false },
    assignedTo: null, deliveredBy: null, address: { id: "home", isApproved: "approved", latitude: "13.08", longitude: "80.27" },
    ...options.extra,
  } as unknown as Order);
}
function withTotal(order: Order): Order {
  const total = calculateScheduledItemsTotal(order) as number;
  return { ...order, totalPrice: total, paymentDetails: { ...order.paymentDetails!, amount: total } };
}

const plan = (order: Order, change: Record<string, unknown>) =>
  applyPlanChange(order, { type: "plan", fromDate: date(10), ...change } as never, NOW);
const day = (order: Order, change: object) => applyDayChange(order, change as never, NOW).order;
const at = (order: Order, dayNumber: number, slot: DeliverySlot) => {
  const status = order.deliveryStatus?.[date(dayNumber)]?.[slot];
  return status && [status.quantityKey, order.deliveryDates?.[date(dayNumber)]?.[slot], status.unitPrice];
};
const codeOf = (fn: () => unknown) => {
  try { fn(); } catch (error) { return (error as { code: string }).code; }
  throw new Error("expected a refusal");
};

describe("only the quantity changes", () => {
  it("every open delivery from the date has the new size and price, earlier ones stay (Q1, Q9)", () => {
    const order = build();
    const { order: next, summary, changed } = plan(order, { quantities: { morning: "1 litre", evening: "1 litre" } });
    expect(changed).toBe(true);
    expect(at(next, 9, "evening")).toEqual(SMALL);
    for (const slot of ["morning", "evening"] as const) {
      expect(at(next, 8, slot)).toEqual(SMALL);
      for (let number = 10; number <= 31; number++) expect(at(next, number, slot)).toEqual(LITRE);
    }
    expect(next.totalPrice).toBe(order.totalPrice + 22 * 2 * 28);
    expect(next.paymentDetails!.amount).toBe(next.totalPrice);
    expect(next.orderItems[0]).toMatchObject({ quantityKey: "1 litre", quantity: "1 litre", price: 58, basePrice: 55 });
    expect(next.quantity).toBe("1 litre");
    expect(next).not.toHaveProperty("eveningQuantityKey");
    expect(next.scheduleVersion).toBe(1);
    expect(summary).toMatchObject({ removed: [], added: [], deliveriesBefore: 62, deliveriesAfter: 62, totalAfter: next.totalPrice });
    expect(summary.quantities).toEqual([
      { slot: "morning", before: "500 ml", after: "1 litre", priceBefore: 30, priceAfter: 58, deliveries: 22 },
      { slot: "evening", before: "500 ml", after: "1 litre", priceBefore: 30, priceAfter: 58, deliveries: 22 },
    ]);
  });

  it("only the evening, only the morning, both different, and back to one size (Q2, Q3)", () => {
    const evening = plan(build(), { quantities: { evening: "1 litre" } }).order;
    expect([at(evening, 12, "morning"), at(evening, 12, "evening")]).toEqual([SMALL, LITRE]);
    expect(evening).toMatchObject({ quantity: "500 ml", eveningQuantityKey: "1 litre" });

    // The evening had no own size: it is written down, so that it does not follow the morning.
    const morning = plan(build(), { quantities: { morning: "1 litre" } }).order;
    expect([at(morning, 12, "morning"), at(morning, 12, "evening")]).toEqual([LITRE, SMALL]);
    expect(morning).toMatchObject({ quantity: "1 litre", eveningQuantityKey: "500 ml" });

    const swapped = plan(morning, { quantities: { morning: "500 ml", evening: "1 litre" } }).order;
    expect([at(swapped, 12, "morning"), at(swapped, 12, "evening")]).toEqual([SMALL, LITRE]);

    const same = plan(swapped, { quantities: { evening: "500 ml" } }).order;
    expect(at(same, 12, "evening")).toEqual(SMALL);
    expect(same).not.toHaveProperty("eveningQuantityKey");
    expect(same.totalPrice).toBe(build().totalPrice);
  });

  it("a subscription for one time only does not get an evening size", () => {
    const morning = plan(build({ slots: ["morning"] }), { quantities: { morning: "1 litre" } }).order;
    expect(at(morning, 12, "morning")).toEqual(LITRE);
    expect(morning).not.toHaveProperty("eveningQuantityKey");

    const evening = plan(build({ slots: ["evening"] }), { quantities: { evening: "1 litre" } }).order;
    expect(at(evening, 12, "evening")).toEqual(LITRE);
    expect(evening).toMatchObject({ quantity: "1 litre", orderItems: [{ quantityKey: "1 litre", price: 58 }] });
    expect(evening).not.toHaveProperty("eveningQuantityKey");
  });

  it("skipped, moved and extra deliveries stay; a restored one has the new size (Q4, Q5)", () => {
    let order = plan(build(), { frequency: "alternate" }).order; // 10, 12, 14 ...
    order = day(order, { type: "skip", date: date(12), slots: ["morning"] });
    order = day(order, { type: "move", fromDate: date(14), toDate: date(15), slots: ["morning"] });
    order = day(order, { type: "add", date: date(17), slots: ["morning"] });
    const datesBefore = Object.keys(order.deliveryDates!).sort();
    const next = plan(order, { quantities: { morning: "1 litre" } }).order;
    expect(Object.keys(next.deliveryDates!).sort()).toEqual(datesBefore);
    expect(next.schedule).toEqual(order.schedule);
    expect(next.deliveryStatus![date(12)].morning).toMatchObject({ status: "skipped", quantity: 1000 });
    expect(next.deliveryStatus![date(14)].morning).toMatchObject({ status: "skipped", movedTo: date(15) });
    expect(at(next, 15, "morning")).toEqual(LITRE);
    expect(next.deliveryStatus![date(15)].morning).toMatchObject({ movedFrom: date(14) });
    expect(at(next, 17, "morning")).toEqual(LITRE);
    expect(at(next, 15, "evening")).toBeUndefined();

    const restored = day(next, { type: "restore", date: date(12), slots: ["morning"] });
    expect(at(restored, 12, "morning")).toEqual(LITRE);
    expect(restored.totalPrice).toBe(next.totalPrice + 58);
  });

  it("a delivery added later has the new size; a single changed day gets it too (Q6, Q7)", () => {
    const order = plan(build(), { frequency: "alternate" }).order;
    order.deliveryDates![date(12)].evening = 1000;
    Object.assign(order.deliveryStatus![date(12)].evening!, {
      quantity: 1000, quantityKey: "1 litre", unitPrice: 58, quantityChange: { from: 500, to: 1000 },
    });
    const { order: next, summary } = plan(withTotal(order), { quantities: { evening: "500 ml" } });
    // The planned size was 500 ml already: only the changed day differs.
    expect(at(next, 12, "evening")).toEqual(SMALL);
    expect(next.deliveryStatus![date(12)].evening).not.toHaveProperty("quantityChange");
    expect(summary.quantities).toEqual([{ slot: "evening", before: "500 ml / 1 litre", after: "500 ml", priceAfter: 30, deliveries: 11 }]);

    const litre = plan(order, { quantities: { evening: "1 litre" } }).order;
    const added = day(litre, { type: "add", date: date(13), slots: ["morning", "evening"] });
    expect([at(added, 13, "morning"), at(added, 13, "evening")]).toEqual([SMALL, LITRE]);
  });

  it("from today: what is closed stays (Q8); nothing left is refused; the same size is no change (Q16)", () => {
    const today = plan(build(), { fromDate: date(9), quantities: { morning: "1 litre", evening: "1 litre" } }).order;
    expect([at(today, 9, "morning"), at(today, 9, "evening")]).toEqual([SMALL, LITRE]);

    const late = new Date("2026-12-31T10:00:00Z"); // 15:30 IST on the last day
    expect(codeOf(() => applyPlanChange(build(), {
      type: "plan", fromDate: date(31), quantities: { evening: "1 litre" },
    }, late))).toBe("NOTHING_TO_CHANGE");
    expect(plan(build(), { quantities: { morning: "500 ml", evening: "500 ml" } }).changed).toBe(false);
    // A time of day the plan does not have.
    expect(codeOf(() => plan(build({ slots: ["morning"] }), { quantities: { evening: "1 litre" } }))).toBe("INVALID_SCHEDULE");
  });

  it("an old order without saved sizes and prices: the past does not change (Q9)", () => {
    const order = build();
    delete order.pricingSnapshot!.basePrices;
    delete order.pricingSnapshot!.quantityPrices["500 ml"];
    for (const slots of Object.values(order.deliveryStatus!)) {
      for (const status of Object.values(slots)) { delete status!.quantityKey; delete status!.unitPrice; }
    }
    const before = calculateDeliveredMetrics(order, order.deliveryStatus!);
    const { order: next } = plan(order, { quantities: { morning: "1 litre", evening: "1 litre" } });
    expect(calculateDeliveredMetrics(next, next.deliveryStatus!)).toEqual(before);
    expect(at(next, 8, "morning")).toEqual(SMALL);
    expect(next.totalPrice).toBe(order.totalPrice + 22 * 2 * 28);
    // The old size keeps its price for a later change back.
    expect(plan(next, { quantities: { morning: "500 ml", evening: "500 ml" } }).order.totalPrice).toBe(order.totalPrice);
  });

  it("every day was changed one by one before: the plan follows, the total stays", () => {
    const order = build();
    for (let number = 10; number <= 31; number++) {
      order.deliveryDates![date(number)].evening = 1000;
      Object.assign(order.deliveryStatus![date(number)].evening!, { quantity: 1000, quantityKey: "1 litre", unitPrice: 58 });
    }
    const { order: next, summary, changed } = plan(withTotal(order), { quantities: { evening: "1 litre" } });
    expect(changed).toBe(true);
    expect(next.eveningQuantityKey).toBe("1 litre");
    expect(summary.totalAfter).toBe(summary.totalBefore);
    expect(summary.quantities).toEqual([{ slot: "evening", before: "500 ml", after: "1 litre", priceAfter: 58, deliveries: 22 }]);
  });

  it("Evening to Both: a new morning size, the evening keeps its own", () => {
    const { order } = plan(build({ slots: ["evening"] }), { routineType: "both", quantities: { morning: "1 litre" } });
    expect([at(order, 12, "morning"), at(order, 12, "evening")]).toEqual([LITRE, SMALL]);
    expect(order).toMatchObject({ quantity: "1 litre", eveningQuantityKey: "500 ml" });
  });

  it("all mornings left are skipped: still possible, and the morning is named (review 1 and 3)", () => {
    let order = build();
    for (let number = 10; number <= 31; number++) order = day(order, { type: "skip", date: date(number), slots: ["morning"] });
    const both = plan(order, { quantities: { morning: "1 litre", evening: "1 litre" } });
    expect(both.summary.quantities).toEqual([
      { slot: "morning", before: "500 ml", after: "1 litre", priceAfter: 58, deliveries: 0 },
      { slot: "evening", before: "500 ml", after: "1 litre", priceBefore: 30, priceAfter: 58, deliveries: 22 },
    ]);
    const { order: next, summary } = plan(order, { quantities: { morning: "1 litre" } });
    expect(summary.totalAfter).toBe(summary.totalBefore);
    expect(at(day(next, { type: "restore", date: date(12), slots: ["morning"] }), 12, "morning")).toEqual(LITRE);
  });

  it("an old delivery of another quantity without a size is not given the planned one (review 4)", () => {
    const order = build();
    order.deliveryDates![date(9)].evening = 1000;
    delete order.deliveryStatus![date(9)].evening!.quantityKey;
    const next = plan(order, { quantities: { evening: "1 litre" } }).order;
    expect(next.deliveryStatus![date(9)].evening).not.toHaveProperty("quantityKey");
    expect(next.deliveryStatus![date(9)].evening!.unitPrice).toBe(30);
  });

  it("does not change its input", () => {
    const order = build();
    const copy = structuredClone(order);
    plan(order, { quantities: { morning: "1 litre" }, frequency: "alternate" });
    expect(order).toEqual(copy);
  });
});

describe("quantity together with time or frequency", () => {
  it("Morning to Both: the new evenings have the chosen size (Q10)", () => {
    const { order, summary } = plan(build({ slots: ["morning"] }), { routineType: "both", quantities: { evening: "1 litre" } });
    expect([at(order, 12, "morning"), at(order, 12, "evening")]).toEqual([SMALL, LITRE]);
    expect(order).toMatchObject({ routineType: "both", eveningQuantityKey: "1 litre" });
    expect(summary.quantities).toEqual([{ slot: "evening", after: "1 litre", priceAfter: 58, deliveries: 22 }]);
  });

  it("a new time with the order's own quantity is named; order and bill as without naming it (plan v2)", () => {
    const start = build({ slots: ["morning"] });
    const named = plan(start, { routineType: "both", quantities: { evening: "500 ml" } });
    const { quantities, ...summary } = named.summary;
    expect(quantities).toEqual([{ slot: "evening", after: "500 ml", priceAfter: 30, deliveries: 22 }]);
    expect(named.order).not.toHaveProperty("eveningQuantityKey");
    const plain = plan(start, { routineType: "both" });
    expect(summary).toEqual(plain.summary);
    expect(at(named.order, 12, "evening")).toEqual(at(plain.order, 12, "evening"));
    expect(named.order.totalPrice).toBe(plain.order.totalPrice);
  });

  it("a new frequency replaces the skipped days and uses the new sizes (Q11)", () => {
    const skipped = day(build(), { type: "skip", date: date(12), slots: ["morning"] });
    const { order, planBefore, planAfter } = plan(skipped, { frequency: "alternate", quantities: { morning: "1 litre" } });
    expect([at(order, 12, "morning"), at(order, 12, "evening")]).toEqual([LITRE, SMALL]);
    expect(at(order, 11, "morning")).toBeUndefined();
    expect([planBefore, planAfter]).toEqual(["daily, both, morning 500 ml", "alternate, both, morning 1 litre"]);
  });

  it("custom dates, new time and size: a skipped day stays skipped and has the new size", () => {
    const custom = plan(build(), { frequency: "custom", dates: [date(12), date(15)] }).order;
    const skipped = day(custom, { type: "skip", date: date(12), slots: ["evening"] });
    const { order } = plan(skipped, { routineType: "evening", quantities: { evening: "1 litre" } });
    expect(order.deliveryStatus![date(12)].evening).toMatchObject({ status: "skipped", quantity: 1000, quantityKey: "1 litre" });
    expect(at(order, 15, "evening")).toEqual(LITRE);
  });

  it("without a quantity nothing is different from before", () => {
    const { order, summary, planAfter } = plan(build(), { frequency: "alternate" });
    expect(summary).not.toHaveProperty("quantities");
    expect(planAfter).toBe("alternate, both");
    expect(order.orderItems[0]).toEqual({ ...build().orderItems[0], totalPrice: order.totalPrice });
    expect(at(order, 12, "evening")).toEqual(SMALL);
  });
});

describe("a separate evening address and a waiting address request", () => {
  it("the evening uses the prices of the evening address", () => {
    const order = build({ extra: {
      eveningAddress: { id: "work", isApproved: "approved" } as Address,
      eveningPricingSnapshot: { distanceKm: 9, quantityPrices: { "500 ml": 35, "1 litre": 65 } },
    } });
    const next = plan(order, { quantities: { evening: "1 litre" } }).order;
    expect(at(next, 12, "evening")).toEqual(["1 litre", 1000, 65]);
    expect(next.orderItems[0].price).toBe(30);
  });

  const waiting = () => build({ extra: { pendingAddressChange: {
    address: { id: "new", isApproved: "pending", latitude: "13.18", longitude: "80.27" } as Address,
    price: 33, basePrice: 28, requestedAt: "", requestedBy: UID, requestedByRole: "customer",
    pricingSnapshot: { distanceKm: 11, quantityPrices: { "500 ml": 33, "1 litre": 63 }, basePrices: { "500 ml": 28, "1 litre": 55 } },
  } as never } });
  const settle = (order: Order, isApproved: "approved" | "declined", overrides?: object[]) =>
    settleAddressRequest(order, { ...order.pendingAddressChange!.address, isApproved,
      ...(overrides ? { deliveryPricing: { distanceKm: 11, center: { latitude: 13.08, longitude: 80.27 }, overrides } } : {}),
    } as Address, isApproved, NOW)!.order;

  it("approved, declined and with a typed price: the order's price is that of the new size (Q15)", () => {
    const changed = plan(waiting(), { quantities: { morning: "1 litre", evening: "1 litre" } }).order;
    expect(changed.pendingAddressChange).toMatchObject({ price: 63, basePrice: 55 });
    const approved = settle(changed, "approved");
    expect(at(approved, 12, "morning")).toEqual(["1 litre", 1000, 63]);
    expect(approved.orderItems[0]).toMatchObject({ quantityKey: "1 litre", price: 63 });
    expect(settle(changed, "declined").orderItems[0].price).toBe(58);
    const typed = settle(changed, "approved", [{ productId: "milk", quantityKey: "1 litre", price: 61 }]);
    expect(typed.orderItems[0].price).toBe(61);
    expect(at(typed, 12, "evening")).toEqual(["1 litre", 1000, 61]);
  });
});

describe("through the service", () => {
  let table: MemoryTable;
  let notifyUser: any;
  let getProduct: any;
  const size = (basePrice: number, highestPrice: number) => ({ basePrice, highestPrice, distancePricing: [] });
  let seq = 0;
  const run = (change: object, extra: object = {}) => subscriptionChangeService.change({
    orderId: "order-1", requesterUid: UID, requesterRole: "user", requestId: `req-size-${++seq}-0000`,
    change: { type: "plan", fromDate: date(10), ...change }, ...extra,
  } as any);
  const seed = (order: Order) => {
    table.put({ ...order, PK: "ORDER#order-1", SK: "METADATA" });
    table.put({ ...order.paymentDetails, PK: "PAYMENT#pay-1", SK: "METADATA" });
    for (const op of deliveryRepository.buildScheduleRowWrites(undefined, order)) {
      const entry = (op as any).replaceOne.replacement;
      table.put({ ...entry, ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus) });
    }
  };
  const stored = () => table.get("ORDER#order-1") as Order & Item;
  const records = () => table.where("ORDER#order-1").filter((item) => String(item.SK).startsWith("CHANGE#"));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    table = installMemoryTable();
    table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user" });
    vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
    notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
    getProduct = vi.spyOn(productRepository, "getById").mockResolvedValue({
      id: "milk", name: "Milk", quantities: { "500 ml": size(28, 33), "1 litre": size(55, 65), "2 litre": size(110, 120) },
    } as never);
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 13.08, longitude: 80.27, highestPriceKm: 10 } as never);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("saves order, bill, agent rows and history together, and names the quantity (Q14)", async () => {
    seed(build());
    const preview = await subscriptionChangeService.preview({
      orderId: "order-1", requesterUid: UID, requesterRole: "user",
      change: { type: "plan", fromDate: date(10), quantities: { evening: "1 litre" } },
    });
    expect(table.transactCount()).toBe(0);
    const result = await run({ quantities: { evening: "1 litre" } }, { scheduleVersion: 0, totalPrice: preview.summary.totalAfter });
    expect(result).toMatchObject({ changed: true, summary: preview.summary });
    expect(table.transactCount()).toBe(1);
    expect((table.get("PAYMENT#pay-1") as Item).amount).toBe(stored().totalPrice);
    expect(table.get(`SCHEDULE#${date(12)}#evening`, "ORDER#order-1")).toMatchObject({ slotStatus: "pending" });
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({ type: "plan", fromDate: date(10), planBefore: "evening 500 ml", planAfter: "evening 1 litre" });
    expect(notifyUser.mock.calls[0][0]).toMatchObject({
      title: "Delivery plan updated",
      body: expect.stringMatching(/^Quantity changed: evening 500 ml to 1 litre, from .+\. New total /),
    });
    expect(getProduct).not.toHaveBeenCalled(); // the agreed price
  });

  it("a size without an agreed price is priced from the product; an unknown one is refused", async () => {
    seed(build());
    await run({ quantities: { morning: "2 litre" } });
    // 3 of 10 km between 110 and 120.
    expect(at(stored(), 12, "morning")).toEqual(["2 litre", 2000, 113]);
    expect(stored().pricingSnapshot!.quantityPrices).toMatchObject({ "500 ml": 30, "1 litre": 58, "2 litre": 113 });
    const saved = structuredClone(stored());
    await expect(run({ quantities: { morning: "9 litre" } })).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
    expect(stored()).toEqual(saved);
  });

  it("the same request twice, an outdated order, a paid and a cancelled one", async () => {
    seed(build());
    const change = { quantities: { morning: "1 litre" } };
    await expect(run(change, { scheduleVersion: 4 })).rejects.toMatchObject({ code: "ORDER_CHANGED" });
    await run(change, { requestId: "req-size-same" });
    expect(await run(change, { requestId: "req-size-same" })).toMatchObject({ changed: false, replayed: true });
    expect(records()).toHaveLength(1);
    const paid = build();
    paid.paymentDetails!.success = true;
    seed(paid);
    await expect(run(change)).rejects.toMatchObject({ code: "ORDER_PAID" });
    seed(build({ extra: { status: "cancelled" } }));
    await expect(run(change)).rejects.toMatchObject({ code: "ORDER_CLOSED" });
  });

  it("the route accepts a quantity alone and refuses an empty or unknown one", async () => {
    const layer = (orderRoutes as any).stack.find((entry: any) => entry.route?.path === "/:orderId/changes/preview");
    const check = (quantities: unknown) => new Promise((resolve) => {
      const handlers = layer.route.stack.map((entry: any) => entry.handle);
      const validator = handlers[handlers.length - 2];
      const req = { body: { change: { type: "plan", fromDate: date(10), quantities } }, query: {}, params: {} };
      validator(req, {}, (error?: unknown) => resolve(error ? "refused" : (req.body.change as any).quantities));
    });
    expect(await check({ evening: "1 litre" })).toEqual({ evening: "1 litre" });
    expect(await check({})).toBe("refused");
    expect(await check({ evening: "" })).toBe("refused");
    expect(await check(undefined)).toBe("refused");
  });
});
