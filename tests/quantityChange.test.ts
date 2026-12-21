import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Order, OrderPricingSnapshot, Product } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";

// Size change on a subscription (updateOrderQuantity). Repositories are spied,
// so nothing touches DynamoDB. "Now" is fixed to 17 Dec 2026 10:00 IST.
// The prices 60/65, 30/33 and the 15 km limit are test data only.

const UID = "user-1";
const HUB = { latitude: 13.08, longitude: 80.27 };
const CENTER = { ...HUB, name: "Main shop", highestPriceKm: 15 };
const DAY = "2026-12-20";
const OTHER_DAY = "2026-12-21";

// 1 litre 60 to 65 and 500 ml 30 to 33, both new format. At 4.9 km: 62 and 31.
const newMilk = {
  id: "milk",
  name: "Milk",
  quantities: {
    "500 ml": { basePrice: 30, highestPrice: 33, distancePricing: [] },
    "1 litre": { basePrice: 60, highestPrice: 65, distancePricing: [] },
  },
} as unknown as Product;

// 500 ml still in km ranges: 30 up to 5 km, 35 up to 20 km.
const mixedMilk = {
  id: "milk",
  name: "Milk",
  quantities: {
    "500 ml": {
      maxDistanceKm: 20,
      distancePricing: [
        { minKm: 0, maxKm: 5, price: 30 },
        { minKm: 5, maxKm: 20, price: 35 },
      ],
    },
    "1 litre": { basePrice: 60, highestPrice: 65, distancePricing: [] },
  },
} as unknown as Product;

const slot = (quantityKey: string, unitPrice: number, status = "pending") => ({
  status,
  quantity: quantityKey === "1 litre" ? 1000 : 500,
  quantityKey,
  unitPrice,
  deliveredBy: "N/A",
  deliveredAt: null,
  note: "N/A",
});

const litreSnapshot = (): OrderPricingSnapshot => ({
  distanceKm: 4.9,
  quantityPrices: { "1 litre": 62 },
  basePrices: { "1 litre": 60 },
  highestPriceKm: 15,
  center: { latitude: HUB.latitude, longitude: HUB.longitude, name: "Main shop" },
});

function makeOrder(extra: Partial<Order> = {}): Order {
  return {
    id: "order-1",
    userId: UID,
    orderItems: [
      {
        productId: "milk",
        quantityKey: "1 litre",
        quantity: "1 litre",
        productName: "Milk",
        price: 62,
        basePrice: 60,
        totalPrice: 124,
      },
    ],
    totalPrice: 124,
    orderDate: "2026-12-17T04:30:00.000Z",
    activationDate: Date.parse("2026-12-18T00:00:00+05:30"),
    status: "in-progress",
    isRecurring: true,
    recurrenceType: "2days",
    quantity: "1 litre",
    routineType: "morning",
    assignedTo: null,
    deliveredBy: null,
    address: { id: "addr-1", latitude: "13.124", longitude: "80.27" } as never,
    paymentId: "pay-1",
    paymentDetails: { id: "pay-1", userId: UID, amount: 124, method: "cod", success: false } as never,
    deliveryDates: { [DAY]: { morning: 1000 }, [OTHER_DAY]: { morning: 1000 } },
    deliveryStatus: {
      [DAY]: { morning: slot("1 litre", 62) as never },
      [OTHER_DAY]: { morning: slot("1 litre", 62) as never },
    },
    pricingSnapshot: litreSnapshot(),
    ...extra,
  } as Order;
}

let getOrder: any;
let getProduct: any;
let getHub: any;
let saveWithAmount: any;
let saveOrder: any;

function load(order: Order, product: Product = newMilk, hub: unknown = { ...CENTER }) {
  getOrder.mockResolvedValue(order);
  getProduct.mockResolvedValue(product);
  getHub.mockResolvedValue(hub);
}

