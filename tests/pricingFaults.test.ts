import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Order, Product } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { configService } from "../src/services/configService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";
import userRoutes from "../src/routes/userRoutes";
import { addressForSlot, settleAddressRequest } from "../src/utils/subscriptionChange";

const query = vi.hoisted(() => ({ filter: undefined as any }));
vi.mock("../src/config/mongodb", async (original) => ({
  ...(await original<object>()),
  collection: async () => ({ find: (filter: unknown) => {
    query.filter = filter;
    const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] };
    return cursor;
  } }),
}));

// Price and billing faults of the pricing branch (plan v4, part 2). Made-up data.
const UID = "user-1";
const HUB = { latitude: 13.08, longitude: 80.27 };
const home = {
  id: "addr-1", customName: "Home", contactName: "Test", phoneNumber: "9000000000",
  houseNumber: "12", locality: "Test street", city: "Chennai", country: "India", state: "TN",
  postalCode: "600001", addressType: "Home", isDefault: true, isApproved: "approved",
  latitude: "13.08", longitude: "80.27", updatedAt: "2026-12-01T00:00:00.000Z",
} as Address;
const milk = {
  id: "milk", name: "Milk",
  quantities: { "500 ml": { maxDistanceKm: 20, distancePricing: [
    { minKm: 0, maxKm: 5, price: 30 }, { minKm: 5, maxKm: 20, price: 35 },
  ] } },
} as unknown as Product;

const payload = (extra: Record<string, unknown> = {}) => ({
  orderItems: [{ productId: "milk", quantityKey: "500 ml", quantity: "500 ml", price: 30, totalPrice: 420 }],
  totalPrice: 420, recurrenceType: "14days", quantity: "500 ml", routineType: "morning",
  schedule: { startDate: "2026-12-18", frequency: "daily" }, activationDate: null,
  address: { ...home }, paymentDetails: { userId: UID, amount: 420, method: "cod", success: false },
  ...extra,
}) as never;

let current: Order;
let write: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  vi.spyOn(productRepository, "getByIds").mockResolvedValue([milk] as never);
  vi.spyOn(userRepository, "getAddressById").mockResolvedValue({ ...home });
  vi.spyOn(userRepository, "getAddresses").mockResolvedValue([{ ...home }]);
  vi.spyOn(userRepository, "getUserWithAddresses").mockResolvedValue({} as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(HUB as never);
  vi.spyOn(configService, "matchCoverageArea").mockResolvedValue(null as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as never);
  vi.spyOn(orderRepository, "saveOrderAndPayment").mockResolvedValue(undefined as never);
  vi.spyOn(orderRepository, "saveSubscription").mockResolvedValue(undefined);
  vi.spyOn(deliveryRepository, "syncOrderSchedule").mockResolvedValue(undefined as never);
  vi.spyOn(orderRepository, "getById").mockImplementation(async () => current);
  vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async () => [current]);
  write = vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => (current = order));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A running December subscription (14 mornings at 30) with the first two delivered. */
async function running(extra: Record<string, unknown> = {}) {
  current = await orderService.placeRecurringOrder(UID, payload(extra));
  expect(current.status).toBe("in-progress");
  for (const date of ["2026-12-18", "2026-12-19"]) {
    current.deliveryStatus![date].morning!.status = "delivered";
  }
  current.deliveredQuantity = 1000;
  current.deliveredPrice = 60;
}

/** The customer moves the pin of the address in the address book, about 11 km away. */
async function editAddress(updates: Partial<Address> = { houseNumber: "99", latitude: "13.18" }, id = "addr-1") {
  let saved: Order[] = [];
  let address: Address | undefined;
  vi.spyOn(userRepository, "saveAddress").mockImplementation(async (_uid, next, _others, edit) => {
    address = next;
    saved = (edit?.orders ?? []).map(({ after }) => after);
    return next;
  });
  vi.setSystemTime(new Date("2026-12-20T06:00:00Z"));
  await addressService.editAddress(UID, id, updates);
  expect(address).toMatchObject({ ...updates, isApproved: "pending" });
  if (saved[0]) current = saved[0];
  return saved;
}

