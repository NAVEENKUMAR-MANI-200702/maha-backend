import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Order, OrderPricingSnapshot, Product } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { configService } from "../src/services/configService";
import { deliveryService } from "../src/services/deliveryService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { buildOrderPricingSnapshot } from "../src/services/pricingService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import {
  activateApprovedOrder,
  calculateDeliveredMetrics,
  calculateScheduledItemsTotal,
} from "../src/utils/pricing";
import { addressForSlot, isSameAddress } from "../src/utils/subscriptionChange";
import fakeCoverage from "./fixtures/fake-coverage.json";
import { scheduleKeys } from "../scripts/dynamodb/legacy/dynamoKeys";
import { installMemoryTable, Item, MemoryTable } from "./helpers/memoryTable";

// Address changes of a running subscription (plan v6, slice S3). In-memory table; the
// clock is pinned. This first part covers the helpers that were moved out of the order and
// address services; they must give the results they gave before.

const savedAddress = (extra: Partial<Address> = {}): Address =>
  ({
    id: "addr-1",
    customName: "Home",
    contactName: "Test",
    phoneNumber: "9000000000",
    houseNumber: "12",
    locality: "Behind test school",
    city: "Coimbatore",
    country: "India",
    state: "TN",
    postalCode: "641001",
    latitude: "10.988",
    longitude: "77.05",
    addressType: "Home",
    isDefault: true,
    isApproved: "approved",
    ...extra,
  }) as Address;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("buildOrderPricingSnapshot (moved out of placeRecurringOrder)", () => {
  const product = {
    id: "milk",
    name: "Milk",
    quantities: {
      "500 ml": { basePrice: 60, highestPrice: 65, maxDistanceKm: null, distancePricing: [] },
      "1 litre": { basePrice: 110, highestPrice: 120, maxDistanceKm: 4, distancePricing: [] },
    },
  } as unknown as Product;

  it("holds the distance, the price and base price of every available size, the limit and the centre", () => {
    const snapshot = buildOrderPricingSnapshot(product, 2.0015, {
      latitude: 10.97,
      longitude: 77.05,
      name: "Hub",
      highestPriceKm: 10,
    });
    expect(snapshot).toEqual({
      distanceKm: 2.0015,
      quantityPrices: { "500 ml": 61, "1 litre": 112 },
      basePrices: { "500 ml": 60, "1 litre": 110 },
      highestPriceKm: 10,
      center: { latitude: 10.97, longitude: 77.05, name: "Hub" },
    });
  });

  it("leaves out a size that is too far away, and the limit is null when the centre has none", () => {
    const snapshot = buildOrderPricingSnapshot(product, 5, { latitude: 10.97, longitude: 77.05 });
    expect(snapshot.quantityPrices).toEqual({ "500 ml": 65 });
    expect(snapshot.basePrices).toEqual({ "500 ml": 60 });
    expect(snapshot.highestPriceKm).toBeNull();
    expect(snapshot.center).toEqual({ latitude: 10.97, longitude: 77.05 });
  });
});

describe("activateApprovedOrder (moved out of the approval loop)", () => {
  const waitingOrder = (): Order =>
    ({
      id: "order-wait",
      userId: "user-1",
      orderItems: [{ productId: "milk", quantity: "500 ml", quantityKey: "500 ml", price: 61, totalPrice: 61 * 3 }],
      totalPrice: 183,
      orderDate: "2026-12-16T06:00:00.000Z",
      status: "pending",
      requestedStartDate: Date.parse("2026-12-19T00:00:00+05:30"),
      activationDate: null,
      isRecurring: true,
      recurrenceType: "custom",
      routineType: "morning",
      deliveryDates: { "2026-12-18": { morning: 500 }, "2026-12-19": { morning: 500 }, "2026-12-20": { morning: 500 } },
      deliveryStatus: {
        "2026-12-18": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
        "2026-12-19": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
        "2026-12-20": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
      },
      assignedTo: null,
      deliveredBy: null,
      address: savedAddress({ isApproved: "pending", houseNumber: "old" }),
      paymentId: "pay-wait",
    }) as unknown as Order;

  it("starts the order: in progress, activation on the later of the wish and today (IST), rows reconciled, request date removed", () => {
    const now = new Date("2026-12-17T21:00:00Z"); // 18 Dec 02:30 IST, a UTC server is still on the 17th
    const { order, activationDate } = activateApprovedOrder(waitingOrder(), savedAddress({ houseNumber: "new" }), now);
    expect(activationDate).toBe(Date.parse("2026-12-19T00:00:00+05:30"));
    expect(order.status).toBe("in-progress");
    expect(order.activationDate).toBe(activationDate);
    expect(order).not.toHaveProperty("requestedStartDate");
    expect(order.updatedAt).toBe(now.toISOString());
    expect(order.deliveryStatus?.["2026-12-18"]?.morning?.status).toBe("not_activated");
    expect(order.deliveryStatus?.["2026-12-19"]?.morning?.status).toBe("pending");
  });

  it("without a wish, the activation is today's IST day", () => {
    const base = { ...waitingOrder(), requestedStartDate: null };
    const { activationDate } = activateApprovedOrder(base, savedAddress(), new Date("2026-12-17T21:00:00Z"));
    expect(activationDate).toBe(Date.parse("2026-12-18T00:00:00+05:30"));
  });

  it("copies the delivery fields of the saved address and marks it approved (F1), the order's own flags stay", () => {
    const { order } = activateApprovedOrder(
      waitingOrder(),
      savedAddress({ houseNumber: "new", landmark: "Near the temple", latitude: "10.99", longitude: "77.06", isDefault: false }),
      new Date("2026-12-17T04:30:00Z"),
    );
    expect(order.address).toMatchObject({
      id: "addr-1",
      houseNumber: "new",
      landmark: "Near the temple",
      latitude: "10.99",
      longitude: "77.06",
      isApproved: "approved",
      updatedAt: "2026-12-17T04:30:00.000Z",
    });
  });

  it("does not change the order it is given", () => {
    const input = waitingOrder();
    const copy = structuredClone(input);
    activateApprovedOrder(input, savedAddress(), new Date("2026-12-17T04:30:00Z"));
    expect(input).toEqual(copy);
  });
});

describe("configService.matchCoverageArea (moved from addressService)", () => {
  beforeEach(() => {
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(fakeCoverage);
  });

  it("returns the area of a point inside the coverage", async () => {
    const area = await configService.matchCoverageArea({ latitude: "10.98", longitude: "77.05" });
    expect(area).toMatchObject({ city: "Coimbatore", state: "Tamil Nadu", country: "India" });
  });

  it("a point outside is 422 ADDRESS_OUTSIDE_COVERAGE with the same text as before", async () => {
    await expect(configService.matchCoverageArea({ latitude: "12", longitude: "77.05" })).rejects.toMatchObject({
      statusCode: 422,
      code: "ADDRESS_OUTSIDE_COVERAGE",
      message:
        "Sorry! We currently deliver only within selected areas of Coimbatore. Please select a location inside the highlighted area.",
    });
  });

  it("no point is 400 ADDRESS_LOCATION_REQUIRED, and no coverage configured returns null", async () => {
    await expect(configService.matchCoverageArea({ latitude: "", longitude: "" })).rejects.toMatchObject({
      statusCode: 400,
      code: "ADDRESS_LOCATION_REQUIRED",
    });
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(null);
    expect(await configService.matchCoverageArea({ latitude: "12", longitude: "77" })).toBeNull();
  });
});

