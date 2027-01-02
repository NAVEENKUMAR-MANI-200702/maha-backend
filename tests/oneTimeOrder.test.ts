import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Order, Product } from "../src/models/domain";
import { reviewAddressTransaction } from "../src/repositories/addressMutationRepository";
import { configRepository } from "../src/repositories/configRepository";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { routeRepository } from "../src/repositories/routeRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { deliveryService } from "../src/services/deliveryService";
import { notificationService } from "../src/services/notificationService";
import { changeOneTimeOrder } from "../src/services/oneTimeOrder";
import { orderService } from "../src/services/orderService";
import { getScheduledOrdersForDateSlot, routeService } from "../src/services/routeService";

vi.mock("../src/repositories/addressMutationRepository", () => ({ reviewAddressTransaction: vi.fn() }));

// Paneer and ghee, delivered once with the milk. Made-up data. "Now" is 17 Dec 2026, 10:00 IST:
// the morning of the 17th is closed (5:00 AM), its evening is open (until 3:30 PM).
const UID = "user-1";
const ADMIN = { requesterUid: "admin-1", requesterRole: "admin" as const };
const CUSTOMER = { requesterUid: UID, requesterRole: "user" as const };
const TODAY = "2026-12-17";
const TOMORROW = "2026-12-18";
const ist = (text: string) => vi.setSystemTime(new Date(`${text}+05:30`));
const home = {
  id: "home", customName: "Home", contactName: "Test", phoneNumber: "9000000000",
  houseNumber: "12", locality: "Test street", city: "Chennai", country: "India", state: "TN",
  postalCode: "600001", addressType: "Home", isDefault: true, isApproved: "approved",
  latitude: "13.08", longitude: "80.27", updatedAt: "2026-12-01T00:00:00.000Z",
} as Address;
const size = (price: number) => ({ maxDistanceKm: 20, distancePricing: [{ minKm: 0, maxKm: 20, price }] });
const product = (id: string, name: string, key: string, price: number) =>
  ({ id, name, isRecurringOrder: false, quantities: { [key]: size(price) } }) as unknown as Product;
const paneer = { productId: "paneer", quantityKey: "200 g" };
const ghee = { productId: "ghee", quantityKey: "500 ml" };

const payload = (extra: Record<string, unknown> = {}) => ({
  orderItems: [
    { ...paneer, quantity: 2, price: 90, totalPrice: 180 },
    { ...ghee, quantity: 1, price: 400, totalPrice: 400 },
  ],
  totalPrice: 580, activationDate: null, address: { ...home }, routineType: "evening",
  paymentDetails: { userId: UID, amount: 580, method: "cod", success: false },
  ...extra,
}) as never;

let address: Address;
let products: Product[];
let order: Order;
let payment: { amount: number; cancelledAt?: string };
let rows: Map<string, any>;
let notifyUser: any;
let notifyAdmins: any;

