import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Order, Product } from "../src/models/domain";
import { reviewAddressTransaction } from "../src/repositories/addressMutationRepository";
import { configRepository } from "../src/repositories/configRepository";
import * as mongodb from "../src/config/mongodb";
import { buildScheduleEntriesForOrder, deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { notificationService, sendExpoNotification } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";

vi.mock("../src/repositories/addressMutationRepository", () => ({ reviewAddressTransaction: vi.fn() }));

// The admin's approval of the address starts the subscription; the customer accepts nothing.
// Made-up data. Placed on 17 Dec 2026, 10:00 IST: 14 days, 18 to 31 December.
// 500 ml: 30 up to 5 km, 35 beyond. 1 litre: 60 and 65.
const UID = "user-1";
const HUB = { latitude: 13.08, longitude: 80.27 };
const DAYS = 14;
const home = {
  id: "home", customName: "Home", contactName: "Test", phoneNumber: "9000000000",
  houseNumber: "12", locality: "Test street", city: "Chennai", country: "India", state: "TN",
  postalCode: "600001", addressType: "Home", isDefault: true, isApproved: "pending",
  latitude: "13.08", longitude: "80.27", updatedAt: "2026-12-01T00:00:00.000Z",
} as Address;
const work = { ...home, id: "work", customName: "Work" } as Address;
const size = (near: number, far: number) => ({ maxDistanceKm: 20, distancePricing: [
  { minKm: 0, maxKm: 5, price: near }, { minKm: 5, maxKm: 20, price: far },
] });
const milk = {
  id: "milk", name: "Milk", isRecurringOrder: true,
  quantities: { "500 ml": size(30, 35), "1 litre": size(60, 65) },
} as unknown as Product;

const payload = (extra: Record<string, unknown> = {}) => ({
  orderItems: [{ productId: "milk", quantityKey: "500 ml", quantity: "500 ml", price: 35, totalPrice: 490 }],
  totalPrice: 490, recurrenceType: "14days", quantity: "500 ml", routineType: "morning",
  schedule: { startDate: "2026-12-18", frequency: "daily" }, activationDate: null, durationDays: DAYS,
  address: { ...home }, paymentDetails: { userId: UID, amount: 490, method: "cod", success: false },
  approvedPricingAccepted: false,
  ...extra,
}) as never;

let book: Record<string, Address>;
let orders: Order[];
let product: Product;
let notifyUser: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  book = { home: { ...home }, work: { ...work } };
  orders = [];
  product = { ...milk };
  vi.spyOn(productRepository, "getByIds").mockImplementation(async () => [product] as never);
  vi.spyOn(productRepository, "listAll").mockImplementation(async () => [product]);
  vi.spyOn(userRepository, "getAddressById").mockImplementation(async (_uid, id) => book[id] ?? null);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test", notificationToken: "token" } as never);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(HUB as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true });
  vi.spyOn(orderRepository, "saveSubscription").mockResolvedValue(undefined);
  vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async () => orders);
  vi.mocked(reviewAddressTransaction).mockReset().mockImplementation(async (_uid, address, saved) => {
    book[address.id] = address;
    orders = orders.map((order) => saved.find(({ id }) => id === order.id) ?? order);
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const place = async (extra: Record<string, unknown> = {}) => {
  const order = await orderService.placeRecurringOrder(UID, payload(extra));
  orders.push(order);
  notifyUser.mockClear();
  return order;
};
const review = (addressId = "home", extra: Record<string, unknown> = {}) => addressService.reviewAddressApproval({
  userId: UID, addressId, isApproved: "approved", orderIds: [], ...extra,
});
const message = () => notifyUser.mock.calls.at(-1)![0];

describe("the approval of the address starts the subscription", () => {
  it("one address: running with the approved price, on the agent's list", async () => {
    await place();
    expect(orders[0]).toMatchObject({ status: "pending", pricingAcceptanceRequired: true, totalPrice: 35 * DAYS });
    const answer = await review();
    expect(orders[0]).toMatchObject({
      status: "in-progress", pricingAcceptanceRequired: false, totalPrice: 30 * DAYS,
      address: { id: "home", isApproved: "approved" },
    });
    expect(orders[0]).not.toHaveProperty("requestedStartDate");
    expect(orders[0].deliveryStatus!["2026-12-18"].morning).toMatchObject({ status: "pending", unitPrice: 30 });
    expect(buildScheduleEntriesForOrder(orders[0])).toHaveLength(DAYS);
    expect(answer.processedOrderIds).toEqual([orders[0].id]);
  });

  it("the price the admin types is used, also above the estimate", async () => {
    await place();
    await review("home", { overrides: [{ productId: "milk", quantityKey: "500 ml", price: 41 }] });
    expect(orders[0]).toMatchObject({ status: "in-progress", totalPrice: 41 * DAYS });
    expect(orders[0].orderItems[0].price).toBe(41);
  });

  it("a bottle order is priced from its bottles", async () => {
    const bottles = (half: number, litre: number) => ({ bottles: { "500": half, "750": 0, "1000": litre } });
    await place({ bottlePlan: { morning: bottles(1, 2), evening: bottles(0, 0) } });
    await review();
    expect(orders[0]).toMatchObject({ status: "in-progress", totalPrice: 150 * DAYS });
    expect(orders[0].deliveryStatus!["2026-12-18"].morning).toMatchObject({ unitPrice: 150, bottles: { "500": 1, "1000": 2 } });
  });

  it.each([["home", "work"], ["work", "home"]])("two addresses: %s alone does not start it, %s then does", async (first, second) => {
    await place({ routineType: "both", eveningAddressId: "work" });
    await review(first);
    expect(orders[0]).toMatchObject({ status: "pending", pricingAcceptanceRequired: true });
    expect(message().body).toBe("Your address is approved. Your subscription starts when your other delivery address is approved too.");
    await review(second);
    expect(orders[0]).toMatchObject({
      status: "in-progress", pricingAcceptanceRequired: false,
      address: { id: "home", isApproved: "approved" }, eveningAddress: { id: "work", isApproved: "approved" },
    });
    expect(buildScheduleEntriesForOrder(orders[0])).toHaveLength(2 * DAYS);
  });

  it("the other address is handed to the transaction, started or not", async () => {
    await place({ routineType: "both", eveningAddressId: "work" });
    await review("home");
    expect(vi.mocked(reviewAddressTransaction).mock.calls[0][4]).toMatchObject([{ id: "work", isApproved: "pending" }]);
    await review("work");
    expect(vi.mocked(reviewAddressTransaction).mock.calls[1][4]).toMatchObject([{ id: "home", isApproved: "approved" }]);
  });

  it("several subscriptions on one address all start", async () => {
    await place();
    await place();
    await review();
    expect(orders.map(({ status }) => status)).toEqual(["in-progress", "in-progress"]);
    expect(notifyUser).toHaveBeenCalledTimes(1);
  });

  it("days that have passed are left out", async () => {
    await place();
    vi.setSystemTime(new Date("2026-12-20T00:30:00Z")); // 06:00 IST: the morning of the 20th is closed
    await review();
    expect(orders[0]).toMatchObject({ status: "in-progress", totalPrice: 30 * 11 });
    expect(orders[0].deliveryStatus!["2026-12-20"].morning?.status).toBe("not_activated");
    expect(message().body).toContain("21 Dec 2026");
  });

  it("an item that is out of stock for now does not stop the start", async () => {
    await place();
    product = { ...milk, isOutOfStock: true } as Product;
    await review();
    expect(orders[0].status).toBe("in-progress");
  });

  it("an older order without the hold mark starts as before", async () => {
    await place();
    delete orders[0].pricingAcceptanceRequired;
    await review();
    expect(orders[0].status).toBe("in-progress");
  });
});

describe("what does not start it", () => {
  it.each([
    ["the item was deleted", "This item or size is no longer available.", () => { product = { ...milk, deletedAt: "2026-12-17T00:00:00.000Z" } as Product; }],
    ["no delivery day is left", "Its delivery days have passed.", () => { vi.setSystemTime(new Date("2027-01-01T04:30:00Z")); }],
  ])("%s: the address is approved, the order stays on hold, customer and admins read why", async (_name, reason, change) => {
    await place();
    change();
    vi.mocked(notificationService.notifyAdmins).mockClear();
    await review();
    expect(book.home.isApproved).toBe("approved");
    expect(orders[0]).toMatchObject({ status: "pending", pricingAcceptanceRequired: true });
    expect(message().body).toBe(`Your address is approved, but your subscription could not start. ${reason} Open it to see what you can do.`);
    expect(notificationService.notifyAdmins).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notificationService.notifyAdmins).mock.calls[0][0]).toMatchObject({
      type: "subscription_not_started", orderId: orders[0].id, body: expect.stringContaining(reason),
    });
  });

  it("the other address was declined: the message asks for another one", async () => {
    await place({ routineType: "both", eveningAddressId: "work" });
    await review("work", { isApproved: "declined" });
    await review("home");
    expect(orders[0]).toMatchObject({ status: "pending", pricingAcceptanceRequired: true });
    expect(message().body).toBe("Your address is approved, but we cannot deliver to the other address of your subscription. Please change it.");
  });

  it("a declined address", async () => {
    await place();
    await review("home", { isApproved: "declined" });
    expect(orders[0]).toMatchObject({ status: "pending", pricingAcceptanceRequired: true });
  });

  it("an approval clicked twice is refused and changes nothing", async () => {
    await place();
    await review();
    const started = orders[0];
    await expect(review()).rejects.toMatchObject({ code: "ALREADY_REVIEWED" });
    expect(orders[0]).toBe(started);
  });
});

