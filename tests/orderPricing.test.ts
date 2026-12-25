import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Order, Product } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { buildScheduleEntriesForOrder, deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService } from "../src/services/notificationService";
import { paymentService } from "../src/services/paymentService";
import { orderService } from "../src/services/orderService";
import { getDeliveryDistance, priceOrder } from "../src/services/pricingService";
import {
  ADDRESS_DECLINED_MESSAGE,
  buildBasePriceSnapshot,
  buildQuantityPriceSnapshot,
  resolveDistancePrice,
  resolveProductQuantityPrice,
} from "../src/utils/pricing";

// S1: the server takes the address, approval, unit price and total from the
// database, not from the request. Repositories are spied, so nothing touches
// DynamoDB. "Now" is fixed to 17 Dec 2026 10:00 IST.

const UID = "user-1";
const HUB = { latitude: 13.08, longitude: 80.27 };

const storedAddress: Address = {
  id: "addr-1",
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9000000000",
  houseNumber: "12",
  locality: "Behind test school",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  addressType: "Home",
  isDefault: true,
  isApproved: "pending",
  latitude: "13.08",
  longitude: "80.27",
};

// 500 ml: 30 up to 5 km, 35 up to 20 km. 1 litre: 60 / 65. Nothing past 20 km.
const milk = {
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
    "1 litre": {
      maxDistanceKm: 20,
      distancePricing: [
        { minKm: 0, maxKm: 5, price: 60 },
        { minKm: 5, maxKm: 20, price: 65 },
      ],
    },
  },
} as unknown as Product;

const oneTimeItem = (extra: Record<string, unknown> = {}) => ({
  productId: "milk",
  quantityKey: "500 ml",
  quantity: 2,
  price: 30,
  totalPrice: 60,
  ...extra,
});

const oneTimePayload = (extra: Record<string, unknown> = {}) =>
  ({
    orderItems: [oneTimeItem()],
    totalPrice: 60,
    activationDate: null,
    address: { ...storedAddress },
    paymentDetails: { userId: UID, amount: 60, method: "cod", success: false },
    ...extra,
  }) as never;

const subItem = (extra: Record<string, unknown> = {}) => ({
  productId: "milk",
  quantityKey: "500 ml",
  quantity: "500 ml",
  price: 30,
  totalPrice: 420,
  ...extra,
});

const recurringPayload = (extra: Record<string, unknown> = {}) =>
  ({
    orderItems: [subItem()],
    totalPrice: 420,
    recurrenceType: "14days",
    quantity: "500 ml",
    routineType: "morning",
    activationDate: Date.parse("2026-12-18T00:00:00+05:30"),
    durationDays: 14,
    address: { ...storedAddress },
    paymentDetails: { userId: UID, amount: 420, method: "cod", success: false },
    ...extra,
  }) as never;

let save: any;
let saveSubscription: any;
let sync: any;
let getAddress: any;
let getHub: any;
let getProducts: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  getProducts = vi.spyOn(productRepository, "getByIds").mockResolvedValue([milk] as never);
  getAddress = vi.spyOn(userRepository, "getAddressById").mockResolvedValue({ ...storedAddress });
  getHub = vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(HUB);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as never);
  save = vi.spyOn(orderRepository, "saveOrderAndPayment").mockResolvedValue(undefined as never);
  saveSubscription = vi.spyOn(orderRepository, "saveSubscription").mockResolvedValue(undefined);
  sync = vi.spyOn(deliveryRepository, "syncOrderSchedule").mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("getDeliveryDistance", () => {
  it("is 0 for an address on the center point", async () => {
    expect((await getDeliveryDistance(storedAddress)).distanceKm).toBeCloseTo(0, 5);
  });

  it("is about 7.8 km for a point 0.07 degrees north", async () => {
    const { distanceKm: km } = await getDeliveryDistance({ ...storedAddress, latitude: "13.15" });
    expect(km).toBeGreaterThan(7.7);
    expect(km).toBeLessThan(7.9);
  });

  it.each([
    ["no latitude", { latitude: undefined }],
    ["empty latitude (Number('') is 0)", { latitude: "" }],
    ["blank longitude", { longitude: "  " }],
    ["text latitude", { latitude: "abc" }],
    ["latitude out of range", { latitude: "91" }],
    ["longitude out of range", { longitude: "-181" }],
  ])("%s gives 400 ADDRESS_LOCATION_REQUIRED", async (_name, patch) => {
    await expect(
      getDeliveryDistance({ ...storedAddress, ...patch } as Address),
    ).rejects.toMatchObject({ statusCode: 400, code: "ADDRESS_LOCATION_REQUIRED" });
  });

  it("no center point gives 500 MISSING_HUB_LOCATION", async () => {
    getHub.mockResolvedValue(null);
    await expect(getDeliveryDistance(storedAddress)).rejects.toMatchObject({
      statusCode: 500,
      code: "MISSING_HUB_LOCATION",
    });
  });
});