const change = (to: string, date = DAY) =>
  orderService.updateOrderQuantity({
    orderId: "order-1",
    requesterUid: UID,
    requesterRole: "user",
    selectedSlotModify: "morning",
    selectedDateModify: date,
    newQuantity: to,
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  getOrder = vi.spyOn(orderRepository, "getById");
  getProduct = vi.spyOn(productRepository, "getById");
  getHub = vi.spyOn(configRepository, "getHubLocation");
  saveWithAmount = vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockResolvedValue(undefined as never);
  saveOrder = vi.spyOn(orderRepository, "saveOrder").mockResolvedValue(undefined as never);
  vi.spyOn(deliveryRepository, "syncOrderSchedule").mockResolvedValue(undefined as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("size already in the price snapshot", () => {
  const snapshotWithBoth = (): OrderPricingSnapshot => ({
    ...litreSnapshot(),
    quantityPrices: { "1 litre": 62, "500 ml": 31 },
    basePrices: { "1 litre": 60, "500 ml": 30 },
  });

  it("uses the stored price, even after the product price, the limit and the center changed", async () => {
    const order = makeOrder({ pricingSnapshot: snapshotWithBoth() });
    const changedProduct = {
      id: "milk",
      name: "Milk",
      quantities: {
        "500 ml": { basePrice: 40, highestPrice: 50, distancePricing: [] },
        "1 litre": { basePrice: 70, highestPrice: 80, distancePricing: [] },
      },
    } as unknown as Product;
    load(order, changedProduct, { latitude: 1, longitude: 1, highestPriceKm: 1 });

    const updated = await change("500 ml");

    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ quantityKey: "500 ml", unitPrice: 31 });
    expect(updated.pricingSnapshot).toEqual(snapshotWithBoth());
    expect(getProduct).not.toHaveBeenCalled();
    expect(updated.totalPrice).toBe(93); // 31 + 62
  });

  it("a delivered slot on another date keeps its price", async () => {
    const order = makeOrder({
      pricingSnapshot: snapshotWithBoth(),
      deliveryStatus: {
        [DAY]: { morning: slot("1 litre", 62) as never },
        [OTHER_DAY]: { morning: slot("1 litre", 58, "delivered") as never },
      },
    });
    load(order);
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[OTHER_DAY]?.morning).toMatchObject({
      quantityKey: "1 litre",
      unitPrice: 58,
      status: "delivered",
    });
    expect(updated.deliveryDates?.[OTHER_DAY]).toEqual({ morning: 1000 });
  });

  it("a delivered slot cannot be changed (400 NO_EDITABLE_SLOTS)", async () => {
    const order = makeOrder({
      pricingSnapshot: snapshotWithBoth(),
      deliveryStatus: {
        [DAY]: { morning: slot("1 litre", 62, "delivered") as never },
        [OTHER_DAY]: { morning: slot("1 litre", 62) as never },
      },
    });
    load(order);
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 400, code: "NO_EDITABLE_SLOTS" });
    expect(saveWithAmount).not.toHaveBeenCalled();
  });
});