// ---- Address change on a running subscription -------------------------------------------
// Fixed numbers: the centre is at 10.97, 77.05 and the highest price starts at 10 km. A 500 ml
// pack is 60 + up to 5 (maximum 6 km), a 1 litre pack 115 + up to 10.
//   addr-a  2.0 km  500 ml 61   1 litre 117   (the order's address)
//   addr-b  5.5 km  500 ml 63   1 litre 121
//   addr-c  3.3 km  500 ml 62   1 litre 118
//   addr-far 8.0 km  beyond the maximum of 6 km

const UID = "user-1";
const ORDER_ID = "order-addr";
const ADMIN = { uid: "admin-1", name: "Admin Anu" };
const JAN = (day: number) => `2027-01-${String(day).padStart(2, "0")}`;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// 10 Jan 20:00 IST: the mornings up to the 10th are closed, the 11th is the first open one.
const JAN_10_20_00 = new Date("2027-01-10T14:30:00Z");
const JAN_12_09_00 = new Date("2027-01-12T03:30:00Z");

const POINT_A = { latitude: "10.988", longitude: "77.05" };
const POINT_B = { latitude: "11.0195", longitude: "77.05" };
const POINT_C = { latitude: "11.0", longitude: "77.05" };
const POINT_FAR = { latitude: "11.042", longitude: "77.05" };

const addr = (id: string, extra: Partial<Address> = {}): Address =>
  savedAddress({ id, ...POINT_A, ...extra }) as Address;

const milk = (highest500 = 65): Product =>
  ({
    id: "milk",
    name: "Milk",
    mainImage: "",
    price: 60,
    originalPrice: 60,
    description: "",
    isRecurringOrder: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    quantities: {
      "500 ml": { basePrice: 60, highestPrice: highest500, maxDistanceKm: 6, distancePricing: [] },
      "1 litre": { basePrice: 115, highestPrice: 125, maxDistanceKm: 6, distancePricing: [] },
    },
  }) as unknown as Product;

const snapshotA: OrderPricingSnapshot = {
  distanceKm: 2.0015,
  quantityPrices: { "500 ml": 61, "1 litre": 117 },
  basePrices: { "500 ml": 60, "1 litre": 115 },
  highestPriceKm: 10,
  center: { latitude: 10.97, longitude: 77.05, name: "Hub" },
};

const slotValue = (status = "pending", key = "500 ml", price: number | undefined = 61) => ({
  status,
  quantity: key === "1 litre" ? 1000 : 500,
  quantityKey: key,
  ...(price === undefined ? {} : { unitPrice: price }),
  deliveredBy: status === "delivered" ? "agent-1" : "N/A",
  deliveredAt: status === "delivered" ? "2027-01-02T01:00:00.000Z" : null,
  note: status === "delivered" ? "delivered" : "N/A",
});

/** January 2027, 500 ml at 61, daily from the 1st, 1-8 Jan delivered. */
function january(
  options: {
    slots?: ("morning" | "evening")[];
    delivered?: number[];
    status?: Order["status"];
    withSlotPrices?: boolean;
    withSnapshot?: boolean;
    address?: Address;
  } = {},
): Order {
  const slots = options.slots ?? ["morning"];
  const delivered = options.delivered ?? range(1, 8);
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  const deliveredDates: NonNullable<Order["deliveredDates"]> = {};
  for (const day of range(1, 31)) {
    deliveryDates[JAN(day)] = {};
    deliveryStatus[JAN(day)] = {};
    for (const slot of slots) {
      const done = delivered.includes(day);
      deliveryDates[JAN(day)][slot] = 500;
      deliveryStatus[JAN(day)][slot] = slotValue(done ? "delivered" : "pending", "500 ml", options.withSlotPrices === false ? undefined : 61) as never;
      if (done) deliveredDates[JAN(day)] = { ...deliveredDates[JAN(day)], [slot]: true };
    }
  }
  const total = 31 * slots.length * 61;
  const pending = options.status === "pending";
  return {
    id: ORDER_ID,
    userId: UID,
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 61, basePrice: 60, totalPrice: total }],
    ...(options.withSnapshot === false ? {} : { pricingSnapshot: snapshotA }),
    totalPrice: total,
    deliveredQuantity: 0,
    deliveredPrice: delivered.length * slots.length * 61,
    orderDate: "2026-12-28T06:00:00.000Z",
    status: options.status ?? "in-progress",
    activationDate: pending ? null : Date.parse("2027-01-01T00:00:00+05:30"),
    ...(pending ? { requestedStartDate: Date.parse("2027-01-01T00:00:00+05:30") } : {}),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0],
    durationDays: 31,
    deliveryDates,
    deliveryStatus,
    deliveredDates: pending ? {} : deliveredDates,
    schedule: { frequency: "daily", startDate: JAN(1), endDate: JAN(31) },
    scheduleVersion: 0,
    completedAt: null,
    assignedTo: null,
    deliveredBy: null,
    address: options.address ?? addr("addr-a", pending ? { isApproved: "pending" } : {}),
    paymentId: "pay-addr",
    paymentDetails: { id: "pay-addr", userId: UID, amount: total, method: "cod", success: false },
  } as unknown as Order;
}

let table: MemoryTable;
let notifyAdmins: any;
let notifyUser: any;

function seed(order: Order) {
  table.put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA", GSI2PK: `ORDER_STATUS#${order.status}` });
  table.put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
  for (const op of deliveryRepository.buildScheduleRowWrites(undefined, order)) {
    const entry = (op as any).replaceOne.replacement;
    table.put({ ...entry, ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus) });
  }
}
const putAddress = (address: Address) =>
  table.put({ ...address, PK: `USER#${UID}`, SK: `ADDRESS#${address.id}`, entityType: "ADDRESS" });
const savedOrder = () => table.get(`ORDER#${ORDER_ID}`) as Order & Item;
const payment = () => table.get("PAYMENT#pay-addr") as Item;
const records = () => table.where(`ORDER#${ORDER_ID}`).filter((item) => String(item.SK).startsWith("CHANGE#"));
const typesInHistory = () => records().map((item) => item.type).sort();
const unit = (order: Order, day: number, slot: "morning" | "evening" = "morning") => order.deliveryStatus![JAN(day)][slot]?.unitPrice;
const allOrders = () =>
  [...table.items.values()].filter((item) => String(item.PK).startsWith("ORDER#") && item.SK === "METADATA") as unknown as Order[];

const customer = { requesterUid: UID, requesterRole: "user" as const };
let seq = 0;
const run = (change: any, extra: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({
    orderId: ORDER_ID,
    ...customer,
    requestId: `req-addr-${String(++seq).padStart(4, "0")}`,
    change,
    ...extra,
  } as any);
const toAddress = (addressId: string) => ({ type: "address", addressId });
const approve = (addressId: string, isApproved: "approved" | "declined" = "approved", orderIds: string[] = []) =>
  addressService.reviewAddressApproval({ userId: UID, addressId, isApproved, orderIds, reviewedBy: ADMIN } as any);
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; statusCode: number; message: string };
  }
  throw new Error("expected a refusal");
};

function freshTable() {
  table = installMemoryTable();
  table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: "ExponentPushToken[test]" });
  table.put({ PK: "USER#admin-1", SK: "PROFILE", uid: "admin-1", name: "Admin Anu", role: "admin", notificationToken: "" });
  table.put({ PK: "CONFIG#LOCATION", SK: "GLOBAL", mahaas: { latitude: 10.97, longitude: 77.05, name: "Hub", highestPriceKm: 10 } });
  table.put({ ...milk(), PK: "PRODUCT#milk", SK: "METADATA" });
  putAddress(addr("addr-a"));
  putAddress(addr("addr-b", POINT_B));
  putAddress(addr("addr-c", POINT_C));
  putAddress(addr("addr-b-new", { ...POINT_B, isApproved: "pending", houseNumber: "7B" }));
  putAddress(addr("addr-c-new", { ...POINT_C, isApproved: "pending", houseNumber: "9C" }));
  putAddress(addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }));
  putAddress(addr("addr-far", { ...POINT_FAR }));
  putAddress(addr("addr-declined", { ...POINT_B, isApproved: "declined" }));
  putAddress(addr("addr-nopoint", { latitude: undefined, longitude: undefined }));
}

