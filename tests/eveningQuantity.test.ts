import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, DeliverySlot, Order, Product } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { buildScheduleEntriesForOrder } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import orderRoutes from "../src/routes/orderRoutes";
import { orderController } from "../src/controllers/orderController";
import { addressService } from "../src/services/addressService";
import { configService } from "../src/services/configService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { applyDayChange, applyPlanChange, settleAddressRequest } from "../src/utils/subscriptionChange";

// A subscription for both times of day with its own evening size. Made-up data.
// Placed on 17 Dec 2026, 10:00 IST: 14 days, 18 to 31 December.
// 500 ml: 30 up to 5 km, 35 beyond. 1 litre: 60 up to 5 km, 65 beyond.
const UID = "user-1";
const HUB = { latitude: 13.08, longitude: 80.27 };
const FAR = "13.18"; // about 11 km from the centre
const home = {
  id: "addr-1", customName: "Home", contactName: "Test", phoneNumber: "9000000000",
  houseNumber: "12", locality: "Test street", city: "Chennai", country: "India", state: "TN",
  postalCode: "600001", addressType: "Home", isDefault: true, isApproved: "approved",
  latitude: "13.08", longitude: "80.27", updatedAt: "2026-12-01T00:00:00.000Z",
} as Address;
const work = { ...home, id: "addr-2", customName: "Work", houseNumber: "50", latitude: FAR } as Address;
const size = (near: number, far: number) => ({ maxDistanceKm: 20, distancePricing: [
  { minKm: 0, maxKm: 5, price: near }, { minKm: 5, maxKm: 20, price: far },
] });
const milk = {
  id: "milk", name: "Milk", quantities: { "500 ml": size(30, 35), "1 litre": size(60, 65), "Pack": size(10, 10) },
} as unknown as Product;

const DAYS = 14;
const payload = (extra: Record<string, unknown> = {}) => ({
  orderItems: [{ productId: "milk", quantityKey: "1 litre", quantity: "1 litre", price: 60, totalPrice: 1260 }],
  totalPrice: 1260, recurrenceType: "14days", quantity: "1 litre", routineType: "both",
  eveningQuantityKey: "500 ml", eveningUnitPrice: 30,
  schedule: { startDate: "2026-12-18", frequency: "daily" }, activationDate: null, durationDays: DAYS,
  address: { ...home }, paymentDetails: { userId: UID, amount: 1260, method: "cod", success: false },
  ...extra,
}) as never;

let current: Order;
let book: Record<string, Address>;
let saveSubscription: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  book = { "addr-1": { ...home }, "addr-2": { ...work } };
  vi.spyOn(productRepository, "getByIds").mockResolvedValue([milk] as never);
  vi.spyOn(userRepository, "getAddressById").mockImplementation(async (_uid, id) => book[id] ?? null);
  vi.spyOn(userRepository, "getAddresses").mockImplementation(async () => Object.values(book));
  vi.spyOn(userRepository, "getUserWithAddresses").mockResolvedValue({} as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(HUB as never);
  vi.spyOn(configService, "matchCoverageArea").mockResolvedValue(null as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as never);
  saveSubscription = vi.spyOn(orderRepository, "saveSubscription").mockResolvedValue(undefined);
  vi.spyOn(orderRepository, "getById").mockImplementation(async () => current);
  vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async () => [current]);
  vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => (current = order));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const place = async (extra: Record<string, unknown> = {}) =>
  (current = await orderService.placeRecurringOrder(UID, payload(extra)));
const at = (order: Order, date: string, slot: DeliverySlot) => {
  const status = order.deliveryStatus?.[date]?.[slot];
  return status && [status.quantityKey, order.deliveryDates?.[date]?.[slot], status.unitPrice];
};
const MORNING = ["1 litre", 1000, 60];
const EVENING = ["500 ml", 500, 30];
const LATER = new Date("2026-12-20T06:00:00Z"); // 20 Dec 11:30 IST: the evening is still open

