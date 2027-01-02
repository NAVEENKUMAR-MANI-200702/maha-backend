import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orderController } from "../src/controllers/orderController";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { orderService } from "../src/services/orderService";

// Why a subscription is on hold (plan v6, part 3). Made-up data.
const HUB = { latitude: 13.08, longitude: 80.27 };
const address = (id: string, isApproved = "approved") => ({
  id, isApproved, latitude: "13.08", longitude: "80.27", houseNumber: "1", locality: "Test", city: "Chennai",
  deliveryPricing: { distanceKm: 0, center: HUB },
});
let saved: Record<string, ReturnType<typeof address>>;
const slot = () => ({ status: "pending", quantity: 500, quantityKey: "500 ml", unitPrice: 35 });
const held = (extra: object = {}) => ({
  id: "held", userId: "u", isRecurring: true, status: "pending", pricingAcceptanceRequired: true, routineType: "morning",
  address: address("home", "pending"), durationDays: 4, totalPrice: 70, activationDate: null,
  orderItems: [{ productId: "milk", quantity: "500 ml", quantityKey: "500 ml", price: 35, totalPrice: 70 }],
  deliveryDates: { "2026-12-29": { morning: 500 }, "2026-12-28": { morning: 500 } },
  deliveryStatus: { "2026-12-29": { morning: slot() }, "2026-12-28": { morning: slot() } },
  ...extra,
}) as never;
const list = async (...orders: unknown[]) => {
  vi.spyOn(orderRepository, "listByUserPaginated").mockResolvedValue({ items: orders, nextCursor: "next" } as never);
  return orderService.listMyOrders("u");
};
const holdOf = async (order: unknown) => (await list(order)).items[0].hold;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T04:00:00Z"));
  saved = { home: address("home"), work: address("work") };
  vi.spyOn(userRepository, "getAddressById").mockImplementation(async (_uid, id) => (saved[id] ?? null) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("why a subscription is on hold", () => {
  it("the saved address counts, not the old copy in the order", async () => {
    expect(await holdOf(held())).toEqual({ state: "accept" });
    saved.home.isApproved = "pending";
    expect(await holdOf(held())).toEqual({ state: "waiting" });
  });

  it("two addresses: declined wins over waiting, waiting over accept", async () => {
    const both = () => held({ eveningAddress: address("work", "pending") });
    expect(await holdOf(both())).toEqual({ state: "accept" });
    saved.work.isApproved = "pending";
    expect(await holdOf(both())).toEqual({ state: "waiting" });
    saved.home.isApproved = "declined";
    expect(await holdOf(both())).toEqual({ state: "declined", addressId: "home" });
  });

  it("a missing address counts as waiting", async () => {
    saved = {};
    expect(await holdOf(held())).toEqual({ state: "waiting" });
  });

  it("ended when every cut-off has passed, one minute before it is still open", async () => {
    vi.setSystemTime(new Date("2026-12-29T04:59:00+05:30"));
    expect(await holdOf(held())).toEqual({ state: "accept" });
    vi.setSystemTime(new Date("2026-12-29T05:00:00+05:30"));
    expect(await holdOf(held())).toEqual({ state: "ended" });
  });

  it("evening: open until 15:30; skipped days alone do not keep it open", async () => {
    const evening = held({ deliveryStatus: { "2026-12-28": { morning: { ...slot(), status: "skipped" }, evening: slot() },
      "2026-12-29": { morning: { ...slot(), status: "skipped" } } } });
    vi.setSystemTime(new Date("2026-12-28T15:29:00+05:30"));
    expect(await holdOf(evening)).toEqual({ state: "accept" });
    vi.setSystemTime(new Date("2026-12-28T15:30:00+05:30"));
    expect(await holdOf(evening)).toEqual({ state: "ended" });
  });

  it("other orders stay as they are; an address is read once; the page mark stays", async () => {
    const running = held({ id: "running", status: "in-progress", pricingAcceptanceRequired: false });
    const once = held({ id: "once", isRecurring: false, pricingAcceptanceRequired: undefined });
    const page = await list(running, once, held(), held({ id: "held-2" }));
    expect(page.nextCursor).toBe("next");
    expect(page.items.slice(0, 2)).toEqual([running, once]);
    expect(page.items.slice(2).map((order) => order.hold?.state)).toEqual(["accept", "accept"]);
    expect(userRepository.getAddressById).toHaveBeenCalledTimes(1);
  });

  it("one order and the admin's list for a customer say it too", async () => {
    vi.spyOn(orderRepository, "getById").mockResolvedValue(held());
    vi.spyOn(orderRepository, "listAllByUser").mockResolvedValue([held()]);
    expect((await orderService.getOrderById("held", "admin-1", "admin")).hold).toEqual({ state: "accept" });
    expect((await orderService.listAllOrdersForUser("u"))[0].hold).toEqual({ state: "accept" });
    await expect(orderService.getOrderById("held", "someone", "user")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

it("the price answer names the first delivery that can still come; accepting stores no reason", async () => {
  vi.setSystemTime(new Date("2026-12-28T06:00:00+05:30")); // the morning of the 28th is closed
  vi.spyOn(orderRepository, "getById").mockResolvedValue(held());
  vi.spyOn(productRepository, "getByIds").mockResolvedValue([{ id: "milk", name: "Milk", quantities: {
    "500 ml": { maxDistanceKm: 20, distancePricing: [{ minKm: 0, maxKm: 20, price: 30 }] },
  } }] as never);
  const json = vi.fn();
  await orderController.quoteHeldSubscription({ auth: { uid: "u" }, params: { orderId: "held" } } as never,
    { json } as never, (error: unknown) => { throw error; });
  const { data } = json.mock.calls[0][0];
  expect(data).toMatchObject({ ready: true, firstDelivery: { date: "2026-12-29", slot: "morning" },
    breakdown: { morning: { "500 ml": { unitPrice: 30, deliveries: 1 } } } });
  const save = vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => order);
  await orderService.acceptSubscriptionPricing("u", "held", data.quote);
  expect(save.mock.calls[0][0]).not.toHaveProperty("hold");
});