describe("size not in the price snapshot", () => {
  it("is priced from today's product at the stored distance with today's limit", async () => {
    load(makeOrder(), newMilk, { ...CENTER, highestPriceKm: 6 }); // 4.9 km of 6: 500 ml is 32, not 31
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ quantityKey: "500 ml", unitPrice: 32 });
    expect(getHub).toHaveBeenCalledTimes(1);
  });

  it("keeps every old snapshot field and adds the base price only for the size priced now", async () => {
    load(makeOrder());
    const updated = await change("500 ml");
    expect(updated.pricingSnapshot).toEqual({
      distanceKm: 4.9,
      quantityPrices: { "1 litre": 62, "500 ml": 31 },
      basePrices: { "1 litre": 60, "500 ml": 30 },
      highestPriceKm: 15,
      center: { latitude: HUB.latitude, longitude: HUB.longitude, name: "Main shop" },
    });
  });

  it("never writes a base price for a size whose price was already stored", async () => {
    // The litre was stored at 58 (old format, no base price). The product now has 60 to 65 for it.
    const order = makeOrder({
      orderItems: [
        { productId: "milk", quantityKey: "1 litre", quantity: "1 litre", price: 58, totalPrice: 116 },
      ],
      pricingSnapshot: { distanceKm: 4.9, quantityPrices: { "1 litre": 58 } },
      deliveryStatus: {
        [DAY]: { morning: slot("1 litre", 58) as never },
        [OTHER_DAY]: { morning: slot("1 litre", 58) as never },
      },
    });
    load(order);
    const updated = await change("500 ml");
    expect(updated.pricingSnapshot?.quantityPrices).toEqual({ "1 litre": 58, "500 ml": 31 });
    expect(updated.pricingSnapshot?.basePrices).toEqual({ "500 ml": 30 });
    expect(updated.pricingSnapshot?.basePrices).not.toHaveProperty("1 litre");
  });

  it("an old-format size added now gets no base price", async () => {
    load(makeOrder(), mixedMilk);
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ unitPrice: 30 }); // 4.9 km: first range
    expect(updated.pricingSnapshot?.quantityPrices).toEqual({ "1 litre": 62, "500 ml": 30 });
    expect(updated.pricingSnapshot?.basePrices).toEqual({ "1 litre": 60 });
  });

  it("stores the limit and the center just used when the snapshot had none", async () => {
    const order = makeOrder({ pricingSnapshot: { distanceKm: 4.9, quantityPrices: { "1 litre": 62 } } });
    load(order);
    const updated = await change("500 ml");
    expect(updated.pricingSnapshot).toMatchObject({
      distanceKm: 4.9,
      highestPriceKm: 15,
      center: { latitude: HUB.latitude, longitude: HUB.longitude, name: "Main shop" },
    });
  });

  it("keeps the limit and center the snapshot already had", async () => {
    load(makeOrder(), newMilk, { latitude: 1, longitude: 2, name: "New place", highestPriceKm: 6 });
    const updated = await change("500 ml");
    expect(updated.pricingSnapshot?.highestPriceKm).toBe(15);
    expect(updated.pricingSnapshot?.center).toEqual({
      latitude: HUB.latitude,
      longitude: HUB.longitude,
      name: "Main shop",
    });
  });

  it("with a stored distance and no center saved, a new-format size costs its highest price", async () => {
    load(makeOrder(), newMilk, null);
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ unitPrice: 33 });
  });

  it("with a stored distance and no center saved, an old-format size works as today", async () => {
    load(makeOrder(), mixedMilk, null);
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ unitPrice: 30 });
  });

  it("an older order without a snapshot is priced from its address", async () => {
    const order = makeOrder({ pricingSnapshot: undefined });
    load(order);
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ unitPrice: 31 });
    expect(updated.pricingSnapshot?.distanceKm).toBeGreaterThan(4.8);
    expect(updated.pricingSnapshot?.distanceKm).toBeLessThan(5);
    expect(updated.pricingSnapshot).toMatchObject({
      quantityPrices: { "1 litre": 62, "500 ml": 31 },
      basePrices: { "500 ml": 30 },
      highestPriceKm: 15,
    });
    expect(getHub).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["empty", { latitude: "", longitude: "" }],
    ["missing", { latitude: undefined, longitude: undefined }],
    ["text", { latitude: "abc", longitude: "80.27" }],
  ])("%s coordinates give 400 MISSING_LOCATION, not a distance of 0", async (_name, point) => {
    const order = makeOrder({
      pricingSnapshot: undefined,
      address: { id: "addr-1", ...point } as never,
    });
    load(order);
    await expect(change("500 ml")).rejects.toMatchObject({
      statusCode: 400,
      code: "MISSING_LOCATION",
      message:
        "This older subscription has no saved delivery distance. Update its address location before changing quantity.",
    });
    expect(saveWithAmount).not.toHaveBeenCalled();
    expect(saveOrder).not.toHaveBeenCalled();
  });

  it("an older order without a snapshot and no center saved gives 500 MISSING_HUB_LOCATION", async () => {
    load(makeOrder({ pricingSnapshot: undefined }), newMilk, null);
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 500, code: "MISSING_HUB_LOCATION" });
  });

  it("a size the product no longer has gives 400 QUANTITY_UNAVAILABLE", async () => {
    load(makeOrder());
    await expect(change("2 litre")).rejects.toMatchObject({ statusCode: 400, code: "QUANTITY_UNAVAILABLE" });
  });

  it("a size past maxDistanceKm gives 400 PRICE_NOT_CONFIGURED", async () => {
    const far = {
      id: "milk",
      name: "Milk",
      quantities: {
        "500 ml": { maxDistanceKm: 3, basePrice: 30, highestPrice: 33, distancePricing: [] },
        "1 litre": { basePrice: 60, highestPrice: 65, distancePricing: [] },
      },
    } as unknown as Product;
    load(makeOrder(), far);
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 400, code: "PRICE_NOT_CONFIGURED" });
  });
});