describe("fault 1: delivered milk is billed", () => {
  it("control: a running subscription is billed in the next month", async () => {
    await running();
    vi.spyOn(orderRepository, "listSubscriptionsDueForBilling").mockResolvedValue({ items: [current], hasMore: false, nextCursor: null });
    await paymentService.finalizeMonthlySubscriptions(20, new Date("2027-01-01T01:00:00+05:30"));
    expect(current).toMatchObject({ status: "delivered", deliveredPrice: 60 });
    expect(current.billingClosedAt).toBeDefined();
  });

  it("an order on hold whose new price was never accepted is billed for what was delivered", async () => {
    await running();
    current = { ...current, status: "pending", pricingAcceptanceRequired: true, activationDate: null };
    vi.spyOn(orderRepository, "listSubscriptionsDueForBilling").mockResolvedValue({ items: [current], hasMore: false, nextCursor: null });
    await paymentService.finalizeMonthlySubscriptions(20, new Date("2027-01-01T01:00:00+05:30"));
    expect(current.deliveredPrice).toBe(60);
    expect(current.billingClosedAt).toBeDefined();
    expect(current).toMatchObject({ status: "delivered", pricingAcceptanceRequired: false });
    // A second run does not bill it again.
    write.mockClear();
    await paymentService.finalizeMonthlySubscriptions(20, new Date("2027-01-01T02:00:00+05:30"));
    expect(write).not.toHaveBeenCalled();
  });

  it("the query for due orders also asks for orders on hold with delivered milk", async () => {
    await orderRepository.listSubscriptionsDueForBilling(Date.parse("2027-01-01T00:00:00+05:30"), 20);
    expect(query.filter).toMatchObject({ billingFromDeliveries: true, billingClosedAt: { $exists: false } });
    expect(query.filter.$or).toEqual([
      { status: { $in: ["in-progress", "delivered", "cancelled"] } },
      { status: "pending", deliveredPrice: { $gt: 0 } },
    ]);
  });

  it("an order on hold without any delivery is not billed", async () => {
    await running();
    for (const day of Object.values(current.deliveryStatus!)) day.morning!.status = "pending";
    current = { ...current, status: "pending", pricingAcceptanceRequired: true, deliveredPrice: 0 };
    vi.spyOn(orderRepository, "listSubscriptionsDueForBilling").mockResolvedValue({ items: [current], hasMore: false, nextCursor: null });
    expect(await paymentService.finalizeMonthlySubscriptions(20, new Date("2027-01-01T01:00:00+05:30"))).toMatchObject({ closed: 0, failed: 0 });
    expect(current.status).toBe("pending");
    expect(current.billingClosedAt).toBeUndefined();
  });
});

