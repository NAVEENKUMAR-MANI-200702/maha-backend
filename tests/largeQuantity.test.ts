import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, DeliverySlot, Order, Product } from "../src/models/domain";
import { reviewAddressTransaction } from "../src/repositories/addressMutationRepository";
import { configRepository } from "../src/repositories/configRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { configService } from "../src/services/configService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { priceOrder } from "../src/services/pricingService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { largeSizeMl, priceForLargeSize } from "../src/utils/pricing";

vi.mock("../src/repositories/addressMutationRepository", () => ({ reviewAddressTransaction: vi.fn() }));

// More than 1 litre in one delivery, and 750 ml. Made-up data.
// Placed on 17 Dec 2026, 10:00 IST: 14 days, 18 to 31 December.
const UID = "user-1";
const DAYS = 14;
const HUB = { latitude: 13.08, longitude: 80.27, highestPriceKm: 10 };
const home = {
  id: "addr-1", customName: "Home", contactName: "Test", phoneNumber: "9000000000",
  houseNumber: "12", locality: "Test street", city: "Chennai", country: "India", state: "TN",
  postalCode: "600001", addressType: "Home", isDefault: true, isApproved: "approved",
  latitude: "13.08", longitude: "80.27", updatedAt: "2026-12-01T00:00:00.000Z",
} as Address;
const work = { ...home, id: "addr-2", customName: "Work", houseNumber: "50", latitude: "13.18" } as Address; // about 11 km
const rule = (basePrice: number, highestPrice: number) => ({ basePrice, highestPrice, distancePricing: [] });
const milk = {
  id: "milk", name: "Milk", isRecurringOrder: true,
  quantities: { "500 ml": rule(30, 33), "1 litre": rule(60, 65), "750 ml": rule(45, 49) },
} as unknown as Product;

let product: Product;
let current: Order;
let book: Record<string, Address>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  product = structuredClone(milk);
  book = { "addr-1": { ...home }, "addr-2": { ...work } };
  vi.spyOn(productRepository, "getByIds").mockImplementation(async () => [product]);
  vi.spyOn(productRepository, "listAll").mockImplementation(async () => [product]);
  vi.spyOn(productRepository, "getById").mockImplementation(async () => product);
  vi.spyOn(userRepository, "getAddressById").mockImplementation(async (_uid, id) => book[id] ?? null);
  vi.spyOn(userRepository, "getUserWithAddresses").mockResolvedValue({} as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(HUB as never);
  vi.spyOn(configService, "matchCoverageArea").mockResolvedValue(null as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as never);
  vi.spyOn(orderRepository, "saveSubscription").mockResolvedValue(undefined);
  vi.spyOn(orderRepository, "getById").mockImplementation(async () => current);
  vi.spyOn(orderRepository, "getChange").mockResolvedValue(null as never);
  vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => (current = order));
  vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockImplementation((async (order: Order) => (current = order)) as never);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Mode = "standard" | "subscription" | "estimate" | "address-change";
const priceOf = async (size: string, addressId = "addr-1", mode: Mode = "subscription") =>
  (await priceOrder(UID, addressId, [{ productId: "milk", quantityKey: size, quantity: size, price: 0, totalPrice: 0 }], mode)).items[0].price;

const place = async (morning: string, price: number, extra: Record<string, unknown> = {}, total = price * DAYS) =>
  (current = await orderService.placeRecurringOrder(UID, {
    orderItems: [{ productId: "milk", quantityKey: morning, quantity: morning, price, totalPrice: total }],
    totalPrice: total, recurrenceType: "14days", quantity: morning, routineType: "morning",
    schedule: { startDate: "2026-12-18", frequency: "daily" }, activationDate: null, durationDays: DAYS,
    address: { ...home }, paymentDetails: { userId: UID, amount: total, method: "cod", success: false },
    ...extra,
  } as never));