describe("cut-off, order state and history (plan v6, S2)", () => {
  const savedItems = () => (saveWithAmount.mock.calls[0]?.[4]?.extraItems ?? []) as any[];

  it("after the cut-off of the slot the change is refused (409 SLOT_LOCKED), nothing saved", async () => {
    load(makeOrder());
    vi.setSystemTime(new Date("2026-12-19T19:30:00Z")); // 20 Dec 01:00 IST: the morning is closed
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
    expect(saveWithAmount).not.toHaveBeenCalled();
    expect(saveOrder).not.toHaveBeenCalled();
  });

  it("one second before the cut-off it still works", async () => {
    load(makeOrder({ pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } } }));
    vi.setSystemTime(new Date("2026-12-19T19:29:59Z")); // 20 Dec 00:59:59 IST
    const updated = await change("500 ml");
    expect(updated.deliveryStatus?.[DAY]?.morning).toMatchObject({ quantityKey: "500 ml", unitPrice: 31 });
  });

  it("the cut-off is per slot: with both slots, a closed morning refuses the whole change", async () => {
    load(
      makeOrder({
        routineType: "both",
        deliveryDates: { [DAY]: { morning: 1000, evening: 1000 }, [OTHER_DAY]: { morning: 1000 } },
        deliveryStatus: {
          [DAY]: { morning: slot("1 litre", 62) as never, evening: slot("1 litre", 62) as never },
          [OTHER_DAY]: { morning: slot("1 litre", 62) as never },
        },
      }),
    );
    vi.setSystemTime(new Date("2026-12-20T04:30:00Z")); // 20 Dec 10:00 IST
    await expect(
      orderService.updateOrderQuantity({
        orderId: "order-1",
        requesterUid: UID,
        requesterRole: "user",
        selectedSlotModify: "both",
        selectedDateModify: DAY,
        newQuantity: "500 ml",
      }),
    ).rejects.toMatchObject({ code: "SLOT_LOCKED" });
    expect(saveWithAmount).not.toHaveBeenCalled();
  });

  it("a paid order is refused (409 ORDER_PAID) and a cancelled one too (409 ORDER_CLOSED)", async () => {
    load(makeOrder({ paymentDetails: { id: "pay-1", userId: UID, amount: 124, method: "cod", success: true } as never }));
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 409, code: "ORDER_PAID" });
    load(makeOrder({ status: "cancelled" }));
    await expect(change("500 ml")).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CLOSED" });
    expect(saveWithAmount).not.toHaveBeenCalled();
  });

  it("a stranger still gets 403", async () => {
    load(makeOrder());
    await expect(
      orderService.updateOrderQuantity({
        orderId: "order-1",
        requesterUid: "someone-else",
        requesterRole: "user",
        selectedSlotModify: "morning",
        selectedDateModify: DAY,
        newQuantity: "500 ml",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("raises scheduleVersion and saves a history record with the order, the payment and the rows", async () => {
    load(makeOrder({ scheduleVersion: 4, pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } } }));
    const updated = await change("500 ml");

    expect(updated.scheduleVersion).toBe(5);
    expect(saveWithAmount).toHaveBeenCalledTimes(1);
    const items = savedItems();
    expect(items).toHaveLength(1);
    expect(items[0].Put.ConditionExpression).toBe("attribute_not_exists(PK)");
    expect(items[0].Put.Item).toMatchObject({
      PK: "ORDER#order-1",
      entityType: "ORDER_CHANGE",
      orderId: "order-1",
      type: "quantity",
      byUid: UID,
      byRole: "customer",
      fromDate: DAY,
      planBefore: "1 litre",
      planAfter: "500 ml",
      totalBefore: 124,
      totalAfter: 93,
    });
    expect(items[0].Put.Item.SK).toMatch(/^CHANGE#/);
  });

  it("an admin's change is recorded as admin", async () => {
    load(makeOrder({ pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } } }));
    await orderService.updateOrderQuantity({
      orderId: "order-1",
      requesterUid: "admin-1",
      requesterRole: "admin",
      selectedSlotModify: "morning",
      selectedDateModify: DAY,
      newQuantity: "500 ml",
    });
    expect(savedItems()[0].Put.Item).toMatchObject({ byUid: "admin-1", byRole: "admin" });
  });

  it("no history record when nothing changed (same size again)", async () => {
    load(makeOrder({ scheduleVersion: 4 }));
    const unchanged = await change("1 litre");
    expect(savedItems()).toHaveLength(0);
    expect(unchanged.scheduleVersion).toBe(4);
  });
});