describe("getDeliveryDistance returns the center it used", () => {
  it("returns the stored center with its limit and name, from one read", async () => {
    const center = { ...HUB, name: "Main shop", address: "1 Market Road", highestPriceKm: 15 };
    getHub.mockResolvedValue(center);
    const result = await getDeliveryDistance(storedAddress);
    expect(result.center).toEqual(center);
    expect(getHub).toHaveBeenCalledTimes(1);
  });
});

describe("priceOrder", () => {
  const items = [oneTimeItem()] as never;

  it("returns the saved address, the distance and server prices; a forged price is ignored", async () => {
    const result = await priceOrder(UID, "addr-1", [oneTimeItem({ price: 1, totalPrice: 2 })] as never);
    expect(getAddress).toHaveBeenCalledWith(UID, "addr-1");
    expect(result.address.id).toBe("addr-1");
    expect(result.distanceKm).toBeCloseTo(0, 5);
    expect(result.items[0]).toMatchObject({
      productId: "milk",
      productName: "Milk",
      quantityKey: "500 ml",
      price: 30,
    });
  });

  it("address not found gives 404 ADDRESS_NOT_FOUND", async () => {
    getAddress.mockResolvedValue(null);
    await expect(priceOrder(UID, "addr-1", items)).rejects.toMatchObject({
      statusCode: 404,
      code: "ADDRESS_NOT_FOUND",
    });
  });

  it("a declined address gives 400 ADDRESS_DECLINED", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "declined" });
    await expect(priceOrder(UID, "addr-1", items)).rejects.toMatchObject({
      statusCode: 400,
      code: "ADDRESS_DECLINED",
      message: ADDRESS_DECLINED_MESSAGE,
    });
  });

  it("a missing product gives 404 PRODUCT_NOT_FOUND", async () => {
    getProducts.mockResolvedValue([]);
    await expect(priceOrder(UID, "addr-1", items)).rejects.toMatchObject({
      statusCode: 404,
      code: "PRODUCT_NOT_FOUND",
    });
  });

  it("a deleted product gives 404 PRODUCT_NOT_FOUND", async () => {
    getProducts.mockResolvedValue([{ ...milk, deletedAt: "2026-12-01T00:00:00.000Z" }] as never);
    await expect(priceOrder(UID, "addr-1", items)).rejects.toMatchObject({
      statusCode: 404,
      code: "PRODUCT_NOT_FOUND",
    });
  });

  it("a product with a delete date in the future still sells", async () => {
    getProducts.mockResolvedValue([{ ...milk, deletedAt: "2027-01-01T00:00:00.000Z" }] as never);
    await expect(priceOrder(UID, "addr-1", items)).resolves.toBeTruthy();
  });

  it("an unknown size gives 400 QUANTITY_UNAVAILABLE", async () => {
    await expect(
      priceOrder(UID, "addr-1", [oneTimeItem({ quantityKey: "5 litre" })] as never),
    ).rejects.toMatchObject({ statusCode: 400, code: "QUANTITY_UNAVAILABLE" });
  });

  it("a size with no price at this distance gives 400 DELIVERY_UNAVAILABLE", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.4" }); // about 36 km
    await expect(priceOrder(UID, "addr-1", items)).rejects.toMatchObject({
      statusCode: 400,
      code: "DELIVERY_UNAVAILABLE",
    });
  });

  it("uses the price of the distance range (7.8 km gives the second row)", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.15" });
    const result = await priceOrder(UID, "addr-1", items);
    expect(result.items[0].price).toBe(35);
  });
});