const at = (date: string, slot: DeliverySlot, order = current) => {
  const status = order.deliveryStatus?.[date]?.[slot];
  return status && [status.quantityKey, order.deliveryDates?.[date]?.[slot], status.unitPrice];
};
const change = (value: object) => subscriptionChangeService.change({
  orderId: current.id, requesterUid: UID, requesterRole: "user", requestId: "request-1", change: value,
} as never);

describe("which amounts are accepted and what they cost", () => {
  // The same table is in the app: Mahaa/tests/unit/distancePricing.test.ts. Change both together.
  it.each([
    ["1.25 litre", 65, 82], ["1.5 litre", 65, 98], ["1.75 litre", 65, 114], ["2 litre", 65, 130],
    ["10 litre", 65, 650], ["1.75 litre", 60, 105], ["1.25 litre", 60, 75], ["2.25 litre", 62.5, 141],
  ])("%s at %s per litre costs %s", (size, litre, price) => {
    expect(priceForLargeSize(litre, largeSizeMl(size)!)).toBe(price);
  });

  it.each(["1.6 litre", "10.25 litre", "11 litre", "0.25 litre", "0 litre", "-2 litre", "1 litre", "2 kg", "many", ""])(
    "%s is not such an amount", (size) => expect(largeSizeMl(size)).toBeNull(),
  );

  it("price by distance; the same amount written in ml costs the same", async () => {
    expect(await priceOf("1.75 litre")).toBe(105);
    expect(await priceOf("1.75 litre", "addr-2")).toBe(114);
    expect(await priceOf("1750 ml")).toBe(105);
  });

  it("750 ml: 45 at the centre, never above 49", async () => {
    expect(await priceOf("750 ml")).toBe(45);
    expect(await priceOf("750 ml", "addr-2")).toBe(49);
  });

  it("follows the price the admin approved: a litre price or a price for the 1 litre size", async () => {
    const pricing = { distanceKm: 3, center: HUB };
    book["addr-1"].deliveryPricing = { ...pricing, litrePrices: [{ productId: "milk", price: 62 }] } as never;
    expect(await priceOf("1.75 litre")).toBe(109);
    book["addr-1"].deliveryPricing = { ...pricing, overrides: [{ productId: "milk", quantityKey: "1 litre", price: 64 }] } as never;
    expect(await priceOf("1.75 litre")).toBe(112);
  });

  it("the estimate uses the highest price, or the default price of the admin", async () => {
    book["addr-1"].isApproved = "pending";
    expect(await priceOf("1.75 litre", "addr-1", "estimate")).toBe(114);
    product.quantities["1 litre"].defaultPrice = 63;
    expect(await priceOf("1.75 litre", "addr-1", "estimate")).toBe(111);
  });

  it("an amount in the product list keeps its own price, however it is written", async () => {
    product.quantities["2 L"] = rule(110, 120) as never;
    expect(await priceOf("2 L")).toBe(110);
    expect(await priceOf("2 litre")).toBe(110);
  });

  it.each(["1.6 litre", "10.25 litre", "0.6 litre", "2 kg", "1750ml", "1.75  LITRE", "7/4 litre", "1.7504 litre"])("%s is refused", async (size) => {
    await expect(priceOf(size)).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
  });

  it("is refused without a 1 litre size and for a one-time product", async () => {
    product.isRecurringOrder = false;
    await expect(priceOf("2 litre", "addr-1", "standard")).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
    product.isRecurringOrder = true; // a one-time order of a subscription product
    await expect(priceOf("2 litre", "addr-1", "standard")).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
    product.isRecurringOrder = true;
    delete product.quantities["1 litre"];
    await expect(priceOf("2 litre")).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
  });
});