describe("messages after a saved size change (plan v6 S6, D29)", () => {
  it("one customer push 'Delivery updated' (not stored) and one admin message; the old message is gone", async () => {
    const notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
    const notifyAdmins = vi.spyOn(notificationService, "notifyAdmins");
    load(makeOrder({ pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } } }));

    const updated = await change("500 ml");

    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][0]).toMatchObject({
      title: "Delivery updated",
      type: "delivery_quantity_updated",
      persistInApp: false,
      retry: true,
    });
    expect(notifyUser.mock.calls[0][0].body).toMatch(/^Quantity changed: .* to 500 ml\. New total ₹[\d,.]+\.$/);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ title: "Test - Subscription changed", type: "delivery_quantity_updated", retry: true });
    expect(notifyAdmins.mock.calls[0][0].body).toBe(notifyUser.mock.calls[0][0].body);
    expect(updated.totalPrice).toBeGreaterThan(0);
  });

  it("an admin changing it: 'Mahaas changed your subscription.' first, admin name in the admin message", async () => {
    const notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
    const notifyAdmins = vi.spyOn(notificationService, "notifyAdmins");
    load(makeOrder({ pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } } }));
    await orderService.updateOrderQuantity({
      orderId: "order-1", requesterUid: "admin-9", requesterRole: "admin",
      selectedSlotModify: "morning", selectedDateModify: DAY, newQuantity: "500 ml",
    });
    expect(notifyUser.mock.calls[0][0].body).toMatch(/^Mahaas changed your subscription\. Quantity changed/);
    expect(notifyAdmins.mock.calls[0][0].body).toMatch(/, by Test\.$/);
  });

  it("a failed change sends nothing", async () => {
    const notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
    const notifyAdmins = vi.spyOn(notificationService, "notifyAdmins");
    load(makeOrder({
      pricingSnapshot: { ...litreSnapshot(), quantityPrices: { "1 litre": 62, "500 ml": 31 } },
      deliveryStatus: { [DAY]: { morning: slot("1 litre", 62, "delivered") as never } },
    }));
    await expect(change("500 ml")).rejects.toMatchObject({ code: "NO_EDITABLE_SLOTS" });
    expect(notifyUser).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
  });
});