describe("the save itself, with a made-up collection", () => {
  const approved = { ...home, isApproved: "approved", updatedAt: "2026-12-17T04:30:00.000Z" } as Address;
  /** `matches`: does the write find the address as it was read? `stored`: the address read again. */
  const save = async (matches: { own?: boolean; other?: boolean }, stored: Partial<Address> | null = null) => {
    const addresses = {
      replaceOne: vi.fn().mockResolvedValue({ matchedCount: matches.own === false ? 0 : 1 }),
      updateOne: vi.fn().mockResolvedValue({ matchedCount: matches.other === false ? 0 : 1 }),
      findOne: vi.fn().mockResolvedValue(stored),
    };
    vi.spyOn(mongodb, "collection").mockResolvedValue(addresses as never);
    vi.spyOn(mongodb, "withTransaction").mockImplementation((work) => work({} as never));
    vi.spyOn(deliveryRepository, "writeScheduleRows").mockResolvedValue(undefined as never);
    const real = await vi.importActual<typeof import("../src/repositories/addressMutationRepository")>("../src/repositories/addressMutationRepository");
    return { addresses, result: real.reviewAddressTransaction(UID, approved, [], home, [work]) };
  };

  it("the other address must be as it was read, and is written to", async () => {
    const { addresses, result } = await save({});
    await result;
    expect(addresses.updateOne.mock.calls[0].slice(0, 2)).toEqual([
      { userId: UID, id: "work", isApproved: "pending", updatedAt: work.updatedAt },
      { $inc: { subscriptionUseVersion: 1 } },
    ]);
  });

  it("the other address changed meanwhile: refused, the admin can repeat it", async () => {
    await expect((await save({ other: false })).result).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
  });

  it("this address changed but is still pending: the same, not \"already reviewed\"", async () => {
    await expect((await save({ own: false }, { isApproved: "pending" })).result).rejects.toMatchObject({ code: "ORDER_CHANGED" });
  });

  it.each([["approved", { isApproved: "approved" }], ["deleted", null]] as const)("this address is %s: already reviewed", async (_name, stored) => {
    await expect((await save({ own: false }, stored)).result).rejects.toMatchObject({ code: "ALREADY_REVIEWED" });
  });
});