describe("fault 2: an address edit does not stop a running subscription", () => {
  it("the order keeps running at the old address and price until the new address is approved", async () => {
    await running();
    await editAddress();
    expect(current.status).toBe("in-progress");
    expect(current.address.houseNumber).toBe("12");
    expect(current.pendingAddressChange?.address).toMatchObject({ id: "addr-1", houseNumber: "99" });
  });

  const decide = (decision: "approved" | "declined", pricing?: Partial<NonNullable<Address["deliveryPricing"]>>) =>
    settleAddressRequest(current, {
      ...current.pendingAddressChange!.address, isApproved: decision,
      ...(pricing ? { deliveryPricing: { distanceKm: 11.1, center: HUB, ...pricing } } : {}),
    }, decision, new Date("2026-12-20T06:00:00Z"))!;
  const price = (order: Order, date: string, slot: "morning" | "evening" = "morning") =>
    order.deliveryStatus![date][slot]!.unitPrice;

  it("approved: open deliveries go to the new address at its distance price, delivered ones keep theirs", async () => {
    await running();
    await editAddress();
    const { outcome, order } = decide("approved");
    expect(outcome).toBe("applied");
    expect(order.address.houseNumber).toBe("99");
    expect(order).not.toHaveProperty("pendingAddressChange");
    expect(price(order, "2026-12-19")).toBe(30);
    expect(price(order, "2026-12-25")).toBe(35);
    expect(order.previousAddresses![0].address.houseNumber).toBe("12");
  });

  it("declined: address, price and deliveries stay", async () => {
    await running();
    await editAddress();
    const { outcome, order } = decide("declined");
    expect(outcome).toBe("declined");
    expect(order).toMatchObject({ status: "in-progress", address: { houseNumber: "12" } });
    expect(price(order, "2026-12-25")).toBe(30);
  });

  it("only the house number changed: the price stays, unless the admin types one", async () => {
    await running();
    await editAddress({ houseNumber: "99" });
    expect(price(decide("approved").order, "2026-12-25")).toBe(30);
    const typed = decide("approved", { overrides: [{ productId: "milk", quantityKey: "500 ml", price: 33 }] }).order;
    expect(price(typed, "2026-12-25")).toBe(33);
    expect(typed.orderItems[0].price).toBe(33);
    expect(typed.orderItems[0]).not.toHaveProperty("basePrice");
    // A price for another product changes nothing here.
    expect(price(decide("approved", { overrides: [{ productId: "ghee", quantityKey: "500 ml", price: 99 }] }).order, "2026-12-25")).toBe(30);
  });

  it("a price typed per litre counts too", async () => {
    await running();
    await editAddress();
    const { order } = decide("approved", {
      litrePrices: [{ productId: "milk", price: 64 }],
      approvedPrices: [{ productId: "milk", quantityKey: "500 ml", price: 32 }],
    });
    expect(price(order, "2026-12-25")).toBe(32);
  });

  it("the separate evening address: only evening deliveries change", async () => {
    await running();
    const evening = { ...home, id: "addr-2", customName: "Work", houseNumber: "50" };
    current.eveningAddress = evening;
    current.eveningPricingSnapshot = structuredClone(current.pricingSnapshot);
    for (const [date, day] of Object.entries(current.deliveryStatus!)) {
      day.evening = { ...structuredClone(day.morning!) };
      current.deliveryDates![date].evening = 500;
    }
    vi.mocked(userRepository.getAddressById).mockResolvedValue(evening);
    await editAddress({ houseNumber: "51", latitude: "13.18" }, "addr-2");
    expect(current).toMatchObject({ status: "in-progress", eveningAddress: { houseNumber: "50" }, pendingAddressChange: { slot: "evening" } });
    const { order } = decide("approved");
    expect(order.address.houseNumber).toBe("12");
    expect(order.eveningAddress!.houseNumber).toBe("51");
    expect(order.orderItems[0].price).toBe(30);
    expect([price(order, "2026-12-25"), price(order, "2026-12-25", "evening")]).toEqual([30, 35]);
    // The past evening still shows the old evening address, the past morning its own.
    expect(addressForSlot(order, "2026-12-18", "evening").houseNumber).toBe("50");
    expect(addressForSlot(order, "2026-12-18", "morning").houseNumber).toBe("12");
  });

  /** The next edit of the address in the book, which waits for approval now. */
  const editAgain = async (updates: Partial<Address>) => {
    const waiting = current.pendingAddressChange!.address;
    vi.mocked(userRepository.getAddressById).mockResolvedValue(waiting);
    return editAddress(updates);
  };

  it("the pin can be corrected while the request waits; back to the old place takes the request back", async () => {
    await running();
    await editAddress();
    await editAgain({ latitude: "13.16" });
    expect(current.pendingAddressChange!.address.latitude).toBe("13.16");
    await editAgain({ latitude: home.latitude, houseNumber: "12" });
    expect(current).not.toHaveProperty("pendingAddressChange");
    expect(current).toMatchObject({ status: "in-progress", address: { houseNumber: "12" } });
  });

  it("customer and admins get a message that the new address waits", async () => {
    await running();
    await editAddress();
    expect(notificationService.notifyUser).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Address change requested" }));
    expect(notificationService.notifyAdmins).toHaveBeenLastCalledWith(expect.objectContaining({ orderId: current.id }));
  });

  it("an out-of-stock product does not block the edit; the price stays", async () => {
    await running();
    vi.mocked(productRepository.getByIds).mockResolvedValue([{ ...milk, isOutOfStock: true }] as never);
    await editAddress();
    expect(current.pendingAddressChange).toMatchObject({ price: 30, address: { houseNumber: "99" } });
    expect(price(decide("approved").order, "2026-12-25")).toBe(30);
  });

  it("an ended or paid subscription does not block the edit and stays as it is", async () => {
    await running();
    const ended = structuredClone(current);
    for (const day of Object.values(ended.deliveryStatus!)) day.morning!.status = "delivered";
    ended.pendingAddressChange = { address: { ...home, id: "addr-9" }, price: 30, requestedAt: "", requestedBy: UID, requestedByRole: "customer" };
    const paid = { ...structuredClone(current), id: "order-2", paymentDetails: { success: true } as never };
    vi.mocked(orderRepository.listAllByUser).mockResolvedValue([ended, paid]);
    expect(await editAddress({ latitude: "14.08" })).toEqual([]);
  });

  it("morning and evening at the same saved address change together", async () => {
    await running();
    current.eveningAddress = { ...home };
    current.eveningPricingSnapshot = structuredClone(current.pricingSnapshot);
    for (const [date, day] of Object.entries(current.deliveryStatus!)) {
      day.evening = structuredClone(day.morning!);
      current.deliveryDates![date].evening = 500;
    }
    await editAddress();
    const { order } = decide("approved");
    expect([price(order, "2026-12-25"), price(order, "2026-12-25", "evening")]).toEqual([35, 35]);
    expect(addressForSlot(order, "2026-12-25", "evening").houseNumber).toBe("99");
    expect(addressForSlot(order, "2026-12-18", "evening").houseNumber).toBe("12");
  });

  it("an old entry without a time of day counts only for the morning", async () => {
    await running();
    current.eveningAddress = { ...home, id: "addr-2", houseNumber: "50" };
    current.previousAddresses = [{ address: { ...home, houseNumber: "1" }, replacedAt: "2026-12-19T06:00:00.000Z", price: 30 }];
    expect(addressForSlot(current, "2026-12-18", "morning").houseNumber).toBe("1");
    expect(addressForSlot(current, "2026-12-18", "evening").houseNumber).toBe("50");
  });

  it("two subscriptions on one address both wait; an order that never started stays on hold", async () => {
    await running();
    const second = { ...structuredClone(current), id: "order-2" };
    const held = { ...structuredClone(current), id: "order-3", status: "pending" as const, pricingAcceptanceRequired: true };
    vi.mocked(orderRepository.listAllByUser).mockResolvedValue([current, second, held]);
    const saved = await editAddress();
    expect(saved.map(({ id, status }) => [id, status])).toEqual([[current.id, "in-progress"], ["order-2", "in-progress"], ["order-3", "pending"]]);
    expect(saved.slice(0, 2).every((order) => order.pendingAddressChange)).toBe(true);
  });

  it("refused, with nothing saved: another address is waiting already, or the place is too far", async () => {
    await running();
    await expect(editAddress({ latitude: "14.08" })).rejects.toMatchObject({ code: "ADDRESS_TOO_FAR" });
    current.pendingAddressChange = { address: { ...home, id: "addr-9" }, price: 30, requestedAt: "", requestedBy: UID, requestedByRole: "customer" };
    await expect(editAddress()).rejects.toMatchObject({ code: "ADDRESS_IN_USE" });
    expect(userRepository.saveAddress).not.toHaveBeenCalled();
  });

  it("the admin's list offers a price for the waiting address", async () => {
    await running();
    await editAddress();
    vi.spyOn(orderRepository, "listByStatus").mockImplementation(async (status) => status === "in-progress" ? [current] : []);
    const [listed] = await orderService.listPendingApprovals();
    // 18 to 31 December are 14 mornings; the 18th, 19th and 20th are over.
    expect(listed).toMatchObject({ id: current.id, adminPricingSuggestion: { unitPrice: 35, deliveries: 11 } });
  });

  it("the price the admin typed at the approval is the price of the open deliveries", async () => {
    await running();
    const target: Address = { ...home, id: "addr-2", houseNumber: "99", latitude: "13.18", isApproved: "pending" };
    current.pendingAddressChange = {
      address: target, price: 35, requestedAt: "2026-12-20T06:00:00.000Z", requestedBy: UID, requestedByRole: "customer",
      pricingSnapshot: { ...current.pricingSnapshot!, quantityPrices: { "500 ml": 35 } },
    };
    const approved: Address = { ...target, isApproved: "approved", deliveryPricing: {
      distanceKm: 11.1, center: HUB, overrides: [{ productId: "milk", quantityKey: "500 ml", price: 33 }],
    } };
    const settled = settleAddressRequest(current, approved, "approved", new Date("2026-12-20T06:00:00Z"))!;
    expect(settled.outcome).toBe("applied");
    expect(settled.order.deliveryStatus!["2026-12-18"].morning!.unitPrice).toBe(30);
    expect(settled.order.deliveryStatus!["2026-12-25"].morning!.unitPrice).toBe(33);
  });
});