describe("creating a subscription", () => {
  it("gives every morning and evening delivery its own size and price", async () => {
    const order = await place();
    expect(order).toMatchObject({
      status: "in-progress", quantity: "1 litre", eveningQuantityKey: "500 ml", totalPrice: (60 + 30) * DAYS,
    });
    expect(order.orderItems[0]).toMatchObject({ quantityKey: "1 litre", quantity: "1 litre", price: 60 });
    expect(Object.keys(order.deliveryDates!)).toHaveLength(DAYS);
    for (const date of Object.keys(order.deliveryDates!)) {
      expect(at(order, date, "morning")).toEqual(MORNING);
      expect(at(order, date, "evening")).toEqual(EVENING);
    }
    expect(saveSubscription).toHaveBeenCalledTimes(1);
  });

  it("works the other way round: small in the morning, large in the evening", async () => {
    const order = await place({
      orderItems: [{ productId: "milk", quantityKey: "500 ml", quantity: "500 ml", price: 30, totalPrice: 1260 }],
      eveningQuantityKey: "1 litre", eveningUnitPrice: 60,
    });
    expect(at(order, "2026-12-18", "morning")).toEqual(EVENING);
    expect(at(order, "2026-12-18", "evening")).toEqual(MORNING);
    expect(order.totalPrice).toBe(1260);
  });

  it.each([
    ["not sent", undefined], ["the same as in the morning", "1 litre"],
  ])("evening size %s: one size for the whole day and no new field", async (_name, eveningQuantityKey) => {
    const order = await place({ eveningQuantityKey, eveningUnitPrice: undefined, totalPrice: 1680 });
    expect(order).not.toHaveProperty("eveningQuantityKey");
    expect(at(order, "2026-12-18", "evening")).toEqual(MORNING);
    expect(order.totalPrice).toBe(1680);
  });

  it("ignores an evening size when only one time of day is chosen", async () => {
    const order = await place({ routineType: "morning", totalPrice: 840 });
    expect(order).not.toHaveProperty("eveningQuantityKey");
    expect(order.totalPrice).toBe(840);
  });

  it.each([
    ["a size that does not exist", { eveningQuantityKey: "2 litre" }, "QUANTITY_UNAVAILABLE"],
    ["a size without an amount, which would be free", { eveningQuantityKey: "Pack", eveningUnitPrice: 10, totalPrice: 980 }, "INVALID_QUANTITY"],
    ["a wrong evening price", { eveningUnitPrice: 25, totalPrice: 1190 }, "PRICE_CHANGED"],
    ["no evening price", { eveningUnitPrice: undefined }, "PRICE_CHANGED"],
    ["a wrong total", { totalPrice: 1680 }, "SCHEDULE_CHANGED"],
  ])("refuses %s and saves nothing", async (_name, extra, code) => {
    await expect(place(extra)).rejects.toMatchObject({ code });
    expect(saveSubscription).not.toHaveBeenCalled();
  });

  it("a separate evening address: the evening size at the price of that address", async () => {
    const order = await place({ eveningAddressId: work.id, eveningUnitPrice: 35, totalPrice: 1330 });
    expect(at(order, "2026-12-18", "morning")).toEqual(MORNING);
    expect(at(order, "2026-12-18", "evening")).toEqual(["500 ml", 500, 35]);
  });

  it("the routes let the evening size through, and the price request answers with its price", async () => {
    const body = async (path: string, value: unknown) => {
      const layer = (orderRoutes as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post);
      const req = { body: structuredClone(value), params: {}, query: {} };
      const next = vi.fn();
      await layer.route.stack.at(-2).handle(req, {}, next);
      expect(next).toHaveBeenCalledWith();
      return req.body as any;
    };
    expect(await body("/recurring", payload())).toMatchObject({ eveningQuantityKey: "500 ml" });
    const quote = await body("/recurring/quote", {
      addressId: home.id, eveningQuantityKey: "500 ml",
      item: { productId: "milk", quantityKey: "1 litre", quantity: "1 litre", price: 0, totalPrice: 0 },
    });
    const json = vi.fn();
    await orderController.quoteSubscriptionPrices({ auth: { uid: UID }, body: quote } as never, { json } as never, vi.fn());
    expect(json).toHaveBeenCalledWith({ data: { approved: true, unitPrice: 60, eveningUnitPrice: 30 } });
  });
});