describe("the payment of an order that a declined address cancels", () => {
  const declined = { ...home, isApproved: "declined", updatedAt: "2026-12-17T04:30:00.000Z" } as Address;
  const cancelled = (paymentDetails: object | undefined, status = "cancelled") => ({
    id: "one-1", userId: UID, paymentId: "pay-1", isRecurring: false, status, totalPrice: 580, orderItems: [], address: declined, paymentDetails,
  }) as unknown as Order;
  /** Saves the decision and returns what was written to the payments. */
  const save = async (order: Order, found = 1) => {
    const other = { replaceOne: vi.fn().mockResolvedValue({ matchedCount: 1 }) };
    const payments = { updateOne: vi.fn().mockResolvedValue({ matchedCount: found }) };
    const session = {};
    vi.spyOn(mongodb, "collection").mockImplementation((async (name: string) => (name === "payments" ? payments : other)) as never);
    vi.spyOn(mongodb, "withTransaction").mockImplementation((work) => work(session as never));
    vi.spyOn(deliveryRepository, "writeScheduleRows").mockResolvedValue(undefined as never);
    const real = await vi.importActual<typeof import("../src/repositories/addressMutationRepository")>("../src/repositories/addressMutationRepository");
    await real.reviewAddressTransaction(UID, declined, [order], home);
    for (const [, , options] of payments.updateOne.mock.calls) expect(options.session).toBe(session);
    return payments.updateOne.mock.calls.map(([filter, update]) => [filter, update]);
  };
  const at = "2026-12-17T04:30:00.000Z";

  it("is closed in the same transaction; the amount stays", async () => {
    expect(await save(cancelled({ amount: 580, success: false, cancelledAt: at }))).toEqual([
      [{ id: "pay-1", success: { $ne: true } }, { $set: { cancelledAt: at } }],
    ]);
  });

  it("a missing payment record does not stop the decision", async () => {
    await expect(save(cancelled({ amount: 580, success: false, cancelledAt: at }), 0)).resolves.toHaveLength(1);
  });

  it.each([
    ["paid", cancelled({ amount: 580, success: true })],
    ["without a payment yet", cancelled(undefined)],
    ["started by an approval", cancelled({ amount: 580, success: false }, "in-progress")],
  ])("%s: no payment is written", async (_name, order) => {
    expect(await save(order)).toEqual([]);
  });
});

