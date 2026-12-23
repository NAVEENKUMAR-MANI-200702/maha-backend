import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertLocalTarget } from "../../scripts/local/localEnv";
import { closeDatabase, collection, getDatabase } from "../../src/config/mongodb";
import { initializeMongoSchema } from "../../src/models/mongoSchema";
import { Address, Order, Payment } from "../../src/models/domain";
import {
  buildScheduleEntriesForOrder,
  deliveryRepository,
} from "../../src/repositories/deliveryRepository";
import { configRepository } from "../../src/repositories/configRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { productRepository } from "../../src/repositories/productRepository";
import { userRepository } from "../../src/repositories/userRepository";
import { addressService } from "../../src/services/addressService";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { orderService } from "../../src/services/orderService";
import { userService } from "../../src/services/userService";
import { subscriptionChangeService } from "../../src/services/subscriptionChangeService";

// Plan changes and address changes (plan v6, slice S3) on a real MongoDB engine: order,
// payment, agent-list rows and history agree after each change. Own database (the other local
// files run in parallel). Only Date is faked; every test sets its own "now".
async function dropDatabase() {
  const db = await getDatabase();
  await db.dropDatabase();
  await closeDatabase();
}

const UID = "local-address-user";
const address = {
  id: "addr-1",
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9000000000",
  houseNumber: "12",
  locality: "Street",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  addressType: "Home",
  isDefault: true,
  isApproved: "approved",
} as Address;

let counter = 0;
let seq = 0;
const nextRequestId = () => `req-local-${Date.now()}-${++seq}`;
const date = (month: string, day: number) => `${month}-${String(day).padStart(2, "0")}`;

/** A whole month of `slots` per day at `price`, from the 1st, nothing delivered. */
async function seedSubscription(
  month = "2026-12",
  days = 31,
  slots: ("morning" | "evening")[] = ["morning"],
  price = 30,
  overrides: Partial<Order> = {},
) {
  const id = `ac-${Date.now()}-${++counter}`;
  const paymentId = `pay-${id}`;
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  for (let day = 1; day <= days; day++) {
    const d = date(month, day);
    deliveryDates[d] = {};
    deliveryStatus[d] = {};
    for (const slot of slots) {
      deliveryDates[d][slot] = 500;
      deliveryStatus[d][slot] = {
        status: "pending",
        quantity: 500,
        quantityKey: "500 ml",
        unitPrice: price,
        deliveredBy: "N/A",
        deliveredAt: null,
        note: "N/A",
      };
    }
  }
  const total = days * slots.length * price;
  const payment: Payment = { id: paymentId, userId: UID, amount: total, method: "cod", success: false, paidAt: null, createdAt: "2026-11-25T06:00:00.000Z" };
  const order = {
    id,
    userId: UID,
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price, totalPrice: total }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": price } },
    totalPrice: total,
    deliveredQuantity: 0,
    deliveredPrice: 0,
    orderDate: "2026-11-25T06:00:00.000Z",
    status: "in-progress",
    requestedStartDate: null,
    activationDate: Date.parse(`${month}-01T00:00:00+05:30`),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0],
    durationDays: days,
    deliveryDates,
    deliveryStatus,
    schedule: { frequency: "daily", startDate: `${month}-01`, endDate: date(month, days) },
    completedAt: null,
    assignedTo: null,
    deliveredBy: null,
    address,
    paymentId,
    paymentDetails: payment,
    ...overrides,
  } as Order;
  await orderRepository.saveOrderAndPayment(order, payment);
  return { id, paymentId, total };
}

const rowsOf = async (orderId: string) =>
  Object.fromEntries((await deliveryRepository.listByOrderId(orderId)).map((r) => [`${r.date}|${r.slot}`, r]));