describe("on hold until the address is approved", () => {
  it("the price to accept lists each size with its own price, and accepting uses them", async () => {
    book["addr-1"].isApproved = "pending";
    const held = await place({ approvedPricingAccepted: false });
    expect(held).toMatchObject({ status: "pending", eveningQuantityKey: "500 ml" });
    book["addr-1"] = { ...home, deliveryPricing: { distanceKm: 0, center: HUB, overrides: [
      { productId: "milk", quantityKey: "1 litre", price: 58 }, { productId: "milk", quantityKey: "500 ml", price: 29 },
    ] } } as Address;
    const quote = await orderService.quoteHeldSubscription(UID, held.id);
    expect(quote.breakdown).toEqual({
      morning: { "1 litre": { unitPrice: 58, deliveries: DAYS } },
      evening: { "500 ml": { unitPrice: 29, deliveries: DAYS } },
    });
    const active = await orderService.acceptSubscriptionPricing(UID, held.id, orderService.subscriptionQuoteVersion(quote));
    expect(active).toMatchObject({ status: "in-progress", eveningQuantityKey: "500 ml", totalPrice: 87 * DAYS });
    expect(at(active, "2026-12-18", "evening")).toEqual(["500 ml", 500, 29]);
  });
});

describe("changing the subscription later", () => {
  const plan = (order: Order, change: object, now = LATER) =>
    applyPlanChange(order, { type: "plan", fromDate: "2026-12-22", ...change } as never, now).order;

  it("a new frequency keeps the evening size", async () => {
    const next = plan(await place(), { frequency: "alternate" });
    expect(at(next, "2026-12-22", "morning")).toEqual(MORNING);
    expect(at(next, "2026-12-22", "evening")).toEqual(EVENING);
    expect(at(next, "2026-12-23", "evening")).toBeUndefined();
  });

  it("Both, then Morning, then Both again: the evening size comes back", async () => {
    const morningOnly = plan(await place(), { routineType: "morning" });
    expect(at(morningOnly, "2026-12-22", "evening")).toBeUndefined();
    const both = plan(morningOnly, { routineType: "both" });
    expect(at(both, "2026-12-22", "evening")).toEqual(EVENING);
    expect(both.totalPrice).toBe(1260);
  });

  it("Both, then only Evening: the evening size stays", async () => {
    const next = plan(await place(), { routineType: "evening" });
    expect(at(next, "2026-12-22", "evening")).toEqual(EVENING);
    expect(at(next, "2026-12-22", "morning")).toBeUndefined();
  });

  it("an added evening delivery has the evening size; skip, restore and move keep the size", async () => {
    const day = (order: Order, change: object) => applyDayChange(order, change as never, LATER).order;
    const sparse = plan(await place(), { frequency: "alternate" });
    const added = day(sparse, { type: "add", date: "2026-12-23", slots: ["morning", "evening"] });
    expect(at(added, "2026-12-23", "morning")).toEqual(MORNING);
    expect(at(added, "2026-12-23", "evening")).toEqual(EVENING);
    expect(added.totalPrice).toBe(sparse.totalPrice + 90);

    const skipped = day(sparse, { type: "skip", date: "2026-12-24", slots: ["evening"] });
    expect(skipped.totalPrice).toBe(sparse.totalPrice - 30);
    const restored = day(skipped, { type: "restore", date: "2026-12-24", slots: ["evening"] });
    expect(at(restored, "2026-12-24", "evening")).toEqual(EVENING);

    const moved = day(sparse, { type: "move", fromDate: "2026-12-24", toDate: "2026-12-25", slots: ["evening"] });
    expect(at(moved, "2026-12-25", "evening")).toEqual(EVENING);
    expect(moved.totalPrice).toBe(sparse.totalPrice);
  });

  it("an older order without the field still uses its one size", async () => {
    const order = await place({ eveningQuantityKey: undefined, eveningUnitPrice: undefined, totalPrice: 1680 });
    const next = plan(order, { frequency: "alternate" });
    expect(at(next, "2026-12-22", "evening")).toEqual(MORNING);
    const added = applyDayChange(next, { type: "add", date: "2026-12-23", slots: ["evening"] }, LATER).order;
    expect(at(added, "2026-12-23", "evening")).toEqual(MORNING);
  });
});