describe("placeOneTimeOrder takes its facts from the database", () => {
  it("stores the saved address and a pending status even if the request says approved", async () => {
    const order = await orderService.placeOneTimeOrder(
      UID,
      oneTimePayload({ address: { ...storedAddress, isApproved: "approved", customName: "Forged" } }),
    );
    expect(order.status).toBe("pending");
    expect(order.activationDate).toBeNull();
    expect(order.address.isApproved).toBe("pending");
    expect(order.address.customName).toBe("Home");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("an approved saved address gives an in-progress order even if the request says pending", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    const order = await orderService.placeOneTimeOrder(
      UID,
      oneTimePayload({ activationDate: 123 }),
    );
    expect(order.status).toBe("in-progress");
    expect(order.address.isApproved).toBe("approved");
    expect(order.activationDate).toBe(123);
  });

  it("item and order totals are price x count; the payment amount is the server total", async () => {
    const order = await orderService.placeOneTimeOrder(UID, oneTimePayload());
    expect(order.orderItems[0]).toMatchObject({ price: 30, totalPrice: 60, productName: "Milk" });
    expect(order.totalPrice).toBe(60);
    expect(order.paymentDetails?.amount).toBe(60);
    expect((save.mock.calls[0][1] as { amount: number }).amount).toBe(60);
  });

  it("a forged price of 1 is refused with 409 PRICE_CHANGED and nothing is written", async () => {
    await expect(
      orderService.placeOneTimeOrder(
        UID,
        oneTimePayload({ orderItems: [oneTimeItem({ price: 1, totalPrice: 2 })], totalPrice: 2 }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("a sent total that differs from the server total is refused", async () => {
    await expect(
      orderService.placeOneTimeOrder(UID, oneTimePayload({ totalPrice: 59 })),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("a sent total within 0.01 of the server total is accepted", async () => {
    await expect(
      orderService.placeOneTimeOrder(UID, oneTimePayload({ totalPrice: 60.005 })),
    ).resolves.toMatchObject({ totalPrice: 60 });
  });

  it.each([0, -1, 1.5, "abc", ""])("count %j gives 400 INVALID_QUANTITY and nothing is written", async (count) => {
    await expect(
      orderService.placeOneTimeOrder(
        UID,
        oneTimePayload({ orderItems: [oneTimeItem({ quantity: count })] }),
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_QUANTITY" });
    expect(save).not.toHaveBeenCalled();
  });

  it("a count sent as text '2' is a whole number and is accepted", async () => {
    const order = await orderService.placeOneTimeOrder(
      UID,
      oneTimePayload({ orderItems: [oneTimeItem({ quantity: "2" })] }),
    );
    expect(order.totalPrice).toBe(60);
  });

  it("a declined saved address is refused and nothing is written", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "declined" });
    await expect(
      orderService.placeOneTimeOrder(UID, oneTimePayload({ address: { ...storedAddress, isApproved: "approved" } })),
    ).rejects.toMatchObject({ statusCode: 400, code: "ADDRESS_DECLINED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("an address without a map point is refused and nothing is written", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "", longitude: "" });
    await expect(orderService.placeOneTimeOrder(UID, oneTimePayload())).rejects.toMatchObject({
      statusCode: 400,
      code: "ADDRESS_LOCATION_REQUIRED",
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("an address that no longer exists is refused and nothing is written", async () => {
    getAddress.mockResolvedValue(null);
    await expect(orderService.placeOneTimeOrder(UID, oneTimePayload())).rejects.toMatchObject({
      statusCode: 404,
      code: "ADDRESS_NOT_FOUND",
    });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("placeRecurringOrder takes its facts from the database", () => {
  it("14 daily deliveries store an estimate at the highest price (35), without a payment", async () => {
    const order = await orderService.placeRecurringOrder(UID, recurringPayload());
    expect(order.totalPrice).toBe(490);
    expect(order.paymentDetails).toBeUndefined();
    expect(order.status).toBe("pending");
    expect(order.address.isApproved).toBe("pending");
    expect(order.pricingAcceptanceRequired).toBe(true);
    expect(saveSubscription).toHaveBeenCalledTimes(1);
  });

  it("a forged price of 1 is refused with 409 PRICE_CHANGED and nothing is written", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    await expect(
      orderService.placeRecurringOrder(
        UID,
        recurringPayload({ orderItems: [subItem({ price: 1, totalPrice: 14 })], totalPrice: 14 }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("a price change is refused with a schedule too", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    await expect(
      orderService.placeRecurringOrder(
        UID,
        recurringPayload({
          orderItems: [subItem({ price: 31 })],
          schedule: { startDate: "2026-12-18", frequency: "daily" },
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("same unit price but a different total without a schedule is 409 SCHEDULE_CHANGED", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    await expect(
      orderService.placeRecurringOrder(UID, recurringPayload({ totalPrice: 210 })),
    ).rejects.toMatchObject({ statusCode: 409, code: "SCHEDULE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("the slot volume comes from quantityKey, not from the sent quantity", async () => {
    const order = await orderService.placeRecurringOrder(
      UID,
      recurringPayload({ orderItems: [subItem({ quantity: "5 litre" })], quantity: "5 litre" }),
    );
    expect(order.orderItems[0].quantity).toBe("500 ml");
    expect(order.orderItems[0].quantityKey).toBe("500 ml");
    const firstDay = Object.values(order.deliveryDates ?? {})[0];
    expect(firstDay).toEqual({ morning: 500 });
    expect(order.totalPrice).toBe(490);
  });

  it("the stored price snapshot is built by the server; the sent one is ignored", async () => {
    const order = await orderService.placeRecurringOrder(
      UID,
      recurringPayload({
        pricingSnapshot: { distanceKm: 99, quantityPrices: { "500 ml": 1, "1 litre": 1 } },
      }),
    );
    expect(order.pricingSnapshot?.distanceKm).toBeCloseTo(0, 5);
    expect(order.pricingSnapshot?.quantityPrices).toEqual({ "500 ml": 35, "1 litre": 65 });
  });

  it("more than one item gives 400 INVALID_QUANTITY and nothing is written", async () => {
    await expect(
      orderService.placeRecurringOrder(UID, recurringPayload({ orderItems: [subItem(), subItem()] })),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_QUANTITY" });
    expect(save).not.toHaveBeenCalled();
  });

  it("an unknown size gives 400 QUANTITY_UNAVAILABLE and nothing is written", async () => {
    await expect(
      orderService.placeRecurringOrder(
        UID,
        recurringPayload({ orderItems: [subItem({ quantityKey: "5 litre", quantity: "5 litre" })] }),
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: "QUANTITY_UNAVAILABLE" });
    expect(save).not.toHaveBeenCalled();
  });

  it("an address without a map point is refused and nothing is written", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: undefined, longitude: undefined });
    await expect(orderService.placeRecurringOrder(UID, recurringPayload())).rejects.toMatchObject({
      statusCode: 400,
      code: "ADDRESS_LOCATION_REQUIRED",
    });
    expect(save).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("an approved saved address starts the subscription even if the request says pending", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    const order = await orderService.placeRecurringOrder(UID, recurringPayload());
    expect(order.status).toBe("in-progress");
  });
});

// S2: new-format sizes (basePrice + highestPrice) use the distance rule. Sizes
// without both prices keep their km ranges, with the exact (unrounded) distance.
describe("pricing.ts with the distance rule", () => {
  const newSize = { basePrice: 60, highestPrice: 65, distancePricing: [] };
  const oldSize = {
    maxDistanceKm: 20,
    distancePricing: [
      { minKm: 0, maxKm: 5, price: 30 },
      { minKm: 5, maxKm: 20, price: 35 },
    ],
  };

  it("a new-format size gets its price from the rule and returns the base price", () => {
    expect(resolveDistancePrice(newSize, 4.9, 15)).toMatchObject({
      price: 62,
      basePrice: 60,
      isAvailable: true,
    });
  });

  it("a new-format size works with no km ranges at all", () => {
    expect(resolveDistancePrice(newSize, 0, 15).isAvailable).toBe(true);
  });

  it("a new-format size costs the highest price when the limit is not set or the distance is unknown", () => {
    expect(resolveDistancePrice(newSize, 4.9, null).price).toBe(65);
    expect(resolveDistancePrice(newSize, null, 15).price).toBe(65);
  });

  it("a new-format size is not available past maxDistanceKm (exact distance)", () => {
    const limited = { ...newSize, maxDistanceKm: 20 };
    expect(resolveDistancePrice(limited, 20, 15).isAvailable).toBe(true);
    expect(resolveDistancePrice(limited, 20.004, 15).isAvailable).toBe(false);
  });

  it("a new-format size with no maxDistanceKm is available at any distance", () => {
    expect(resolveDistancePrice(newSize, 500, 15)).toMatchObject({ price: 65, isAvailable: true });
  });

  it("an old-format size does not round the distance: 5.004 km still gives the second row", () => {
    expect(resolveDistancePrice(oldSize, 5.004, 15)).toMatchObject({ price: 35, isAvailable: true });
    expect(resolveDistancePrice(oldSize, 5.004, 15)).not.toHaveProperty("basePrice");
  });

  it("an old-format maxDistanceKm of 20 still refuses 20.004 km", () => {
    expect(resolveDistancePrice(oldSize, 20, 15).isAvailable).toBe(true);
    expect(resolveDistancePrice(oldSize, 20.004, 15).isAvailable).toBe(false);
  });

  it.each([
    ["only the base price", { basePrice: 60 }],
    ["only the highest price", { highestPrice: 65 }],
    ["a base price of 0", { basePrice: 0, highestPrice: 65 }],
    ["a highest price below the base", { basePrice: 60, highestPrice: 59 }],
    ["prices sent as text", { basePrice: "60", highestPrice: "65" }],
    ["a price that is not a number", { basePrice: Number.NaN, highestPrice: 65 }],
  ])("%s means old format (km ranges)", (_name, extra) => {
    const result = resolveDistancePrice({ ...oldSize, ...extra } as never, 4.9, 15);
    expect(result.price).toBe(30);
    expect(result).not.toHaveProperty("basePrice");
  });

  it("the product helpers pass the limit through and return the base price", () => {
    const product = {
      quantities: { "1 litre": newSize, "500 ml": oldSize },
    } as unknown as Product;
    expect(resolveProductQuantityPrice(product, "1 litre", 4.9, 15)).toMatchObject({
      price: 62,
      basePrice: 60,
    });
    expect(resolveProductQuantityPrice(product, "500 ml", 4.9, 15)).toMatchObject({ price: 30 });
    expect(buildQuantityPriceSnapshot(product, 4.9, 15)).toEqual({ "1 litre": 62, "500 ml": 30 });
    expect(buildBasePriceSnapshot(product, 4.9, 15)).toEqual({ "1 litre": 60 });
  });
});

// ---- S2 placement ---------------------------------------------------------

// About 4.9 km north of the center: 62 for the litre and 31 for 500 ml with a 15 km limit.
const NEAR = { ...storedAddress, latitude: "13.124" };
const CENTER = { ...HUB, name: "Main shop", address: "1 Market Road", highestPriceKm: 15 };

// 1 litre 60 to 65 and 500 ml 30 to 33. A new-format size needs no km ranges.
const newMilk = {
  id: "milk",
  name: "Milk",
  quantities: {
    "500 ml": { basePrice: 30, highestPrice: 33, distancePricing: [] },
    "1 litre": { basePrice: 60, highestPrice: 65, distancePricing: [] },
  },
} as unknown as Product;

describe("S2: placing orders with the distance rule", () => {
  beforeEach(() => {
    getHub.mockResolvedValue({ ...CENTER });
    getProducts.mockResolvedValue([newMilk] as never);
    getAddress.mockResolvedValue({ ...NEAR });
  });

  it("the test address is about 4.9 km from the center", async () => {
    const { distanceKm } = await getDeliveryDistance(NEAR);
    expect(distanceKm).toBeGreaterThan(4.8);
    expect(distanceKm).toBeLessThan(5);
  });

  it("priceOrder gives 62 for the litre and 31 for 500 ml, with the base price on the item", async () => {
    const litre = await priceOrder(UID, "addr-1", [oneTimeItem({ quantityKey: "1 litre" })] as never);
    expect(litre.items[0]).toMatchObject({ price: 62, basePrice: 60 });
    const small = await priceOrder(UID, "addr-1", [oneTimeItem()] as never);
    expect(small.items[0]).toMatchObject({ price: 31, basePrice: 30 });
    expect(small.center).toEqual(CENTER);
  });

  it("priceOrder reads the center once", async () => {
    await priceOrder(UID, "addr-1", [oneTimeItem(), oneTimeItem({ quantityKey: "1 litre" })] as never);
    expect(getHub).toHaveBeenCalledTimes(1);
  });

  it("an old-format size has no basePrice on its item", async () => {
    getProducts.mockResolvedValue([milk] as never);
    const result = await priceOrder(UID, "addr-1", [oneTimeItem()] as never);
    expect(result.items[0]).not.toHaveProperty("basePrice");
  });

  it("without a limit in the center everyone pays the highest price", async () => {
    getHub.mockResolvedValue({ ...HUB });
    const result = await priceOrder(UID, "addr-1", [oneTimeItem({ quantityKey: "1 litre" })] as never);
    expect(result.items[0]).toMatchObject({ price: 65, basePrice: 60 });
  });

  it("a one-time order of 2 litres gives 124 and stores the split", async () => {
    const order = await orderService.placeOneTimeOrder(
      UID,
      oneTimePayload({
        orderItems: [oneTimeItem({ quantityKey: "1 litre", price: 62, totalPrice: 124 })],
        totalPrice: 124,
      }),
    );
    expect(order.totalPrice).toBe(124);
    expect(order.paymentDetails?.amount).toBe(124);
    expect(order.orderItems[0]).toMatchObject({ price: 62, basePrice: 60, totalPrice: 124 });
    expect(order.pricingSnapshot).toMatchObject({
      quantityPrices: {},
      highestPriceKm: 15,
      center: { latitude: HUB.latitude, longitude: HUB.longitude, name: "Main shop" },
    });
    expect(order.pricingSnapshot?.distanceKm).toBeGreaterThan(4.8);
    expect(save.mock.calls[0][0]).toBe(order);
  });

  it("a one-time order sent with the old highest price (65) is refused with 409 and nothing is written", async () => {
    await expect(
      orderService.placeOneTimeOrder(
        UID,
        oneTimePayload({
          orderItems: [oneTimeItem({ quantityKey: "1 litre", price: 65, totalPrice: 130 })],
          totalPrice: 130,
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });

  it("a one-time order of an old-format size still gets a snapshot with no base prices", async () => {
    getProducts.mockResolvedValue([milk] as never);
    getHub.mockResolvedValue({ ...HUB });
    getAddress.mockResolvedValue({ ...storedAddress });
    const order = await orderService.placeOneTimeOrder(UID, oneTimePayload());
    expect(order.orderItems[0]).not.toHaveProperty("basePrice");
    expect(order.pricingSnapshot?.quantityPrices).toEqual({});
    expect(order.pricingSnapshot).not.toHaveProperty("basePrices");
  });

  it("a subscription of the litre holds 60 and 62, and the snapshot holds every size", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.124", isApproved: "approved" });
    const order = await orderService.placeRecurringOrder(
      UID,
      recurringPayload({
        orderItems: [subItem({ quantityKey: "1 litre", quantity: "1 litre", price: 62 })],
        quantity: "1 litre",
        totalPrice: 868,
      }),
    );
    expect(order.orderItems[0]).toMatchObject({ price: 62, basePrice: 60 });
    expect(order.totalPrice).toBe(868);
    expect(order.pricingSnapshot).toMatchObject({
      quantityPrices: { "500 ml": 31, "1 litre": 62 },
      basePrices: { "500 ml": 30, "1 litre": 60 },
      highestPriceKm: 15,
      center: { latitude: HUB.latitude, longitude: HUB.longitude, name: "Main shop" },
    });
    expect(order.pricingSnapshot?.distanceKm).toBeGreaterThan(4.8);
    expect(order.pricingSnapshot?.distanceKm).toBeLessThan(5);
  });

  it("morning and evening both charge the new price: 14 days x 2 x 62", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.124", isApproved: "approved" });
    const order = await orderService.placeRecurringOrder(
      UID,
      recurringPayload({
        orderItems: [subItem({ quantityKey: "1 litre", quantity: "1 litre", price: 62 })],
        quantity: "1 litre",
        routineType: "both",
        totalPrice: 1736,
      }),
    );
    expect(order.totalPrice).toBe(1736);
    expect(order.paymentDetails).toBeUndefined();
  });

  it("the center name is left out of the snapshot when the center has none", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.124", isApproved: "approved" });
    getHub.mockResolvedValue({ ...HUB, highestPriceKm: 15 });
    const order = await orderService.placeRecurringOrder(
      UID,
      recurringPayload({ orderItems: [subItem({ price: 31 })], totalPrice: 434 }),
    );
    expect(order.pricingSnapshot?.center).toEqual({ latitude: HUB.latitude, longitude: HUB.longitude });
  });

  it("a subscription of an old-format size has no base prices in its snapshot", async () => {
    getProducts.mockResolvedValue([milk] as never);
    getHub.mockResolvedValue({ ...HUB });
    getAddress.mockResolvedValue({ ...storedAddress });
    const order = await orderService.placeRecurringOrder(UID, recurringPayload());
    expect(order.orderItems[0]).not.toHaveProperty("basePrice");
    expect(order.pricingSnapshot).not.toHaveProperty("basePrices");
    expect(order.pricingSnapshot?.quantityPrices).toEqual({ "500 ml": 35, "1 litre": 65 });
  });

  it("a subscription sent at the old highest price is refused with 409", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, latitude: "13.124", isApproved: "approved" });
    await expect(
      orderService.placeRecurringOrder(
        UID,
        recurringPayload({ orderItems: [subItem({ price: 33 })], totalPrice: 462 }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
  });
});

// Address approval and billing use independent address and slot snapshots.
describe("address approval and monthly subscription billing", () => {
  it("holds both shifts until both addresses are approved and accepts the quoted slot prices once", async () => {
    const home = { ...storedAddress, isApproved: "approved" as const, deliveryPricing: {
      distanceKm: 0, center: HUB, overrides: [{ productId: "milk", quantityKey: "500 ml", price: 40 }],
    } };
    const work = { ...storedAddress, id: "work", isApproved: "pending" as Address["isApproved"] };
    getAddress.mockImplementation(async (_uid: string, id: string) => id === "work" ? work : home);
    const held = await orderService.placeRecurringOrder(UID, recurringPayload({
      eveningAddressId: work.id, routineType: "both", totalPrice: 1,
    }));
    expect(held.totalPrice).toBe(980);
    expect(held.status).toBe("pending");
    expect(held.paymentDetails).toBeUndefined();
    expect(buildScheduleEntriesForOrder(held)).toEqual([]);
    const find = vi.spyOn(orderRepository, "getById").mockResolvedValue(held);
    expect((await orderService.quoteHeldSubscription(UID, held.id)).ready).toBe(false);
    work.isApproved = "declined";
    await expect(orderService.acceptSubscriptionPricing(UID, held.id, "forged")).rejects.toMatchObject({
      code: "SUBSCRIPTION_ON_HOLD",
    });
    work.isApproved = "approved";
    const quote = await orderService.quoteHeldSubscription(UID, held.id);
    expect(quote.breakdown).toMatchObject({
      morning: { "500 ml": { unitPrice: 40, deliveries: 14 } },
      evening: { "500 ml": { unitPrice: 30, deliveries: 14 } },
    });
    const saveOrder = vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => {
      find.mockResolvedValue(order);
      return order;
    });
    await expect(orderService.acceptSubscriptionPricing(UID, held.id, "forged")).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    const token = orderService.subscriptionQuoteVersion(quote);
    const activated = await orderService.acceptSubscriptionPricing(UID, held.id, token);
    expect(activated.status).toBe("in-progress");
    expect(activated.totalPrice).toBe(980);
    expect(buildScheduleEntriesForOrder(activated)).toHaveLength(28);
    await orderService.acceptSubscriptionPricing(UID, held.id, token);
    expect(saveOrder).toHaveBeenCalledTimes(1);
  });

  it("reuses approved prices across months while an unrelated address is pending", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved", deliveryPricing: {
      distanceKm: 0, center: HUB, overrides: [{ productId: "milk", quantityKey: "500 ml", price: 41 }],
    } });
    const first = await orderService.placeRecurringOrder(UID, recurringPayload({
      orderItems: [subItem({ price: 41 })], totalPrice: 574,
    }));
    const next = await orderService.placeRecurringOrder(UID, recurringPayload({
      orderItems: [subItem({ price: 41 })], totalPrice: 41,
      schedule: { startDate: "2027-01-31", frequency: "daily" },
    }));
    expect(first.status).toBe("in-progress");
    expect(next.status).toBe("in-progress");
    expect(next.deliveryStatus?.["2027-01-31"]?.morning?.unitPrice).toBe(41);
    expect(getHub).not.toHaveBeenCalled();
  });

  it("closes the calendar month using delivered slots, preserving paid and already closed orders", async () => {
    getAddress.mockResolvedValue({ ...storedAddress, isApproved: "approved" });
    const order = await orderService.placeRecurringOrder(UID, recurringPayload({ routineType: "both", totalPrice: 840 }));
    const day = order.deliveryStatus!["2026-12-18"];
    day.morning = { ...day.morning!, status: "delivered", unitPrice: 36 };
    day.evening = { ...day.evening!, status: "skipped", unitPrice: 90 };
    const find = vi.spyOn(orderRepository, "getById").mockResolvedValue(order);
    vi.spyOn(orderRepository, "listSubscriptionsDueForBilling").mockResolvedValue({
      items: [order], hasMore: false, nextCursor: null,
    });
    const write = vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (saved) => {
      find.mockResolvedValue(saved);
      return saved;
    });
    const now = new Date("2027-01-01T01:00:00+05:30");
    expect(await paymentService.finalizeMonthlySubscriptions(20, now)).toMatchObject({ closed: 1 });
    expect(write.mock.calls[0][0]).toMatchObject({ status: "delivered", deliveredPrice: 36, deliveredQuantity: 500 });
    expect(await paymentService.finalizeMonthlySubscriptions(20, now)).toMatchObject({ closed: 0 });
    expect(write).toHaveBeenCalledTimes(1);
  });
});