describe("fault 3: the estimate is not lower than the later price", () => {
  it("an address that is not approved yet is estimated at the highest price", async () => {
    vi.spyOn(userRepository, "getAddressById").mockResolvedValue({ ...home, isApproved: "pending" });
    const held = await orderService.placeRecurringOrder(UID, payload());
    expect(held.status).toBe("pending");
    expect(held.orderItems[0].price).toBe(35);
  });
});

describe("fault 5 is not real: a subscription always ends with its month", () => {
  it("control: with a schedule the period ends with its month, so the next month bills it", async () => {
    await running();
    vi.setSystemTime(new Date("2026-12-20T06:00:00Z"));
    await orderService.cancelOrderCompletely({ orderId: current.id, requesterUid: UID, requesterRole: "user" as never });
    expect(current.status).toBe("cancelled");
    expect(current.endDate!).toBeLessThan(Date.parse("2027-01-01T00:00:00+05:30"));
  });
});

describe("fault 6: a price of 0 is refused", () => {
  it.each([
    ["33 in overrides: accepted", "overrides", 33, true], ["-1 in overrides", "overrides", -1, false],
    ["0 in overrides", "overrides", 0, false], ["0 in litrePrices", "litrePrices", 0, false],
  ] as const)("the approval route: %s", async (_name, field, price, accepted) => {
      const entry = { productId: "milk", quantityKey: "500 ml", price };
      const layer = (userRoutes as any).stack.find((l: any) =>
        l.route?.path === "/:userId/addresses/:addressId/approval" && l.route.methods.post);
      const validateBody = layer.route.stack.at(-2).handle;
      const next = vi.fn();
      const run = async () => validateBody({ body: { isApproved: "approved", orderIds: [], [field]: [entry] }, params: {}, query: {} }, {}, next);
      let error: unknown;
      try { await run(); error = next.mock.calls[0]?.[0]; } catch (caught) { error = caught; }
      expect(error === undefined).toBe(accepted);
    });
});