const change = (orderId: string, change: any, extra: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({ orderId, requesterUid: UID, requesterRole: "user", requestId: nextRequestId(), change, ...extra } as any);
const paymentAmount = async (paymentId: string) => (await paymentRepository.getById(paymentId))!.amount;

/** The rows the order should have, as "date|slot" -> "status/quantity". */
const expectedRows = (order: Order) =>
  Object.fromEntries(
    buildScheduleEntriesForOrder(order).map((r) => [`${r.date}|${r.slot}`, `${r.slotStatus}/${r.quantity}`]),
  );
const storedRows = async (orderId: string) =>
  Object.fromEntries(
    Object.entries(await rowsOf(orderId)).map(([key, r]) => [key, `${r.slotStatus}/${r.quantity}`]),
  );

/**
 * Starts an approval and a cancel together. Both have read the order before either saves.
 * "together": both then save at once. "approval first": the cancel saves after the approval
 * has finished. "cancel first": the approval saves after the cancel was saved.
 */
async function approveAndCancel<A, C>(
  mode: "together" | "approval first" | "cancel first",
  approve: () => Promise<A>,
  cancel: () => Promise<C>,
) {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const meet = async () => {
    arrived += 1;
    if (arrived >= 2) release();
    await open;
  };
  let approvalFinished!: () => void;
  const approvalDone = new Promise<void>((resolve) => (approvalFinished = resolve));
  let cancelFinished!: () => void;
  const cancelSaved = new Promise<void>((resolve) => (cancelFinished = resolve));
  const getById = orderRepository.getById.bind(orderRepository);
  const getByIds = orderRepository.getByIds.bind(orderRepository);
  const save = orderRepository.saveOrderWithPaymentAmount.bind(orderRepository);
  let metById = false;
  let metByIds = false;
  // The cancel reads with getById, the approval with getByIds.
  vi.spyOn(orderRepository, "getById").mockImplementation(async (id) => {
    const order = await getById(id);
    if (!metById) {
      metById = true;
      await meet();
    }
    return order;
  });
  vi.spyOn(orderRepository, "getByIds").mockImplementation(async (ids) => {
    const orders = await getByIds(ids);
    if (!metByIds) {
      metByIds = true;
      await meet();
      if (mode === "cancel first") await cancelSaved;
    }
    return orders;
  });
  vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockImplementation(async (...args) => {
    if (mode === "approval first") await approvalDone;
    await save(...args);
    cancelFinished();
  });
  const [approval, cancelled] = await Promise.allSettled([approve().finally(approvalFinished), cancel()]);
  vi.restoreAllMocks();
  return { approval, cancel: cancelled };
}

describe("plan and address changes on a real MongoDB engine", () => {
  // A plain wrapper, not a spy: vi.restoreAllMocks(), also inside a test, would remove a spy
  // and wipe its recorded calls.
  const realFetch = globalThis.fetch;
  const fetchCalls: unknown[] = [];

  beforeAll(async () => {
    globalThis.fetch = (...args) => {
      fetchCalls.push(args[0]);
      return realFetch(...args);
    };
    assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");
    expect(process.env.MONGODB_DB_NAME).toMatch(/^maha_local_test_/);
    await dropDatabase();
    await initializeMongoSchema();
    // Saving an address needs the user's own record.
    await userService.bootstrapOrGetMe({ uid: UID, email: "local-address@example.com", name: "Local Address", phoneNumber: "", photoURL: "" });
    // The centre and a milk product: 500 ml is 60 at the centre, up to 65 at 10 km.
    await configRepository.setHubLocation({ latitude: 10.97, longitude: 77.05, name: "Hub", highestPriceKm: 10 });
    await productRepository.create({
      id: "milk",
      name: "Milk",
      description: "LOCAL-ONLY",
      mainImage: "https://example.com/p.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      isRecurringOrder: true,
      price: 60,
      originalPrice: 60,
      quantities: { "500 ml": { basePrice: 60, highestPrice: 65, maxDistanceKm: 6, distancePricing: [] } },
    } as never);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T04:30:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // Test users have no notification token, so no push may ever be attempted.
    expect(fetchCalls.splice(0)).toEqual([]);
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await dropDatabase();
  });

  it("daily -> alternate from the 10th: order, payment, rows and history agree, removed dates lose their rows", async () => {
    const { id, paymentId } = await seedSubscription();
    const result = await change(id, { type: "plan", fromDate: "2026-12-10", frequency: "alternate" });
    expect(result).toMatchObject({ changed: true, replayed: false });
    // 31 days before; 9 before the 10th + 11 from the 10th after.
    expect(result.summary).toMatchObject({ deliveriesBefore: 31, deliveriesAfter: 20, totalBefore: 930, totalAfter: 600 });

    const stored = (await orderRepository.getById(id))!;
    expect(stored.revision).toBe(1);
    expect(stored.scheduleVersion).toBe(1);
    expect(stored.schedule).toEqual({ frequency: "alternate", startDate: "2026-12-01", endDate: "2026-12-31", patternStart: "2026-12-10" });
    expect(stored.totalPrice).toBe(600);
    expect(await paymentAmount(paymentId)).toBe(600);
    expect(stored.paymentDetails?.amount).toBe(600);

    // The rows are exactly the rows of the stored order: nothing missing, nothing left over.
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    expect(Object.keys(await rowsOf(id))).toHaveLength(20);
    expect((await rowsOf(id))["2026-12-11|morning"]).toBeUndefined();

    const history = await orderRepository.listChanges(id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ type: "plan", fromDate: "2026-12-10", planBefore: "daily, morning", planAfter: "alternate, morning", totalBefore: 930, totalAfter: 600 });
  });

  it("only 'evening' from the 20th on a daily order, then 'both': rows follow each time", async () => {
    const { id, paymentId } = await seedSubscription();
    await change(id, { type: "plan", fromDate: "2026-12-20", routineType: "evening" });
    let stored = (await orderRepository.getById(id))!;
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    expect((await rowsOf(id))["2026-12-20|morning"]).toBeUndefined();
    expect((await rowsOf(id))["2026-12-20|evening"]).toMatchObject({ slotStatus: "pending", quantity: 500 });
    expect((await rowsOf(id))["2026-12-19|morning"]).toMatchObject({ slotStatus: "pending" });

    vi.setSystemTime(new Date(Date.now() + 60_000));
    await change(id, { type: "plan", fromDate: "2026-12-25", routineType: "both" });
    stored = (await orderRepository.getById(id))!;
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    expect(stored.deliveryDates!["2026-12-25"]).toEqual({ morning: 500, evening: 500 });
    expect(stored.revision).toBe(2);
    expect(await paymentAmount(paymentId)).toBe(stored.totalPrice);
  });

  it("the biggest save, a time slot change that changes every row (65 items), works on the real engine", async () => {
    vi.setSystemTime(new Date("2026-11-30T19:00:00Z")); // 1 Dec 00:30 IST
    const { id, paymentId } = await seedSubscription();
    const result = await change(id, { type: "plan", fromDate: "2026-12-01", routineType: "evening" });
    expect(result.changed).toBe(true);

    const stored = (await orderRepository.getById(id))!;
    expect(stored.totalPrice).toBe(930);
    expect(await paymentAmount(paymentId)).toBe(930);
    const rows = await rowsOf(id);
    expect(Object.keys(rows)).toHaveLength(31);
    expect(Object.keys(rows).every((key) => key.endsWith("|evening"))).toBe(true);
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    expect(await orderRepository.listChanges(id)).toHaveLength(1);
  });

  const placed = (id: string, latitude: string, extra: Partial<Address> = {}) =>
    ({ ...address, id, latitude, longitude: "77.05", ...extra }) as Address;

  it("address change, approved address (D21): 10 x 61 + 21 x 63 = 1,933 on order, payment and rows", async () => {
    vi.setSystemTime(new Date("2027-01-10T14:30:00Z")); // 10 Jan 20:00 IST
    const { id, paymentId } = await seedSubscription("2027-01", 31, ["morning"], 61);
    await userRepository.saveAddress(UID, placed("addr-b", "11.0195"));

    const result = await change(id, { type: "address", addressId: "addr-b" });
    expect(result.summary).toMatchObject({ priceBefore: 61, priceAfter: 63, priceChangedDeliveries: 21, totalBefore: 1891, totalAfter: 1933 });

    const stored = (await orderRepository.getById(id))!;
    expect(stored.totalPrice).toBe(1933);
    expect(await paymentAmount(paymentId)).toBe(1933);
    expect(stored.address.id).toBe("addr-b");
    expect(stored.previousAddresses).toHaveLength(1);
    expect(stored.deliveryStatus!["2027-01-10"].morning?.unitPrice).toBe(61);
    expect(stored.deliveryStatus!["2027-01-11"].morning?.unitPrice).toBe(63);
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    expect(await orderRepository.listChanges(id)).toHaveLength(1);
  });

  it("address change, address waiting (D22): approval on the 12th gives 12 x 61 + 19 x 63 = 1,929", async () => {
    vi.setSystemTime(new Date("2027-01-10T14:30:00Z"));
    const { id, paymentId } = await seedSubscription("2027-01", 31, ["morning"], 61);
    await userRepository.saveAddress(UID, placed("addr-w", "11.0195", { isApproved: "pending", houseNumber: "7B" }));

    const requested = await change(id, { type: "address", addressId: "addr-w" });
    expect(requested.summary).toMatchObject({ needsApproval: true, totalAfter: 1933 });
    let stored = (await orderRepository.getById(id))!;
    // Only the request is saved: address, total, payment and rows stay.
    expect(stored.address.id).toBe("addr-1");
    expect(stored.totalPrice).toBe(1891);
    expect(await paymentAmount(paymentId)).toBe(1891);
    expect(stored.pendingAddressChange?.price).toBe(63);
    expect(await storedRows(id)).toEqual(expectedRows(stored));

    vi.setSystemTime(new Date("2027-01-12T03:30:00Z")); // 12 Jan 09:00 IST
    const approved = await addressService.reviewAddressApproval({
      userId: UID,
      addressId: "addr-w",
      isApproved: "approved",
      orderIds: [],
      reviewedBy: { uid: "admin-1", name: "Admin" },
    });
    expect(approved.addressChangeOrderIds).toEqual([id]);

    stored = (await orderRepository.getById(id))!;
    expect(stored.totalPrice).toBe(1929);
    expect(await paymentAmount(paymentId)).toBe(1929);
    expect(stored.address).toMatchObject({ id: "addr-w", houseNumber: "7B", isApproved: "approved" });
    expect(stored.pendingAddressChange).toBeUndefined();
    expect(stored.deliveryStatus!["2027-01-12"].morning?.unitPrice).toBe(61);
    expect(stored.deliveryStatus!["2027-01-13"].morning?.unitPrice).toBe(63);
    expect(await storedRows(id)).toEqual(expectedRows(stored));
    const types = (await orderRepository.listChanges(id)).map((record) => record.type).sort();
    expect(types).toEqual(["address", "address_requested"]);

    // A repeat of the same decision finds nothing left.
    await expect(
      addressService.reviewAddressApproval({ userId: UID, addressId: "addr-w", isApproved: "approved", orderIds: [] }),
    ).rejects.toMatchObject({ code: "ALREADY_REVIEWED" });
  });

  it("the same requestId twice: one plan change, one history record", async () => {
    const { id } = await seedSubscription();
    const requestId = nextRequestId();
    const body = { type: "plan", fromDate: "2026-12-10", frequency: "alternate" };
    const first = await change(id, body, { requestId });
    const second = await change(id, body, { requestId });
    expect(first.replayed).toBe(false);
    expect(second).toMatchObject({ changed: false, replayed: true });
    expect(await orderRepository.listChanges(id)).toHaveLength(1);
    expect((await orderRepository.getById(id))!.revision).toBe(1);
  });

  it("an admin approves the address while the customer cancels: order and rows agree, whichever wins (20 times)", async () => {
    const winners: Record<string, string[]> = { "together": [], "approval first": [], "cancel first": [] };
    for (let repeat = 0; repeat < 20; repeat++) {
      const mode = (["together", "approval first", "together", "cancel first"] as const)[repeat % 4];
      const pending = { ...address, id: `addr-clash-${repeat}`, isApproved: "pending" } as Address;
      await userRepository.saveAddress(UID, { ...pending, isDefault: false });
      const { id, paymentId } = await seedSubscription("2026-12", 31, ["morning"], 30, {
        status: "pending",
        activationDate: null,
        address: pending,
      });

      const approve = () =>
        addressService.reviewAddressApproval({ userId: UID, addressId: pending.id, isApproved: "approved", orderIds: [id] });
      const { approval, cancel } = await approveAndCancel(mode, approve, () =>
        orderService.cancelOrderCompletely({ orderId: id, requesterUid: UID, requesterRole: "user" }),
      );

      expect(cancel.status).toBe("fulfilled");
      const approvalWon = approval.status === "fulfilled";
      if (approval.status === "rejected") {
        expect(approval.reason).toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
      } else {
        expect(approval.value.processedOrderIds).toEqual([id]);
      }
      const approved = approvalWon ? "approved" : "pending";

      const stored = (await orderRepository.getById(id))!;
      expect(stored.status).toBe("cancelled");
      expect(stored.revision).toBe(approvalWon ? 2 : 1);
      expect(stored.address.isApproved).toBe(approved);
      expect(stored.activationDate).toBe(approvalWon ? Date.parse("2026-12-09T00:00:00+05:30") : null);
      expect((await userRepository.getAddressById(UID, pending.id))!.isApproved).toBe(approved);
      expect(stored.totalPrice).toBe(0);
      expect(stored.paymentDetails?.amount).toBe(0);
      const payment = (await paymentRepository.getById(paymentId))!;
      expect(payment).toMatchObject({ amount: 0, success: false });
      expect((payment as { cancelledAt?: string }).cancelledAt).toBe(stored.cancelledAt);
      const rows = await deliveryRepository.listByOrderId(id);
      expect(rows).toHaveLength(31);
      expect(rows.every((r) => r.orderStatus === "cancelled" && r.addressIsApproved === approved)).toBe(true);
      expect(await storedRows(id)).toEqual(expectedRows(stored));
      expect(await orderRepository.listChanges(id)).toHaveLength(0);

      if (!approvalWon) {
        // Nothing of the refused approval was saved: the admin can try again.
        const rowsBefore = await rowsOf(id);
        await expect(approve()).resolves.toMatchObject({ processedOrderIds: [] });
        expect((await orderRepository.getById(id))!.revision).toBe(1);
        expect((await userRepository.getAddressById(UID, pending.id))!.isApproved).toBe("approved");
        expect((await orderRepository.getById(id))!.status).toBe("cancelled");
        expect(await orderRepository.getById(id)).toEqual(stored);
        expect(await paymentRepository.getById(paymentId)).toEqual(payment);
        expect(await rowsOf(id)).toEqual(rowsBefore);
      }
      winners[mode].push(approvalWon ? "approval" : "cancel");
    }
    expect(winners["approval first"]).toEqual(Array(5).fill("approval"));
    expect(winners["cancel first"]).toEqual(Array(5).fill("cancel"));
  });
});