describe("ordering on an address that was approved meanwhile", () => {
  it("starts at once with the approved price, although the app still showed the estimate", async () => {
    book.home = { ...home, isApproved: "approved" };
    await place();
    expect(orders[0]).toMatchObject({ status: "in-progress", pricingAcceptanceRequired: false, totalPrice: 30 * DAYS });
  });

  it("a customer who was shown the approved price still gets PRICE_CHANGED when it is another one", async () => {
    book.home = { ...home, isApproved: "approved" };
    await expect(place({ approvedPricingAccepted: true })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  });
});

describe("the message to the customer", () => {
  it("names the first delivery day and no amount, and is tried again when the push fails", async () => {
    await place();
    await review();
    expect(message()).toMatchObject({
      title: "Address Approved ✅", body: "Your address is approved. Your subscription starts on 18 Dec 2026.",
      type: "address_approval", addressId: "home", orderIds: [orders[0].id], retry: true,
    });
  });

  it("without an order it only says that the address is approved", async () => {
    await review();
    expect(message().body).toBe("Your address has been approved.");
  });

  it("a failed message does not undo the approval", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await place();
    notifyUser.mockRejectedValue(new Error("offline"));
    await expect(review()).resolves.toMatchObject({ processedOrderIds: [orders[0].id] });
    expect(orders[0].status).toBe("in-progress");
  });

  it("the push carries its type and orders, so the app can load them again", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetch);
    await sendExpoNotification("token", { title: "a", body: "b", data: { type: "address_approval", orderIds: ["o"] } });
    expect(JSON.parse(fetch.mock.calls[0][1].body).data).toEqual({ type: "address_approval", orderIds: ["o"] });
    vi.unstubAllGlobals();
  });
});