describe("a subscription with more than 1 litre", () => {
  const both = (extra: object = {}) => place("1.75 litre", 105,
    { routineType: "both", eveningQuantityKey: "750 ml", eveningUnitPrice: 45, ...extra }, (105 + 45) * DAYS);

  it("saves size, amount and price of every delivery, and the price for later changes", async () => {
    await both();
    expect(current).toMatchObject({ status: "in-progress", quantity: "1.75 litre", eveningQuantityKey: "750 ml", totalPrice: 2100 });
    expect(at("2026-12-20", "morning")).toEqual(["1.75 litre", 1750, 105]);
    expect(at("2026-12-20", "evening")).toEqual(["750 ml", 750, 45]);
    expect(current.pricingSnapshot!.quantityPrices).toEqual({ "500 ml": 30, "750 ml": 45, "1 litre": 60, "1.75 litre": 105 });
  });

  it("a wrong price is refused", async () => {
    await expect(place("1.75 litre", 100)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  });

  it("the admin types a 1 litre price while approving: 1.75 litres follows it", async () => {
    book["addr-1"].isApproved = "pending";
    await place("1.75 litre", 114);
    vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async () => [current]);
    vi.mocked(reviewAddressTransaction).mockImplementation((async (_uid: string, address: Address) => {
      book[address.id] = address;
    }) as never);
    const review = (quantityKey: string) => addressService.reviewAddressApproval({
      userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: [current.id],
      overrides: [{ productId: "milk", quantityKey, price: 62 }],
    });
    // Why the admin page asks for the price of 1 litre.
    await expect(review("1.75 litre")).rejects.toMatchObject({ code: "INVALID_OVERRIDE" });
    await review("1 litre");
    expect(reviewAddressTransaction).toHaveBeenCalledTimes(1);
    const quote = await orderService.quoteHeldSubscription(UID, current.id);
    expect(quote.next!.totalPrice).toBe(109 * DAYS);
  });

  it("waits for approval at the estimate and can be confirmed at the approved price", async () => {
    book["addr-1"].isApproved = "pending";
    await place("1.75 litre", 114, { routineType: "both", eveningQuantityKey: "2 litre", eveningUnitPrice: 130 }, (114 + 130) * DAYS);
    expect(current).toMatchObject({ status: "pending", pricingAcceptanceRequired: true });
    expect(current.pricingSnapshot!.quantityPrices).toMatchObject({ "1.75 litre": 114, "2 litre": 130 });
    book["addr-1"] = { ...home, deliveryPricing: { distanceKm: 0, center: HUB, litrePrices: [{ productId: "milk", price: 62 }] } } as never;
    const quote = await orderService.quoteHeldSubscription(UID, current.id);
    expect(quote.ready).toBe(true);
    expect(quote.breakdown).toMatchObject({
      morning: { "1.75 litre": { unitPrice: 109, deliveries: DAYS } }, evening: { "2 litre": { unitPrice: 124, deliveries: DAYS } },
    });
    expect(quote.next!.totalPrice).toBe((109 + 124) * DAYS);
  });

  it("a second address for the evening has its own price", async () => {
    await both({ eveningAddressId: "addr-2", eveningQuantityKey: "2 litre", eveningUnitPrice: 130, totalPrice: (105 + 130) * DAYS });
    expect(at("2026-12-20", "evening")).toEqual(["2 litre", 2000, 130]);
    await change({ type: "plan", fromDate: "2026-12-22", quantities: { evening: "1.25 litre" } });
    expect(at("2026-12-21", "evening")).toEqual(["2 litre", 2000, 130]);
    expect(at("2026-12-22", "evening")).toEqual(["1.25 litre", 1250, 82]);
  });
});