describe("changing the address", () => {
  /** The customer moves the pin of a saved address; the running order gets a waiting request. */
  const editAddress = async (id: string, updates: Partial<Address>) => {
    vi.setSystemTime(LATER);
    vi.spyOn(userRepository, "saveAddress").mockImplementation(async (_uid, next, _others, edit) => {
      const after = edit?.orders?.[0]?.after;
      if (after) current = after;
      return next;
    });
    await addressService.editAddress(UID, id, updates);
  };
  const approve = (pricing?: object) => settleAddressRequest(current, {
    ...current.pendingAddressChange!.address, isApproved: "approved",
    ...(pricing ? { deliveryPricing: { distanceKm: 11.1, center: HUB, ...pricing } } : {}),
  } as Address, "approved", LATER)!.order;
  const waiting = async () => {
    vi.spyOn(orderRepository, "listByStatus").mockImplementation(async (status) => (status === current.status ? [current] : []));
    return orderService.listPendingApprovals() as Promise<any[]>;
  };

  it("one address for both times: every size gets its own new price", async () => {
    await place();
    await editAddress(home.id, { latitude: FAR });
    expect(current.pendingAddressChange).toMatchObject({ price: 65 });
    const [listed] = await waiting();
    // The 18th to 20th are over, only the evening of the 20th is still open.
    expect(listed.adminPricingSuggestion).toEqual({ unitPrice: 65, deliveries: 23, sizes: [
      { quantityKey: "1 litre", unitPrice: 65, deliveries: 11 }, { quantityKey: "500 ml", unitPrice: 35, deliveries: 12 },
    ] });
    const order = approve();
    expect(at(order, "2026-12-25", "morning")).toEqual(["1 litre", 1000, 65]);
    expect(at(order, "2026-12-25", "evening")).toEqual(["500 ml", 500, 35]);
    expect(at(order, "2026-12-18", "evening")).toEqual(EVENING);
  });

  it("a separate evening address: the price before and after is that of the evening size", async () => {
    book[work.id] = { ...work, latitude: home.latitude };
    await place({ eveningAddressId: work.id });
    await editAddress(work.id, { latitude: FAR });
    expect(current.pendingAddressChange).toMatchObject({ slot: "evening", price: 35 });
    const [listed] = await waiting();
    expect(listed.adminPricingSuggestion).toEqual({ unitPrice: 35, deliveries: 12, sizes: [
      { quantityKey: "500 ml", unitPrice: 35, deliveries: 12 },
    ] });
    const typed = approve({ overrides: [{ productId: "milk", quantityKey: "500 ml", price: 33 }] });
    expect(typed.previousAddresses![0]).toMatchObject({ slot: "evening", price: 30 });
    expect(at(typed, "2026-12-25", "evening")).toEqual(["500 ml", 500, 33]);
    expect(at(typed, "2026-12-25", "morning")).toEqual(MORNING);
    expect(typed.orderItems[0].price).toBe(60);
  });

  it("only evenings are left: the price before and after is that of the evening size", async () => {
    await place();
    current = applyPlanChange(current, { fromDate: "2026-12-22", frequency: "daily", routineType: "evening" } as never, LATER).order;
    vi.setSystemTime(LATER);
    const { summary } = await subscriptionChangeService.preview({
      orderId: "order", requesterUid: UID, requesterRole: "user", change: { type: "address", addressId: work.id } as never,
    });
    expect(summary).toMatchObject({ priceBefore: 30, priceAfter: 35 });

    await editAddress(home.id, { latitude: FAR });
    const order = approve();
    expect(at(order, "2026-12-25", "evening")).toEqual(["500 ml", 500, 35]);
    // The item keeps the price of its own size, for mornings that are added later.
    expect(order.orderItems[0]).toMatchObject({ quantityKey: "1 litre", price: 65 });
  });

  it("an older order without the field: its one size gets the new price at both times", async () => {
    await place({ eveningQuantityKey: undefined, eveningUnitPrice: undefined, totalPrice: 1680 });
    await editAddress(home.id, { latitude: FAR });
    const [listed] = await waiting();
    expect(listed.adminPricingSuggestion).toMatchObject({ unitPrice: 65, deliveries: 23 });
    const order = approve();
    for (const slot of ["morning", "evening"] as const) expect(at(order, "2026-12-25", slot)).toEqual(["1 litre", 1000, 65]);
  });

  it("the evening size is priced even when every evening left was changed to another size", async () => {
    book[work.id] = { ...work, latitude: home.latitude };
    await place({ eveningAddressId: work.id });
    for (const [date, day] of Object.entries(current.deliveryStatus!)) {
      day.evening = { ...day.evening!, quantityKey: "1 litre", quantity: 1000, unitPrice: 60 };
      current.deliveryDates![date].evening = 1000;
    }
    await editAddress(work.id, { latitude: FAR });
    expect(current.pendingAddressChange).toMatchObject({ slot: "evening", price: 35 });
    expect(at(approve(), "2026-12-25", "evening")).toEqual(["1 litre", 1000, 65]);
  });

  it("a subscription on hold: the admin gets one line for each size, per address", async () => {
    book[home.id].isApproved = "pending";
    await place({ approvedPricingAccepted: false });
    const [one] = await waiting();
    expect(one.adminPricingSuggestion).toEqual({ unitPrice: 60, deliveries: 28, sizes: [
      { quantityKey: "1 litre", unitPrice: 60, deliveries: DAYS }, { quantityKey: "500 ml", unitPrice: 30, deliveries: DAYS },
    ] });

    book[work.id].isApproved = "pending";
    await place({ approvedPricingAccepted: false, eveningAddressId: work.id });
    const both = await waiting();
    expect(both.map((order) => [order.address.id, order.adminPricingSuggestion.sizes])).toEqual([
      [home.id, [{ quantityKey: "1 litre", unitPrice: 60, deliveries: DAYS }]],
      [work.id, [{ quantityKey: "500 ml", unitPrice: 35, deliveries: DAYS }]],
    ]);
  });
});

describe("delivery and bill", () => {
  it("the agent sees the evening quantity and a delivered evening is billed at its own price", async () => {
    await place();
    expect(buildScheduleEntriesForOrder(current).filter((entry) => entry.date === "2026-12-18")
      .map(({ slot, quantity }) => [slot, quantity])).toEqual([["morning", 1000], ["evening", 500]]);
    current.deliveryStatus!["2026-12-18"].morning!.status = "delivered";
    current.deliveryStatus!["2026-12-18"].evening!.status = "delivered";
    current.deliveryStatus!["2026-12-19"].evening!.status = "delivered";
    vi.spyOn(orderRepository, "listSubscriptionsDueForBilling").mockResolvedValue({ items: [current], hasMore: false, nextCursor: null });
    await paymentService.finalizeMonthlySubscriptions(20, new Date("2027-01-01T01:00:00+05:30"));
    expect(current).toMatchObject({ status: "delivered", deliveredPrice: 120, deliveredQuantity: 2000 });
  });
});