const writeRows = (before: Order | undefined, after: Order) => {
  for (const write of deliveryRepository.buildScheduleRowWrites(before, after) as any[]) {
    const { filter, replacement } = write.replaceOne ?? write.deleteOne;
    if (replacement) rows.set(`${filter.date}|${filter.slot}`, replacement);
    else rows.delete(`${filter.date}|${filter.slot}`);
  }
};
const save = (next: Order, previous?: Order) => {
  writeRows(previous, next);
  order = structuredClone({ ...next, revision: (previous?.revision ?? 0) + 1 });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  ist("2026-12-17T10:00:00");
  address = { ...home };
  products = [product("paneer", "Paneer", "200 g", 90), product("ghee", "Ghee", "500 ml", 400)];
  rows = new Map();
  vi.spyOn(productRepository, "getByIds").mockImplementation(async (ids) => products.filter(({ id }) => ids.includes(id)));
  vi.spyOn(productRepository, "listAll").mockImplementation(async () => products);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 13.08, longitude: 80.27 } as never);
  vi.spyOn(userRepository, "getAddressById").mockImplementation(async () => address);
  vi.spyOn(userRepository, "getAddressesByUserIds").mockResolvedValue([]);
  vi.spyOn(userRepository, "listDeliveryAgents").mockResolvedValue([]);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test", notificationToken: "token" } as never);
  vi.spyOn(routeRepository, "listRoutes").mockResolvedValue([]);
  vi.spyOn(routeRepository, "listActiveAssignmentsForDate").mockResolvedValue([]);
  notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true });
  notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(orderRepository, "getById").mockImplementation(async () => structuredClone(order));
  vi.spyOn(orderRepository, "getByIds").mockImplementation(async () => [structuredClone(order)]);
  vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async () => [structuredClone(order)]);
  vi.spyOn(orderRepository, "saveOrderAndPayment").mockImplementation(async (next, paid) => {
    payment = { amount: paid.amount };
    save(next);
  });
  vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (next, options) => { save(next, options?.previous); return next; });
  vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockImplementation(async (next, _id, amount, cancelledAt, options) => {
    payment = { amount, ...(cancelledAt ? { cancelledAt } : {}) };
    save(next, options?.previous);
  });
  vi.mocked(reviewAddressTransaction).mockReset().mockImplementation(async (_uid, saved, [next]) => {
    address = saved;
    if (next) save(next);
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const place = async (extra: Record<string, unknown> = {}) => {
  await orderService.placeOneTimeOrder(UID, payload(extra));
  notifyUser.mockClear();
  notifyAdmins.mockClear();
  return order;
};
const change = (extra: Record<string, unknown> = {}, who: object = CUSTOMER) => changeOneTimeOrder({
  orderId: "x", ...CUSTOMER, routineType: "evening",
  items: [{ ...paneer, quantity: 2 }, { ...ghee, quantity: 1 }], ...who, ...extra,
} as never);
const cancel = (who = CUSTOMER as { requesterUid: string; requesterRole: "user" | "admin" }) =>
  orderService.cancelOrderCompletely({ orderId: "x", ...who });
const agent = (outcome: "delivered" | "skipped", date = TODAY) => deliveryService.updateDeliveryBatch({
  orderIds: [order.id], date, slot: "evening", outcome, agentId: "agent", agentName: "Agent",
});

describe("placing", () => {
  it.each([
    ["evening", "2026-12-17T10:00:00", TODAY],
    ["evening", "2026-12-17T15:29:59", TODAY],
    ["evening", "2026-12-17T15:30:00", TOMORROW],
    ["morning", "2026-12-17T04:59:59", TODAY],
    ["morning", "2026-12-17T05:00:00", TOMORROW],
    ["morning", "2026-12-31T10:00:00", "2027-01-01"],
  ] as const)("%s at %s: delivered on %s, one row for the agent", async (routineType, now, day) => {
    ist(now);
    await place({ routineType });
    expect(order).toMatchObject({
      status: "in-progress", isRecurring: false, routineType,
      activationDate: Date.parse(`${day}T00:00:00+05:30`),
      deliveryDates: { [day]: { [routineType]: 3 } },
    });
    expect([...rows.keys()]).toEqual([`${day}|${routineType}`]);
    expect([...rows.values()][0]).toMatchObject({ slotStatus: "pending", orderStatus: "in-progress", addressIsApproved: "approved" });
  });

  it("the day the customer saw has closed meanwhile: refused with the new day", async () => {
    ist("2026-12-17T15:30:00");
    await expect(orderService.placeOneTimeOrder(UID, payload({ deliveryDate: TODAY }))).rejects.toMatchObject({
      statusCode: 409, code: "DELIVERY_DAY_CHANGED", details: { deliveryDate: TOMORROW },
    });
    expect(orderRepository.saveOrderAndPayment).not.toHaveBeenCalled();
    await place({ deliveryDate: TOMORROW });
    expect([...rows.keys()]).toEqual([`${TOMORROW}|evening`]);
  });

  it("an address that is not approved yet: the time is kept, the approval sets the day", async () => {
    address = { ...home, isApproved: "pending" };
    await place({ routineType: "morning" });
    expect(order).toMatchObject({ status: "pending", routineType: "morning", activationDate: null });
    expect(order.deliveryDates).toBeUndefined();
    expect(rows.size).toBe(0);
    ist("2026-12-20T08:00:00");
    await addressService.reviewAddressApproval({ userId: UID, addressId: "home", isApproved: "approved", orderIds: [] });
    expect(order.status).toBe("in-progress");
    expect([...rows.keys()]).toEqual(["2026-12-21|morning"]);
    expect(notifyUser.mock.calls.at(-1)![0].body).toContain("21 Dec 2026");
  });

  const decide = (isApproved: "approved" | "declined") =>
    addressService.reviewAddressApproval({ userId: UID, addressId: "home", isApproved, orderIds: [] });

  it("the address is declined: cancelled, and nobody owes it any more", async () => {
    address = { ...home, isApproved: "pending" };
    await place();
    await decide("declined");
    expect(order).toMatchObject({ status: "cancelled", totalPrice: 580, paymentDetails: { amount: 580, success: false } });
    expect(order.paymentDetails!.cancelledAt).toBe(order.cancelledAt);
  });

  it("the address is declined, but the order is paid: the payment stays", async () => {
    address = { ...home, isApproved: "pending" };
    await place();
    order.paymentDetails = { ...order.paymentDetails!, success: true };
    await decide("declined");
    expect(order.status).toBe("cancelled");
    expect(order.paymentDetails).not.toHaveProperty("cancelledAt");
  });

  it("the address is declined, but something was delivered: that is still owed", async () => {
    address = { ...home, isApproved: "pending" };
    await place();
    order.deliveredPrice = 180;
    await decide("declined");
    expect(order.paymentDetails).not.toHaveProperty("cancelledAt");
  });

  it("the address is approved: the payment stays open", async () => {
    address = { ...home, isApproved: "pending" };
    await place();
    await decide("approved");
    expect(order.paymentDetails).not.toHaveProperty("cancelledAt");
  });

  it("an older app sends no time: accepted as before, without a day and without a row", async () => {
    await place({ routineType: undefined });
    expect(order.status).toBe("in-progress");
    expect(order).not.toHaveProperty("routineType");
    expect(order).not.toHaveProperty("deliveryDates");
    expect(rows.size).toBe(0);
  });
});

describe("the agent", () => {
  it("delivered: the whole order is due, not only its first product", async () => {
    await place();
    await agent("delivered");
    expect(order).toMatchObject({ status: "delivered", deliveredPrice: 580 });
    expect(rows.get(`${TODAY}|evening`)).toMatchObject({ slotStatus: "delivered" });
  });

  it("skipped: not delivered, nothing due; restored it can be delivered", async () => {
    await place();
    await agent("skipped");
    expect(order).toMatchObject({ status: "in-progress", deliveredPrice: 0, totalPrice: 580 });
    await deliveryService.restoreDeliveryBatch({ orderIds: [order.id], date: TODAY, slot: "evening" });
    await agent("delivered");
    expect(order).toMatchObject({ status: "delivered", deliveredPrice: 580 });
  });

  it("undo of a delivery: open again, nothing due", async () => {
    await place();
    await agent("delivered");
    await deliveryService.undoDeliveredBatch({ orderIds: [order.id], date: TODAY, slot: "evening" });
    expect(order).toMatchObject({ status: "in-progress", deliveredPrice: 0, completedAt: null });
  });

  it("Mark As Delivered by an admin: the order's own day and time, whatever is sent", async () => {
    await place({ routineType: "morning" });
    await orderService.markAsDelivered({ orderId: "x", delivererId: "admin-1", routineType: "both", dateString: TODAY });
    expect(order).toMatchObject({ status: "delivered", deliveredPrice: 580 });
    expect(Object.keys(order.deliveryStatus!)).toEqual([TOMORROW]);
    expect(Object.keys(order.deliveryStatus![TOMORROW])).toEqual(["morning"]);
    expect([...rows.keys()]).toEqual([`${TOMORROW}|morning`]);
  });

  it("packing counts every product and piece", async () => {
    await place();
    vi.spyOn(deliveryRepository, "listByDateAndSlot").mockImplementation(async () => [...rows.values()]);
    const packing = await deliveryService.getPackingSummary(TODAY, "evening");
    expect(packing.totals.orders).toBe(1);
    expect(packing.byProduct).toEqual(expect.arrayContaining([
      expect.objectContaining({ productId: "paneer", unit: "unit", totalQuantity: 2, packetCount: 2, bySize: [{ quantityKey: "200 g", count: 2 }] }),
      expect.objectContaining({ productId: "ghee", unit: "unit", totalQuantity: 1, packetCount: 1, bySize: [{ quantityKey: "500 ml", count: 1 }] }),
    ]));
  });
});

describe("the route lists", () => {
  const onRoute = async (date: string, slot: "morning" | "evening") => {
    vi.spyOn(orderRepository, "listAll").mockImplementation(async () => [structuredClone(order)]);
    vi.spyOn(deliveryRepository, "listByDateAndSlot").mockImplementation(async (d, s) => [...rows.values()].filter((row) => row.date === d && row.slot === s));
    return (await getScheduledOrdersForDateSlot(date, slot)).length;
  };
  it("an evening order is in the evening, once, and not in the morning", async () => {
    await place();
    expect(await onRoute(TODAY, "evening")).toBe(1);
    expect(await onRoute(TODAY, "morning")).toBe(0);
  });

  it("the route page shows what the agent did with it", async () => {
    await place();
    await onRoute(TODAY, "evening");
    vi.spyOn(routeRepository, "getRouteById").mockResolvedValue({ id: "route-1", name: "Route", code: "R1", assignedAgentId: null } as never);
    vi.spyOn(routeRepository, "listApprovedAddresses").mockResolvedValue([{ ...home, userId: UID, routeId: "route-1" }] as never);
    vi.spyOn(routeRepository, "listGroups").mockResolvedValue([]);
    vi.spyOn(routeRepository, "getDispatchByKey").mockResolvedValue(null as never);
    vi.spyOn(userRepository, "listAllUsers").mockResolvedValue([{ uid: UID, name: "Test" }] as never);
    const statuses = async () => {
      const page = JSON.stringify(await routeService.getManifest({ routeId: "route-1", date: TODAY }));
      return [...page.matchAll(/"status":"(pending|skipped|delivered)"/g)].map((match) => match[1]);
    };
    expect(await statuses()).toEqual(["pending", "pending"]);
    await agent("skipped");
    expect(await statuses()).toEqual(["skipped", "skipped"]);
  });

  it("an older order with a date and no time stays in the morning", async () => {
    await place({ routineType: undefined, activationDate: Date.parse(`${TOMORROW}T00:00:00+05:30`) });
    expect(await onRoute(TOMORROW, "morning")).toBe(1);
    expect(await onRoute(TOMORROW, "evening")).toBe(0);
  });
});

describe("changing", () => {
  it("another number: order, payment and agent row go together, at the price of the order", async () => {
    await place();
    products[0] = product("paneer", "Paneer", "200 g", 120);
    await change({ items: [{ ...paneer, quantity: 3 }, { ...ghee, quantity: 1 }] });
    expect(order.totalPrice).toBe(670);
    expect(order.orderItems[0]).toMatchObject({ quantity: 3, price: 90, totalPrice: 270 });
    expect(order.paymentDetails?.amount).toBe(670);
    expect(payment).toEqual({ amount: 670 });
    expect(rows.get(`${TODAY}|evening`)).toMatchObject({ quantity: 4, slotStatus: "pending" });
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("an item left out is removed", async () => {
    await place();
    await change({ items: [{ ...ghee, quantity: 1 }] });
    expect(order.orderItems.map(({ productId }) => productId)).toEqual(["ghee"]);
    expect(payment.amount).toBe(400);
  });

  it("another time: the next possible day for it, and only one row", async () => {
    await place();
    await change({ routineType: "morning", deliveryDate: TOMORROW });
    expect(order).toMatchObject({ routineType: "morning", deliveryDates: { [TOMORROW]: { morning: 3 } } });
    expect([...rows.keys()]).toEqual([`${TOMORROW}|morning`]);
  });

  it("another time whose day has closed meanwhile: refused with the new day", async () => {
    await place();
    await expect(change({ routineType: "morning", deliveryDate: TODAY })).rejects.toMatchObject({
      code: "DELIVERY_DAY_CHANGED", details: { deliveryDate: TOMORROW },
    });
  });

  it("sent twice: saved and told once", async () => {
    await place();
    const twice = { revision: order.revision, items: [{ ...paneer, quantity: 1 }] };
    await change(twice);
    await change(twice);
    expect(orderRepository.saveOrderWithPaymentAmount).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("the order was changed meanwhile: refused", async () => {
    await place();
    const { revision } = order;
    await change({ items: [{ ...paneer, quantity: 1 }] });
    await expect(change({ revision, items: [{ ...paneer, quantity: 5 }] })).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    expect(order.orderItems[0].quantity).toBe(1);
  });

  it("an order never changed before: the second phone, which still shows the old one, is refused", async () => {
    await place();
    delete order.revision;
    await change({ revision: 0, items: [{ ...paneer, quantity: 1 }] });
    await expect(change({ revision: 0, items: [{ ...paneer, quantity: 5 }] })).rejects.toMatchObject({ code: "ORDER_CHANGED" });
    expect(order.orderItems[0].quantity).toBe(1);
  });

  it("the answer carries the saved number, so the customer can change it again at once", async () => {
    await place();
    const first = await change({ revision: order.revision, items: [{ ...paneer, quantity: 1 }] });
    expect(first.revision).toBe(order.revision);
    await change({ revision: first.revision, items: [{ ...paneer, quantity: 3 }] });
    expect(order.orderItems[0].quantity).toBe(3);
  });

  it("open at 15:29:59, closed at 15:30:00, also for a change to the morning", async () => {
    await place();
    ist("2026-12-17T15:29:59");
    await change({ items: [{ ...paneer, quantity: 1 }] });
    ist("2026-12-17T15:30:00");
    await expect(change()).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
    await expect(change({ routineType: "morning" })).rejects.toMatchObject({ code: "SLOT_LOCKED" });
  });

  it("while the address waits it can always be changed and has no day", async () => {
    address = { ...home, isApproved: "pending" };
    await place();
    ist("2026-12-19T20:00:00");
    await change({ routineType: "morning", items: [{ ...paneer, quantity: 1 }] });
    expect(order).toMatchObject({ status: "pending", routineType: "morning", totalPrice: 90 });
    expect(rows.size).toBe(0);
  });

  it("an item it does not have, twice the same, or none", async () => {
    await place();
    for (const items of [[{ productId: "curd", quantityKey: "1 kg", quantity: 1 }], [{ ...paneer, quantity: 1 }, { ...paneer, quantity: 2 }], []]) {
      await expect(change({ items })).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ITEMS" });
    }
  });

  it("more of a product that is sold out or gone is refused; fewer is fine", async () => {
    await place();
    products[0] = { ...products[0], isOutOfStock: true };
    await expect(change({ items: [{ ...paneer, quantity: 3 }] })).rejects.toMatchObject({ statusCode: 409, code: "PRODUCT_UNAVAILABLE" });
    products.splice(0, 1);
    await expect(change({ items: [{ ...paneer, quantity: 3 }] })).rejects.toMatchObject({ code: "PRODUCT_UNAVAILABLE" });
    await change({ items: [{ ...paneer, quantity: 1 }] });
    expect(order.totalPrice).toBe(90);
  });

  it.each([
    ["paid", () => { order.paymentDetails!.success = true; }, "ORDER_PAID"],
    ["delivered", () => { order.status = "delivered"; }, "ORDER_CLOSED"],
    ["cancelled", () => { order.status = "cancelled"; }, "ORDER_CLOSED"],
    ["an older order without a time", () => { delete order.routineType; }, "ORDER_CLOSED"],
    ["a subscription", () => { order.isRecurring = true; }, "ORDER_CLOSED"],
  ])("%s: refused", async (_name, make, code) => {
    await place();
    make();
    await expect(change({ items: [{ ...paneer, quantity: 1 }] })).rejects.toMatchObject({ statusCode: 409, code });
  });

  it("somebody else's order: refused; an admin may", async () => {
    await place();
    await expect(change({}, { requesterUid: "user-2", requesterRole: "user" })).rejects.toMatchObject({ statusCode: 403 });
    await change({ items: [{ ...paneer, quantity: 1 }] }, ADMIN);
    expect(order.totalPrice).toBe(90);
  });
});

describe("cancelling", () => {
  it("before the cut-off: cancelled, off the list, the payment is closed", async () => {
    await place();
    await cancel();
    expect(order).toMatchObject({ status: "cancelled", totalPrice: 580, paymentDetails: { cancelledAt: expect.any(String) } });
    expect(payment).toEqual({ amount: 580, cancelledAt: expect.any(String) });
    expect(rows.get(`${TODAY}|evening`)).toMatchObject({ orderStatus: "cancelled" });
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ title: "Test - Order Cancelled", body: "Test cancelled the order of Paneer, Ghee." });
    expect(notifyUser.mock.calls[0][0].body).not.toMatch(/Future deliveries/);
  });

  it("after the cut-off: not by the customer, still by an admin", async () => {
    await place();
    ist("2026-12-17T15:30:00");
    await expect(cancel()).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
    await cancel(ADMIN as never);
    expect(order.status).toBe("cancelled");
  });

  it("delivered: refused for everybody, also an older order", async () => {
    await place({ routineType: undefined });
    await orderService.markAsDelivered({ orderId: "x", delivererId: "admin-1", routineType: "morning", dateString: TODAY });
    await expect(cancel()).rejects.toMatchObject({ statusCode: 409, code: "ORDER_DELIVERED" });
    await expect(cancel(ADMIN as never)).rejects.toMatchObject({ code: "ORDER_DELIVERED" });
    expect(order.status).toBe("delivered");
  });

  it("an older order without a time: cancelled at any time; a paid payment stays", async () => {
    await place({ routineType: undefined });
    order.paymentDetails!.success = true;
    await cancel();
    expect(order.status).toBe("cancelled");
    expect(order.paymentDetails?.cancelledAt).toBeUndefined();
    expect(orderRepository.saveOrderWithPaymentAmount).not.toHaveBeenCalled();
  });
});