describe("address change on a running subscription", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(JAN_10_20_00);
    freshTable();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
    notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
    // The memory table does not answer index queries: lists are read from its items.
    vi.spyOn(orderRepository, "listAllByUser").mockImplementation(async (uid) => allOrders().filter((order) => order.userId === uid));
    vi.spyOn(orderRepository, "listByStatus").mockImplementation(async (status) => allOrders().filter((order) => order.status === status));
    vi.spyOn(userRepository, "getAddresses").mockImplementation(
      async (uid) => table.where(`USER#${uid}`).filter((item) => String(item.SK).startsWith("ADDRESS#")) as unknown as Address[],
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("an approved address (D21: the new price only for what is still open)", () => {
    it("10 x 61 + 21 x 63 = 1,933: delivered and closed deliveries keep 61, the open ones get 63", async () => {
      seed(january());
      const preview = await subscriptionChangeService.preview({ orderId: ORDER_ID, ...customer, change: toAddress("addr-b") as never });
      expect(preview.summary).toMatchObject({
        priceBefore: 61,
        priceAfter: 63,
        priceChangedDeliveries: 21,
        firstDate: JAN(11),
        firstSlot: "morning",
        totalBefore: 1891,
        totalAfter: 1933,
        deliveriesBefore: 31,
        deliveriesAfter: 31,
      });
      expect(preview.summary.needsApproval).toBeFalsy();
      expect(table.transactCount()).toBe(0);

      const result = await run(toAddress("addr-b"), { scheduleVersion: preview.scheduleVersion, totalPrice: 1933 });
      expect(result).toMatchObject({ changed: true, replayed: false });
      const saved = savedOrder();
      for (const day of range(1, 10)) expect(unit(saved, day)).toBe(61);
      for (const day of range(11, 31)) expect(unit(saved, day)).toBe(63);
      expect(saved.totalPrice).toBe(1933);
      expect(saved.orderItems[0]).toMatchObject({ price: 63, basePrice: 60, totalPrice: 1933 });
      expect(saved.paymentDetails?.amount).toBe(1933);
      expect(payment().amount).toBe(1933);
      expect(saved.pricingSnapshot?.quantityPrices).toEqual({ "500 ml": 63, "1 litre": 121 });
      expect(saved.pricingSnapshot?.distanceKm).toBeCloseTo(5.5, 1);
      expect(saved.address).toMatchObject({ id: "addr-b", isApproved: "approved", latitude: POINT_B.latitude });
      expect(saved.previousAddresses).toHaveLength(1);
      expect(saved.previousAddresses![0]).toMatchObject({ price: 61, basePrice: 60, replacedAt: JAN_10_20_00.toISOString() });
      expect(saved.previousAddresses![0].address).toMatchObject({ id: "addr-a" });
      expect(saved.previousAddresses![0].pricingSnapshot?.quantityPrices).toEqual({ "500 ml": 61, "1 litre": 117 });
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.scheduleVersion).toBe(1);
      expect(saved.revision).toBe(1);
      // The delivered value so far is still 8 x 61.
      expect(saved.deliveredPrice).toBe(488);
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({ type: "address", priceBefore: 61, priceAfter: 63, fromDate: JAN(11), totalBefore: 1891, totalAfter: 1933 });
      expect(records()[0].addressBefore).toContain("12");
      expect(table.transactCount()).toBe(1);
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
    });

    it("the agent's rows do not change (same status, quantity, approval)", async () => {
      seed(january());
      await run(toAddress("addr-b"));
      // Order, payment and the history record: no row is written.
      expect(table.transactions[0]).toHaveLength(3);
    });

    it("a skipped open delivery is repriced too: skip on the 25th, change, restore -> 63", async () => {
      seed(january());
      await run({ type: "skip", date: JAN(25), slots: ["morning"] });
      expect(savedOrder().totalPrice).toBe(1891 - 61);

      await run(toAddress("addr-b"));
      expect(unit(savedOrder(), 25)).toBe(63);
      expect(savedOrder().totalPrice).toBe(10 * 61 + 20 * 63);

      await run({ type: "restore", date: JAN(25), slots: ["morning"] });
      expect(unit(savedOrder(), 25)).toBe(63);
      expect(savedOrder().totalPrice).toBe(1933);
      expect(payment().amount).toBe(1933);
    });

    it("two sizes: each size gets its price at the new distance", async () => {
      const order = january();
      order.deliveryDates![JAN(20)].morning = 1000;
      order.deliveryStatus![JAN(20)].morning = slotValue("pending", "1 litre", 117) as never;
      order.totalPrice = 1891 + 117 - 61;
      seed(order);

      await run(toAddress("addr-b"));
      const saved = savedOrder();
      expect(unit(saved, 20)).toBe(121);
      expect(unit(saved, 21)).toBe(63);
      expect(saved.totalPrice).toBe(10 * 61 + 9 * 63 + 121 + 11 * 63);
    });

    it("an old order without slot prices and without a snapshot: delivered ones stay at the old price", async () => {
      seed(january({ withSlotPrices: false, withSnapshot: false }));
      const result = await run(toAddress("addr-b"));
      expect(result.summary).toMatchObject({ totalBefore: 1891, totalAfter: 1933 });
      const saved = savedOrder();
      // The old price was written into every slot first: 1-10 keep 61, nothing was left to fall back to the new list.
      for (const day of range(1, 10)) expect(unit(saved, day)).toBe(61);
      for (const day of range(11, 31)) expect(unit(saved, day)).toBe(63);
      expect(calculateDeliveredMetrics(saved, saved.deliveryStatus!).price).toBe(8 * 61);
      expect(calculateScheduledItemsTotal(saved)).toBe(1933);
      expect(saved.previousAddresses![0]).toMatchObject({ price: 61 });
      expect(saved.previousAddresses![0]).not.toHaveProperty("pricingSnapshot");
    });

    it("an old order whose slots have no status entry at all", async () => {
      const order = january({ withSlotPrices: false, withSnapshot: false });
      for (const day of range(1, 31)) delete order.deliveryStatus![JAN(day)];
      seed(order);
      await run(toAddress("addr-b"));
      const saved = savedOrder();
      expect(unit(saved, 3)).toBe(61);
      expect(unit(saved, 10)).toBe(61);
      expect(unit(saved, 11)).toBe(63);
      // The slots that were delivered stay delivered.
      expect(saved.deliveryStatus![JAN(3)].morning?.status).toBe("delivered");
      expect(saved.deliveryStatus![JAN(11)].morning?.status).toBe("pending");
      expect(saved.totalPrice).toBe(1933);
    });

    it("a second change gives three prices: 10 x 61, 5 x 63 and 16 x 62", async () => {
      seed(january());
      await run(toAddress("addr-b"));
      vi.setSystemTime(new Date("2027-01-15T14:30:00Z")); // 15 Jan 20:00 IST
      await run(toAddress("addr-c"));
      const saved = savedOrder();
      for (const day of range(1, 10)) expect(unit(saved, day)).toBe(61);
      for (const day of range(11, 15)) expect(unit(saved, day)).toBe(63);
      for (const day of range(16, 31)) expect(unit(saved, day)).toBe(62);
      expect(saved.totalPrice).toBe(10 * 61 + 5 * 63 + 16 * 62);
      expect(saved.previousAddresses!.map((entry) => entry.price)).toEqual([61, 63]);
      expect(saved.previousAddresses!.map((entry) => entry.address.id)).toEqual(["addr-a", "addr-b"]);
      expect(saved.orderItems[0].price).toBe(62);
    });

    it("the same map point, not approved yet: it waits, with no new price and no coverage check", async () => {
      seed(january());
      const coverage = vi.spyOn(configService, "matchCoverageArea");
      const priced = vi.spyOn(productRepository, "getByIds");
      const result = await run(toAddress("addr-a-new"));
      expect(result.summary.needsApproval).toBe(true);
      expect(coverage).not.toHaveBeenCalled();
      expect(priced).not.toHaveBeenCalled();
      expect(savedOrder().pendingAddressChange).toMatchObject({ price: 61, address: { id: "addr-a-new" } });
      expect(savedOrder().pendingAddressChange).not.toHaveProperty("pricingSnapshot");
      // At approval the text is applied and no price changes.
      await approve("addr-a-new");
      expect(savedOrder().address).toMatchObject({ id: "addr-a-new", houseNumber: "99", isApproved: "approved" });
      expect(savedOrder().totalPrice).toBe(1891);
      expect(savedOrder().pricingSnapshot).toEqual(snapshotA);
    });

    it("the same map point with a new house number, approved: the price stays, only the text changes", async () => {
      seed(january());
      const coverage = vi.spyOn(configService, "matchCoverageArea");
      putAddress(addr("addr-a-text", { houseNumber: "12-A" }));
      const applied = await run(toAddress("addr-a-text"));
      expect(applied.summary).toMatchObject({ priceBefore: 61, priceAfter: 61, priceChangedDeliveries: 0, totalBefore: 1891, totalAfter: 1891 });
      const saved = savedOrder();
      expect(saved.address).toMatchObject({ id: "addr-a-text", houseNumber: "12-A" });
      expect(saved.previousAddresses).toHaveLength(1);
      expect(saved.previousAddresses![0].address).toMatchObject({ id: "addr-a", houseNumber: "12" });
      expect(saved.pricingSnapshot).toEqual(snapshotA);
      expect(saved.orderItems[0].price).toBe(61);
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(coverage).not.toHaveBeenCalled();
    });

    it("the same address again is 400 SAME_ADDRESS and nothing is saved", async () => {
      seed(january());
      const error = await refusal(run(toAddress("addr-a")));
      expect(error).toMatchObject({ code: "SAME_ADDRESS", statusCode: 400, message: "This is already the delivery address." });
      expect(table.transactCount()).toBe(0);
    });

    it("no delivery is open any more: 409 NOTHING_TO_CHANGE", async () => {
      vi.setSystemTime(new Date("2027-01-31T10:00:00Z")); // 31 Jan 15:30 IST
      seed(january({ delivered: range(1, 31) }));
      expect(await refusal(run(toAddress("addr-b")))).toMatchObject({ code: "NOTHING_TO_CHANGE", statusCode: 409 });
    });

    it("a paid order is refused", async () => {
      const order = january();
      order.paymentDetails = { ...order.paymentDetails!, success: true };
      seed(order);
      expect(await refusal(run(toAddress("addr-b")))).toMatchObject({ code: "ORDER_PAID" });
    });

    it("a changed total at the confirm is 409 ORDER_CHANGED", async () => {
      seed(january());
      expect(await refusal(run(toAddress("addr-b"), { scheduleVersion: 0, totalPrice: 1891 }))).toMatchObject({ code: "ORDER_CHANGED", statusCode: 409 });
      expect(table.transactCount()).toBe(0);
    });

    it("the same requestId twice is one change", async () => {
      seed(january());
      const first = await run(toAddress("addr-b"), { requestId: "req-addr-same" });
      const second = await run(toAddress("addr-b"), { requestId: "req-addr-same" });
      expect(first.changed).toBe(true);
      expect(second).toMatchObject({ changed: false, replayed: true });
      expect(second.summary).toMatchObject({ priceBefore: 61, priceAfter: 63, totalAfter: 1933 });
      expect(records()).toHaveLength(1);
      expect(savedOrder().previousAddresses).toHaveLength(1);
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
    });
  });

  describe("too far (D23), missing, declined", () => {
    it("beyond the maximum km: 422 ADDRESS_TOO_FAR, the old address and price stay, nothing is saved", async () => {
      seed(january());
      const before = structuredClone(savedOrder());
      const error = await refusal(run(toAddress("addr-far")));
      expect(error).toMatchObject({
        code: "ADDRESS_TOO_FAR",
        statusCode: 422,
        message: "We do not deliver to this address. Your current address stays the same.",
      });
      expect(savedOrder()).toEqual(before);
      expect(table.transactCount()).toBe(0);
      expect(records()).toHaveLength(0);
    });

    it("outside the delivery area (coverage on): 422 ADDRESS_TOO_FAR, order unchanged", async () => {
      seed(january());
      // A small area around the centre that does not hold addr-b.
      table.put({
        PK: "CONFIG#COVERAGE",
        SK: "GLOBAL",
        coverage: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { id: "a", name: "A", city: "Coimbatore", state: "TN", country: "India" },
              geometry: { type: "Polygon", coordinates: [[[77.0, 10.9], [77.1, 10.9], [77.1, 11.01], [77.0, 11.01], [77.0, 10.9]]] },
            },
          ],
        },
      });
      const before = structuredClone(savedOrder());
      expect(await refusal(run(toAddress("addr-b")))).toMatchObject({ code: "ADDRESS_TOO_FAR", statusCode: 422 });
      expect(savedOrder()).toEqual(before);
      // An address inside the area still works.
      expect((await run(toAddress("addr-c"))).changed).toBe(true);
    });

    it("an address that does not exist, is declined or has no map point is refused", async () => {
      seed(january());
      expect(await refusal(run(toAddress("addr-nope")))).toMatchObject({ code: "ADDRESS_NOT_FOUND", statusCode: 404 });
      expect(await refusal(run(toAddress("addr-declined")))).toMatchObject({ code: "ADDRESS_DECLINED", statusCode: 400 });
      expect(await refusal(run(toAddress("addr-nopoint")))).toMatchObject({ code: "ADDRESS_LOCATION_REQUIRED", statusCode: 400 });
      expect(table.transactCount()).toBe(0);
    });

    it("a size that has no price at the new distance is refused with QUANTITY_UNAVAILABLE", async () => {
      const order = january();
      order.deliveryDates![JAN(20)].morning = 1000;
      order.deliveryStatus![JAN(20)].morning = slotValue("pending", "1 litre", 117) as never;
      seed(order);
      table.put({ ...milk(), quantities: { "500 ml": milk().quantities["500 ml"] }, PK: "PRODUCT#milk", SK: "METADATA" });
      expect(await refusal(run(toAddress("addr-b")))).toMatchObject({ code: "QUANTITY_UNAVAILABLE", statusCode: 400 });
    });
  });

  describe("an address that is not approved yet (D22)", () => {
    it("only pendingAddressChange is saved: address, prices, rows and totals stay", async () => {
      seed(january());
      const before = savedOrder();
      const result = await run(toAddress("addr-b-new"));
      expect(result).toMatchObject({ changed: true });
      // The total is the total if it were approved now.
      expect(result.summary).toMatchObject({ needsApproval: true, totalBefore: 1891, totalAfter: 1933, priceBefore: 61, priceAfter: 63 });

      const saved = savedOrder();
      expect(saved.address).toEqual(before.address);
      expect(saved.totalPrice).toBe(1891);
      expect(saved.orderItems[0].price).toBe(61);
      expect(saved.pricingSnapshot).toEqual(snapshotA);
      expect(saved.deliveryStatus).toEqual(before.deliveryStatus);
      expect(saved).not.toHaveProperty("previousAddresses");
      expect(saved.pendingAddressChange).toMatchObject({
        address: { id: "addr-b-new", houseNumber: "7B" },
        price: 63,
        basePrice: 60,
        requestedAt: JAN_10_20_00.toISOString(),
        requestedBy: UID,
        requestedByRole: "customer",
      });
      expect(saved.pendingAddressChange!.pricingSnapshot?.quantityPrices).toEqual({ "500 ml": 63, "1 litre": 121 });
      expect(saved.scheduleVersion).toBe(1);
      expect(typesInHistory()).toEqual(["address_requested"]);
      // Order, payment and history only: the old address keeps being delivered, no row is touched.
      expect(table.transactions[0]).toHaveLength(3);
      expect(payment().amount).toBe(1891);
    });

    it("approved on the 12th at 09:00: 12 x 61 + 19 x 63 = 1,929, at the price saved with the request", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      // Today's prices went up since the customer saw 63: the request still says 63.
      table.put({ ...milk(70), PK: "PRODUCT#milk", SK: "METADATA" });
      vi.setSystemTime(JAN_12_09_00);

      const result = await approve("addr-b-new");
      expect(result).toMatchObject({ processedOrderIds: [], addressChangeOrderIds: [ORDER_ID] });

      const saved = savedOrder();
      for (const day of range(1, 12)) expect(unit(saved, day)).toBe(61);
      for (const day of range(13, 31)) expect(unit(saved, day)).toBe(63);
      expect(saved.totalPrice).toBe(12 * 61 + 19 * 63);
      expect(saved.totalPrice).toBe(1929);
      expect(payment().amount).toBe(1929);
      expect(saved.orderItems[0].price).toBe(63);
      expect(saved.pricingSnapshot?.quantityPrices["500 ml"]).toBe(63);
      // F1: the copy is the saved address, approved now.
      expect(saved.address).toMatchObject({ id: "addr-b-new", houseNumber: "7B", isApproved: "approved" });
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.previousAddresses).toHaveLength(1);
      expect(saved.previousAddresses![0]).toMatchObject({ price: 61, replacedAt: JAN_12_09_00.toISOString() });
      expect(typesInHistory()).toEqual(["address", "address_requested"]);
      const applied = records().find((item) => item.type === "address")!;
      expect(applied).toMatchObject({ byRole: "admin", byUid: "admin-1", byName: "Admin Anu", priceBefore: 61, priceAfter: 63, totalAfter: 1929 });
      // The address record itself is approved.
      expect((table.get(`USER#${UID}`, "ADDRESS#addr-b-new") as Item).isApproved).toBe("approved");
    });

    it("skip, add, move meanwhile work at the current price and are repriced on approval", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      await run({ type: "skip", date: JAN(20), slots: ["morning"] });
      await run({ type: "add", date: JAN(22), slots: ["evening"] });
      expect(unit(savedOrder(), 22, "evening")).toBe(61);
      await approve("addr-b-new");
      const saved = savedOrder();
      expect(unit(saved, 20)).toBe(63);
      expect(unit(saved, 22, "evening")).toBe(63);
      // 10 closed at 61, 20 mornings at 63 (the 20th is skipped) and one evening at 63.
      expect(saved.totalPrice).toBe(10 * 61 + 20 * 63 + 63);
    });

    it("declined: the request goes, the old address and price stay, the order is not cancelled", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      const before = savedOrder();
      const result = await approve("addr-b-new", "declined");
      expect(result).toMatchObject({ processedOrderIds: [], addressChangeOrderIds: [ORDER_ID] });

      const saved = savedOrder();
      expect(saved.status).toBe("in-progress");
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.address).toEqual(before.address);
      expect(saved.totalPrice).toBe(1891);
      expect(saved.orderItems[0].price).toBe(61);
      expect(typesInHistory()).toEqual(["address_declined", "address_requested"]);
      expect((table.get(`USER#${UID}`, "ADDRESS#addr-b-new") as Item).isApproved).toBe("declined");
      // "Order cancelled: delivery unavailable" is only for an order that was cancelled.
      const titles = notifyUser.mock.calls.map((call: any[]) => call[0].title);
      expect(titles).not.toContain("Order cancelled: delivery unavailable");
      expect(titles).toContain("New address not approved");
    });

    it("the history shows the admin who decided; the customer sees neither name nor id", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      vi.setSystemTime(JAN_12_09_00);
      await approve("addr-b-new");
      vi.spyOn(orderRepository, "listChanges").mockImplementation(async () => records() as never);
      const asAdmin = await subscriptionChangeService.listChanges({ orderId: ORDER_ID, requesterUid: "admin-1", requesterRole: "admin" });
      expect(asAdmin.find((r) => r.type === "address")).toMatchObject({ byUid: "admin-1", byName: "Admin Anu", byRole: "admin" });
      const asCustomer = await subscriptionChangeService.listChanges({ orderId: ORDER_ID, ...customer });
      const decided = asCustomer.find((r) => r.type === "address")!;
      expect(decided).not.toHaveProperty("byUid");
      expect(decided).not.toHaveProperty("byName");
    });

    it("a second request while one waits replaces it", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      await run(toAddress("addr-c-new"));
      expect(savedOrder().pendingAddressChange).toMatchObject({ address: { id: "addr-c-new" }, price: 62 });
      expect(typesInHistory()).toEqual(["address_requested", "address_requested"]);
      // Approving the first one now settles nothing: the request is for the other address.
      const result = await approve("addr-b-new");
      expect(result.addressChangeOrderIds).toEqual([]);
      expect(savedOrder().pendingAddressChange).toMatchObject({ address: { id: "addr-c-new" } });
      expect(savedOrder().address.id).toBe("addr-a");
    });

    it("an approved address picked while one waits is applied at once and the request goes", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      await run(toAddress("addr-c"));
      const saved = savedOrder();
      expect(saved.address.id).toBe("addr-c");
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(unit(saved, 11)).toBe(62);
      expect(saved.totalPrice).toBe(10 * 61 + 21 * 62);
    });

    it("the current address picked while one waits, or 'cancel', removes the request", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      const result = await run(toAddress("addr-a"));
      expect(result.changed).toBe(true);
      expect(savedOrder()).not.toHaveProperty("pendingAddressChange");
      expect(typesInHistory()).toEqual(["address_request_cancelled", "address_requested"]);
      expect(savedOrder().address.id).toBe("addr-a");
      expect(savedOrder().totalPrice).toBe(1891);

      await run(toAddress("addr-b-new"));
      await run({ type: "cancelAddress" });
      expect(savedOrder()).not.toHaveProperty("pendingAddressChange");
      // Nothing waits any more: cancelling again changes nothing.
      const again = await run({ type: "cancelAddress" });
      expect(again.changed).toBe(false);
    });

    it("cancelling the subscription while a request waits removes the request", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      await orderService.cancelOrderCompletely({ orderId: ORDER_ID, ...customer });
      const saved = savedOrder();
      expect(saved.status).toBe("cancelled");
      expect(saved).not.toHaveProperty("pendingAddressChange");
    });

    it("approval when nothing is open any more: the request is removed, history 'address_not_needed', the order stays", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      // 31 Jan after both cut-offs; every delivery is closed.
      vi.setSystemTime(new Date("2027-01-31T10:00:00Z"));
      const before = savedOrder();
      await approve("addr-b-new");
      const saved = savedOrder();
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.address).toEqual(before.address);
      expect(saved.totalPrice).toBe(1891);
      expect(saved).not.toHaveProperty("previousAddresses");
      expect(typesInHistory()).toEqual(["address_not_needed", "address_requested"]);
      expect((table.get(`USER#${UID}`, "ADDRESS#addr-b-new") as Item).isApproved).toBe("approved");
    });

    it("approval for a finished order: the request is removed and nothing else changes", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      const finished = { ...savedOrder(), status: "delivered" as const };
      table.put({ ...finished, GSI2PK: "ORDER_STATUS#delivered" });
      await approve("addr-b-new");
      expect(savedOrder()).not.toHaveProperty("pendingAddressChange");
      expect(savedOrder().address.id).toBe("addr-a");
      expect(typesInHistory()).toContain("address_not_needed");
    });

    it("a request that is not applied gets the plain 'approved' text, not 'now go to the new address'", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      vi.setSystemTime(new Date("2027-01-31T10:00:00Z"));
      await approve("addr-b-new");
      const bodies = notifyUser.mock.calls.map((call: any[]) => call[0].body);
      expect(bodies).toContain("There were no deliveries left to change in this subscription.");
      expect(bodies).not.toContain("Your address has been approved.");
    });

    it("a request that is applied still says the deliveries go to the new address", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      vi.setSystemTime(JAN_12_09_00);
      await approve("addr-b-new");
      const bodies = notifyUser.mock.calls.map((call: any[]) => call[0].body);
      expect(bodies.some((body: string) => /^From 13 Jan morning we deliver to .+\. ₹\d+ per delivery\.$/.test(body))).toBe(true);
    });

    it("a subscription marked as paid is not repriced: the request is removed, prices and payment stay (D24)", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      const waiting = savedOrder();
      table.put({ ...waiting, paymentDetails: { ...waiting.paymentDetails!, success: true } });
      vi.setSystemTime(JAN_12_09_00);
      const before = savedOrder();
      await approve("addr-b-new");
      const saved = savedOrder();
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.address).toEqual(before.address);
      expect(saved.totalPrice).toBe(before.totalPrice);
      expect(saved.deliveryStatus).toEqual(before.deliveryStatus);
      expect(payment().amount).toBe(1891);
      const record = records().find((item) => item.type === "address_not_needed")!;
      expect(record).toBeDefined();
      expect(String(record.note)).toMatch(/paid/i);
    });

    it("approval when the saved map point is not the one that was priced: the request is removed, not applied", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      putAddress(addr("addr-b-new", { ...POINT_C, isApproved: "pending", houseNumber: "7B" }));
      await approve("addr-b-new");
      const saved = savedOrder();
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.address.id).toBe("addr-a");
      expect(saved.totalPrice).toBe(1891);
      expect(typesInHistory()).toContain("address_not_needed");
    });

    it("a size without a price in the request keeps its price, and the history says so", async () => {
      const order = january();
      seed(order);
      await run(toAddress("addr-b-new"));
      // A 1 litre delivery was added meanwhile (a quantity change); the request has a price for it, so remove it from the request.
      const waiting = savedOrder();
      waiting.deliveryDates![JAN(20)].morning = 1000;
      waiting.deliveryStatus![JAN(20)].morning = slotValue("pending", "1 litre", 117) as never;
      delete waiting.pendingAddressChange!.pricingSnapshot!.quantityPrices["1 litre"];
      table.put(waiting);
      vi.setSystemTime(JAN_12_09_00);
      await approve("addr-b-new");
      const saved = savedOrder();
      expect(unit(saved, 20)).toBe(117);
      expect(unit(saved, 21)).toBe(63);
      const applied = records().find((item) => item.type === "address")!;
      expect(applied.note).toContain("1 litre");
    });

    it("the server stopped between approving the address and changing the order: approving again finishes it", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      // The address was approved, but the order was not settled.
      putAddress(addr("addr-b-new", { ...POINT_B, isApproved: "approved", houseNumber: "7B" }));
      vi.setSystemTime(JAN_12_09_00);
      const result = await approve("addr-b-new");
      expect(result).toMatchObject({ addressChangeOrderIds: [ORDER_ID] });
      expect(savedOrder().address.id).toBe("addr-b-new");
      expect(savedOrder()).not.toHaveProperty("pendingAddressChange");
      // Now nothing is left: a third tap is "already reviewed". So is the opposite decision.
      expect(await refusal(approve("addr-b-new"))).toMatchObject({ code: "ALREADY_REVIEWED", statusCode: 409 });
      expect(await refusal(approve("addr-b-new", "declined"))).toMatchObject({ code: "ALREADY_REVIEWED" });
    });

    it("the opposite decision is refused even while an order still waits", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      putAddress(addr("addr-b-new", { ...POINT_B, isApproved: "approved", houseNumber: "7B" }));
      expect(await refusal(approve("addr-b-new", "declined"))).toMatchObject({ code: "ALREADY_REVIEWED" });
      expect(savedOrder().pendingAddressChange).toBeDefined();
    });

    it("the address was approved between reading it and saving the request: it is applied at once", async () => {
      seed(january());
      let flipped = false;
      table.onTransact = () => {
        if (flipped) return;
        flipped = true;
        // The admin approves the address while the customer's request is being saved.
        putAddress(addr("addr-b-new", { ...POINT_B, isApproved: "approved", houseNumber: "7B" }));
      };
      await run(toAddress("addr-b-new"));
      const saved = savedOrder();
      expect(saved.address).toMatchObject({ id: "addr-b-new", isApproved: "approved" });
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.totalPrice).toBe(1933);
      expect(typesInHistory()).toEqual(["address", "address_requested"]);
    });
  });

  describe("the pin of an address that an order waits for (D25), and F1", () => {
    it("the pin of an address a running order waits for cannot be moved or deleted; the text can be edited", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      expect(await refusal(addressService.editAddress(UID, "addr-b-new", { latitude: "11.0", longitude: "77.06" }))).toMatchObject({
        code: "ADDRESS_IN_USE",
        statusCode: 409,
        message: "An order is waiting for approval of this address. Please wait, or use another address.",
      });
      expect(await refusal(addressService.deleteAddress(UID, "addr-b-new"))).toMatchObject({ code: "ADDRESS_IN_USE", statusCode: 409 });
      expect((table.get(`USER#${UID}`, "ADDRESS#addr-b-new") as Item).latitude).toBe(POINT_B.latitude);

      await addressService.editAddress(UID, "addr-b-new", { houseNumber: "7B-1" });
      expect((table.get(`USER#${UID}`, "ADDRESS#addr-b-new") as Item).houseNumber).toBe("7B-1");
      // The same point sent again is no move.
      await addressService.editAddress(UID, "addr-b-new", { latitude: POINT_B.latitude, longitude: POINT_B.longitude });
    });

    it("a leftover request on a finished order does not lock the address", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      table.put({ ...savedOrder(), status: "delivered" as const, GSI2PK: "ORDER_STATUS#delivered" });
      await addressService.editAddress(UID, "addr-b-new", { latitude: "11.0", longitude: "77.06" });
      await addressService.deleteAddress(UID, "addr-b-new");
      expect(table.get(`USER#${UID}`, "ADDRESS#addr-b-new")).toBeUndefined();
    });

    it("the same for a new order that waits for its address; other addresses are free", async () => {
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      expect(await refusal(addressService.editAddress(UID, "addr-a-new", { latitude: "11.0", longitude: "77.06" }))).toMatchObject({ code: "ADDRESS_IN_USE" });
      expect(await refusal(addressService.deleteAddress(UID, "addr-a-new"))).toMatchObject({ code: "ADDRESS_IN_USE" });
      await addressService.editAddress(UID, "addr-c", { latitude: "11.0", longitude: "77.07" });
      await addressService.deleteAddress(UID, "addr-far");
      expect(table.get(`USER#${UID}`, "ADDRESS#addr-far")).toBeUndefined();
    });

    it("F1: the started order shows the house number edited while it waited, at the price it had", async () => {
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      await addressService.editAddress(UID, "addr-a-new", { houseNumber: "99-B", landmark: "Near the bridge" });
      vi.setSystemTime(new Date("2026-12-31T05:00:00Z"));
      await approve("addr-a-new", "approved", [ORDER_ID]);
      const saved = savedOrder();
      expect(saved.status).toBe("in-progress");
      expect(saved.address).toMatchObject({ houseNumber: "99-B", landmark: "Near the bridge", isApproved: "approved" });
      expect(saved.totalPrice).toBe(1891);
      expect(saved.orderItems[0].price).toBe(61);
    });

    it("the admin's approval list holds running orders with a waiting address, shown as saved now", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      await addressService.editAddress(UID, "addr-b-new", { houseNumber: "7B-2" });
      const waitingNew = january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) });
      waitingNew.id = "order-new";
      waitingNew.paymentId = "pay-new";
      waitingNew.paymentDetails = { ...waitingNew.paymentDetails!, id: "pay-new" };
      seed(waitingNew);
      await addressService.editAddress(UID, "addr-a-new", { houseNumber: "99-C" });

      const list = await orderService.listPendingApprovals();
      expect(list.map((order) => order.id).sort()).toEqual([ORDER_ID, "order-new"].sort());
      const running = list.find((order) => order.id === ORDER_ID)!;
      expect(running.pendingAddressChange?.address).toMatchObject({ id: "addr-b-new", houseNumber: "7B-2" });
      const fresh = list.find((order) => order.id === "order-new")!;
      expect(fresh.address).toMatchObject({ id: "addr-a-new", houseNumber: "99-C", isApproved: "pending" });
    });
  });

  describe("a decline that races with the request", () => {
    it("declined while the request is being saved: the request is settled as declined and the reply says so", async () => {
      seed(january());
      let flipped = false;
      table.onTransact = () => {
        if (flipped) return;
        flipped = true;
        putAddress(addr("addr-b-new", { ...POINT_B, isApproved: "declined", houseNumber: "7B" }));
      };
      const result = await run(toAddress("addr-b-new"));
      expect(result.summary.needsApproval).toBe(false);
      // The request is closed: the reply shows the unchanged total, not the new address's total.
      expect(result.summary).toMatchObject({ totalBefore: 1891, totalAfter: 1891 });
      // The messages say the same: declined, not "changed the delivery address".
      expect(notifyUser).toHaveBeenCalledTimes(1);
      expect(notifyUser.mock.calls[0][0]).toMatchObject({ title: "New address not approved", type: "address_declined", persistInApp: true });
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
      expect(notifyAdmins.mock.calls[0][0].body).toBe("Your deliveries continue to your current address.");
      expect(result.order).not.toHaveProperty("pendingAddressChange");
      const saved = savedOrder();
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(saved.address.id).toBe("addr-a");
      expect(saved.totalPrice).toBe(1891);
      expect(typesInHistory()).toEqual(["address_declined", "address_requested"]);
    });
  });

  describe("messages of the address change (plan v6 S6)", () => {
    const messages = () => notifyUser.mock.calls.map((call: any[]) => call[0]);

    it("applied at once: 'Delivery address changed' with the first delivery and the price, not stored in the app", async () => {
      seed(january());
      await run(toAddress("addr-b"));
      expect(notifyUser).toHaveBeenCalledTimes(1);
      expect(messages()[0]).toMatchObject({ title: "Delivery address changed", persistInApp: false, retry: true });
      expect(messages()[0].body).toMatch(/^From 11 Jan morning we deliver to .+\. ₹63 per delivery\.$/);
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
      expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ title: "Test User - Subscription changed", body: messages()[0].body });
    });

    it("waiting for approval: 'Address change requested'; the old address stays", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      expect(messages()).toHaveLength(1);
      expect(messages()[0]).toMatchObject({
        title: "Address change requested",
        body: "We deliver to your current address until the new one is approved.",
        persistInApp: false,
      });
    });

    it("approved and applied: one stored message with the date, the address and the price; one admin message naming the admin", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      notifyUser.mockClear();
      notifyAdmins.mockClear();
      vi.setSystemTime(JAN_12_09_00);
      await approve("addr-b-new");
      expect(messages()).toHaveLength(1);
      expect(messages()[0]).toMatchObject({ title: "Delivery address changed", type: "address_approval", persistInApp: true, addressId: "addr-b-new", orderIds: [ORDER_ID], retry: true });
      expect(messages()[0].body).toMatch(/^From 13 Jan morning we deliver to 7B.*\. ₹63 per delivery\.$/);
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
      expect(notifyAdmins.mock.calls[0][0].title).toBe("Test User - Subscription changed");
      expect(notifyAdmins.mock.calls[0][0].body).toMatch(/, by Admin Anu\.$/);
    });

    it("declined: 'New address not approved', stored, type address_declined, one message", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      notifyUser.mockClear();
      notifyAdmins.mockClear();
      await approve("addr-b-new", "declined");
      expect(messages()).toHaveLength(1);
      expect(messages()[0]).toMatchObject({
        title: "New address not approved",
        body: "Your deliveries continue to your current address.",
        type: "address_declined",
        persistInApp: true,
      });
      expect(notifyAdmins).toHaveBeenCalledTimes(1);
    });

    it("no deliveries left to change: 'Address approved' with the reason", async () => {
      seed(january());
      await run(toAddress("addr-b-new"));
      notifyUser.mockClear();
      vi.setSystemTime(new Date("2027-01-31T10:00:00Z"));
      await approve("addr-b-new");
      expect(messages()).toHaveLength(1);
      expect(messages()[0]).toMatchObject({
        title: "Address approved",
        body: "There were no deliveries left to change in this subscription.",
        persistInApp: true,
      });
    });

    it("a new order that is approved keeps the old message (no running order involved)", async () => {
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      await approve("addr-a-new", "approved", [ORDER_ID]);
      expect(messages()).toHaveLength(1);
      expect(messages()[0].title).toBe("Address Approved ✅");
    });
  });

  describe("a new order is approved exactly as before", () => {
    it("starts on the later of the wished day and today (IST), rows follow, no history record", async () => {
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      vi.setSystemTime(new Date("2026-12-30T21:00:00Z")); // 31 Dec 02:30 IST (a UTC server is still on the 30th)
      const result = await approve("addr-a-new", "approved", [ORDER_ID]);
      expect(result.processedOrderIds).toEqual([ORDER_ID]);
      expect(result.activationDates).toEqual([Date.parse("2027-01-01T00:00:00+05:30")]);
      expect(result.addressChangeOrderIds).toEqual([]);
      const saved = savedOrder();
      expect(saved.status).toBe("in-progress");
      expect(saved.activationDate).toBe(Date.parse("2027-01-01T00:00:00+05:30"));
      expect(saved).not.toHaveProperty("requestedStartDate");
      expect(saved.address.isApproved).toBe("approved");
      expect(records()).toHaveLength(0);
    });

    it("declining cancels it with the old text; only then 'Order cancelled' is sent", async () => {
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      await approve("addr-a-new", "declined", [ORDER_ID]);
      expect(savedOrder().status).toBe("cancelled");
      const titles = notifyUser.mock.calls.map((call: any[]) => call[0].title);
      expect(titles).toContain("Order cancelled: delivery unavailable");
    });
  });

  describe("an order that waits for approval (R13)", () => {
    it("the address is replaced, undelivered slots get the new price, nothing goes to previousAddresses", async () => {
      vi.setSystemTime(new Date("2026-12-31T05:00:00Z"));
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      const result = await run(toAddress("addr-b-new"));
      expect(result).toMatchObject({ changed: true });
      const saved = savedOrder();
      expect(saved.status).toBe("pending");
      expect(saved.address).toMatchObject({ id: "addr-b-new", isApproved: "pending" });
      expect(saved).not.toHaveProperty("previousAddresses");
      expect(saved).not.toHaveProperty("pendingAddressChange");
      expect(unit(saved, 1)).toBe(63);
      expect(unit(saved, 31)).toBe(63);
      expect(saved.totalPrice).toBe(31 * 63);
      expect(saved.orderItems[0].price).toBe(63);
      expect(payment().amount).toBe(31 * 63);
    });

    it("an address that is already approved starts the order as after a normal approval", async () => {
      vi.setSystemTime(new Date("2026-12-31T05:00:00Z"));
      seed(january({ status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      await run(toAddress("addr-b"));
      const saved = savedOrder();
      expect(saved.status).toBe("in-progress");
      expect(saved.address).toMatchObject({ id: "addr-b", isApproved: "approved" });
      expect(saved.activationDate).toBe(Date.parse("2027-01-01T00:00:00+05:30"));
      expect(saved).not.toHaveProperty("requestedStartDate");
      expect(saved).not.toHaveProperty("previousAddresses");
      expect(saved.totalPrice).toBe(31 * 63);
    });

    it("the biggest save of S3: starting a waiting order with both slots writes 62 rows, 65 items", async () => {
      vi.setSystemTime(new Date("2026-12-31T05:00:00Z"));
      seed(january({ slots: ["morning", "evening"], status: "pending", delivered: [], address: addr("addr-a-new", { isApproved: "pending", houseNumber: "99" }) }));
      await run(toAddress("addr-b"));
      expect(table.transactions).toHaveLength(1);
      const writes = table.transactions[0];
      expect(writes).toHaveLength(65);
      expect(writes[0]).toMatchObject({ collection: "orders", doc: { id: ORDER_ID } });
      expect(writes[1]).toMatchObject({ collection: "payments", filter: { id: "pay-addr" } });
      expect(writes[64]).toMatchObject({ collection: "orderChanges", type: "insert" });
      expect(writes.filter((write) => write.collection === "deliverySlots" && write.type === "replace")).toHaveLength(62);
    });
  });

  describe("the address of a delivery (R12)", () => {
    it("is the old address for slots whose cut-off had passed when the address was replaced", async () => {
      seed(january({ slots: ["morning", "evening"] }));
      await run(toAddress("addr-b"));
      const saved = savedOrder();
      // Replaced at 10 Jan 20:00 IST: both slots of the 10th were closed.
      expect(addressForSlot(saved, JAN(10), "morning").id).toBe("addr-a");
      expect(addressForSlot(saved, JAN(10), "evening").id).toBe("addr-a");
      expect(addressForSlot(saved, JAN(11), "morning").id).toBe("addr-b");
      expect(addressForSlot(saved, JAN(11), "evening").id).toBe("addr-b");
    });

    it("on the day of the change: the morning goes to the old address, the evening to the new one", async () => {
      vi.setSystemTime(new Date("2027-01-10T04:30:00Z")); // 10 Jan 10:00 IST
      seed(january({ slots: ["morning", "evening"] }));
      await run(toAddress("addr-b"));
      const saved = savedOrder();
      expect(addressForSlot(saved, JAN(10), "morning").id).toBe("addr-a");
      expect(addressForSlot(saved, JAN(10), "evening").id).toBe("addr-b");
      // The cut-off second itself counts as closed (cutoff <= replacedAt).
      const edge = { ...saved, previousAddresses: [{ ...saved.previousAddresses![0], replacedAt: new Date("2027-01-10T08:30:00Z").toISOString() }] };
      expect(addressForSlot(edge, JAN(10), "evening").id).toBe("addr-a");
    });

    it("with two replacements, each slot goes to the address that was current when it closed", () => {
      const order = {
        address: addr("addr-c"),
        previousAddresses: [
          { address: addr("addr-a"), replacedAt: "2027-01-10T14:30:00.000Z", price: 61 },
          { address: addr("addr-b"), replacedAt: "2027-01-15T14:30:00.000Z", price: 63 },
        ],
      } as unknown as Order;
      expect(addressForSlot(order, JAN(10), "morning").id).toBe("addr-a");
      expect(addressForSlot(order, JAN(11), "morning").id).toBe("addr-b");
      expect(addressForSlot(order, JAN(15), "morning").id).toBe("addr-b");
      expect(addressForSlot(order, JAN(16), "morning").id).toBe("addr-c");
      expect(addressForSlot({ address: addr("addr-a") } as unknown as Order, JAN(5), "evening").id).toBe("addr-a");
    });

    it("the agent list shows the right address per slot, and delivering both uses the two prices", async () => {
      vi.setSystemTime(new Date("2027-01-10T04:30:00Z")); // 10 Jan 10:00 IST
      seed(january({ slots: ["morning", "evening"], delivered: [] }));
      await run(toAddress("addr-b"));
      vi.spyOn(deliveryRepository, "listPageByDateAndSlot").mockImplementation(async (date, slot) => ({
        items: table.where(`SCHEDULE#${date}#${slot}`) as never,
        nextCursor: null,
        hasMore: false,
      }));

      const morning = await deliveryService.listDeliveries({ date: JAN(10), slot: "morning", status: "all" });
      const evening = await deliveryService.listDeliveries({ date: JAN(10), slot: "evening", status: "all" });
      expect(morning.items[0].address.id).toBe("addr-a");
      expect(evening.items[0].address.id).toBe("addr-b");
      expect(morning.items[0].id).toBe(ORDER_ID);
      // The stored order still has the new address.
      expect(savedOrder().address.id).toBe("addr-b");

      await deliveryService.updateDeliveryBatch({ orderIds: [ORDER_ID], date: JAN(10), slot: "morning", outcome: "delivered", agentId: "agent-1", agentName: "Agent" });
      await deliveryService.updateDeliveryBatch({ orderIds: [ORDER_ID], date: JAN(10), slot: "evening", outcome: "delivered", agentId: "agent-1", agentName: "Agent" });
      const saved = savedOrder();
      // Morning of the 10th is at 61 (closed before the change), the evening at 63 (open at the change).
      expect(unit(saved, 10, "morning")).toBe(61);
      expect(unit(saved, 10, "evening")).toBe(63);
      expect(saved.deliveredPrice).toBe(61 + 63);
    });
  });

  describe("pure helpers", () => {
    it("isSameAddress compares point, house number, locality, landmark, contact, phone and postal code", () => {
      const base = addr("x", { landmark: "Temple" });
      expect(isSameAddress(base, addr("y", { landmark: "Temple" }))).toBe(true);
      expect(isSameAddress(base, addr("y", { landmark: " Temple " }))).toBe(true);
      for (const change of [
        { houseNumber: "13" },
        { locality: "Other" },
        { landmark: "Bridge" },
        { contactName: "Someone" },
        { phoneNumber: "9111111111" },
        { postalCode: "600002" },
        { latitude: "10.989" },
        { longitude: "77.051" },
      ] as Partial<Address>[]) {
        expect(isSameAddress(base, addr("y", { landmark: "Temple", ...change }))).toBe(false);
      }
      // The name and the city are not part of it.
      expect(isSameAddress(base, addr("y", { landmark: "Temple", customName: "Work", city: "Elsewhere" }))).toBe(true);
    });
  });
});