describe("changing a running subscription", () => {
  const modify = (newQuantity: string, slot: DeliverySlot = "morning") => orderService.updateOrderQuantity({
    orderId: current.id, requesterUid: UID, requesterRole: "user", selectedSlotModify: slot, selectedDateModify: "2026-12-20", newQuantity,
  });

  it("one delivery and all remaining ones; an impossible amount changes nothing", async () => {
    await place("1 litre", 60);
    await modify("1.75 litre");
    expect(at("2026-12-20", "morning")).toEqual(["1.75 litre", 1750, 105]);
    expect(current.totalPrice).toBe(60 * DAYS + 45);
    const before = structuredClone(current);
    await expect(modify("1.6 litre")).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
    await expect(change({ type: "plan", fromDate: "2026-12-20", quantities: { morning: "12 litre" } })).rejects.toMatchObject({ code: "QUANTITY_UNAVAILABLE" });
    expect(current).toEqual(before);
    await change({ type: "plan", fromDate: "2026-12-25", quantities: { morning: "2.5 litre" } });
    expect(at("2026-12-25", "morning")).toEqual(["2.5 litre", 2500, 150]);
    expect(at("2026-12-24", "morning")).toEqual(["1 litre", 1000, 60]);
  });

  it("uses the 1 litre price agreed for the order, not today's", async () => {
    await place("1 litre", 60);
    product.quantities["1 litre"] = rule(80, 90) as never;
    await modify("2 litre");
    expect(at("2026-12-20", "morning")).toEqual(["2 litre", 2000, 120]);
  });

  it("one evening with its own address", async () => {
    await place("1 litre", 60, { routineType: "both", eveningAddressId: "addr-2", eveningUnitPrice: 65 }, 125 * DAYS);
    await modify("1.75 litre", "evening");
    expect(at("2026-12-20", "evening")).toEqual(["1.75 litre", 1750, 114]);
  });

  it("an approved new address: big sizes get its price", async () => {
    await place("1.75 litre", 105);
    await modify("2 litre");
    await change({ type: "address", addressId: "addr-2" });
    expect(at("2026-12-19", "morning")).toEqual(["1.75 litre", 1750, 114]);
    expect(at("2026-12-20", "morning")).toEqual(["2 litre", 2000, 130]);
  });

  describe("a new address that waits for approval", () => {
    const settle = (deliveryPricing?: object) => subscriptionChangeService.settlePendingAddress({
      orderId: current.id, decision: "approved",
      address: { ...work, isApproved: "approved", ...(deliveryPricing ? { deliveryPricing: { distanceKm: 11, center: HUB, ...deliveryPricing } } : {}) } as Address,
    });
    beforeEach(async () => {
      book["addr-2"].isApproved = "pending";
      await place("1.75 litre", 105);
      await change({ type: "address", addressId: "addr-2" });
      expect(current.pendingAddressChange).toMatchObject({ price: 114 });
    });

    it("applies the price of the request, also to a size chosen after it", async () => {
      await modify("2 litre");
      await settle();
      expect(at("2026-12-19", "morning")).toEqual(["1.75 litre", 1750, 114]);
      expect(at("2026-12-20", "morning")).toEqual(["2 litre", 2000, 130]);
    });

    it("a plan change shows the price at the new address", async () => {
      await change({ type: "plan", fromDate: "2026-12-20", quantities: { morning: "2 litre" } });
      expect(current.pendingAddressChange).toMatchObject({ price: 130 });
    });

    it("a 1 litre price typed on the approval page counts for big sizes too", async () => {
      await modify("2 litre");
      await settle({ overrides: [{ productId: "milk", quantityKey: "1 litre", price: 62 }] });
      expect(at("2026-12-19", "morning")).toEqual(["1.75 litre", 1750, 109]);
      expect(at("2026-12-20", "morning")).toEqual(["2 litre", 2000, 124]);
    });

    it("a price typed for the same amount under another name counts", async () => {
      await settle({ overrides: [{ productId: "milk", quantityKey: "1750 ml", price: 100 }] });
      expect(at("2026-12-19", "morning")).toEqual(["1.75 litre", 1750, 100]);
      expect(current.orderItems[0].price).toBe(100);
    });

    it("a litre price typed by the admin counts for big sizes too", async () => {
      await modify("2 litre");
      await settle({
        litrePrices: [{ productId: "milk", price: 70 }],
        approvedPrices: [["500 ml", 35], ["750 ml", 52.5], ["1 litre", 70]].map(([quantityKey, price]) => ({ productId: "milk", quantityKey, price })),
      });
      expect(at("2026-12-19", "morning")).toEqual(["1.75 litre", 1750, 123]);
      expect(at("2026-12-20", "morning")).toEqual(["2 litre", 2000, 140]);
      expect(current.orderItems[0].price).toBe(123);
    });
  });
});
