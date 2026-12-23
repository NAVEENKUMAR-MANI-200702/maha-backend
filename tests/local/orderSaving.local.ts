import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertLocalTarget } from "../../scripts/local/localEnv";
import { closeDatabase, collection, getDatabase } from "../../src/config/mongodb";
import { initializeMongoSchema } from "../../src/models/mongoSchema";
import { Address, Order, Payment } from "../../src/models/domain";
import { addressService } from "../../src/services/addressService";
import { deliveryRepository } from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { deliveryService } from "../../src/services/deliveryService";
import { orderService } from "../../src/services/orderService";
import { paymentService } from "../../src/services/paymentService";

// Safe order saving (plan v6, S1) on a real MongoDB engine: (a) two requests that read
// the same order, (d) clashes that never end, (f) rows saved with the order.
// Own database (see setupEnv.ts), so it does not clash with the other local test files
// (they run in parallel).
async function dropDatabase() {
  const db = await getDatabase();
  await db.dropDatabase();
  await closeDatabase();
}

const UID = "local-order-saving-user";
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

/** A subscription of `days` days from 2026-12-01, `slots` per day, 30 per delivery, the first day delivered. */
async function seedSubscription(days = 16, slots: ("morning" | "evening")[] = ["morning"]) {
  const id = `os-${Date.now()}-${++counter}`;
  const paymentId = `pay-${id}`;
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  const deliveredDates: NonNullable<Order["deliveredDates"]> = {};
  for (let day = 1; day <= days; day++) {
    const date = `2026-12-${String(day).padStart(2, "0")}`;
    deliveryDates[date] = {};
    deliveryStatus[date] = {};
    for (const slot of slots) {
      const delivered = day === 1 && slot === "morning";
      deliveryDates[date][slot] = 500;
      deliveryStatus[date][slot] = {
        status: delivered ? "delivered" : "pending",
        quantity: 500,
        quantityKey: "500 ml",
        unitPrice: 30,
        deliveredBy: delivered ? "agent-1" : "N/A",
        deliveredAt: delivered ? "2026-12-01T01:00:00.000Z" : null,
        note: delivered ? "delivered" : "N/A",
      };
      if (delivered) deliveredDates[date] = { morning: true };
    }
  }
  const total = days * slots.length * 30;
  const payment: Payment = {
    id: paymentId,
    userId: UID,
    amount: total,
    method: "cod",
    success: false,
    paidAt: null,
    createdAt: "2026-11-30T06:00:00.000Z",
  };
  const order = {
    id,
    userId: UID,
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, totalPrice: total }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": 30 } },
    totalPrice: total,
    deliveredQuantity: 500,
    deliveredPrice: 30,
    orderDate: "2026-11-30T06:00:00.000Z",
    status: "in-progress",
    requestedStartDate: null,
    activationDate: Date.parse("2026-12-01T00:00:00+05:30"),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0],
    durationDays: days,
    deliveryDates,
    deliveryStatus,
    deliveredDates,
    completedAt: null,
    assignedTo: null,
    deliveredBy: "agent-1",
    address,
    paymentId,
    paymentDetails: payment,
  } as Order;
  // The rows are saved with the new order (no separate sync).
  await orderRepository.saveOrderAndPayment(order, payment);
  return { id, paymentId, total, order };
}

const skip = (orderId: string, selectedDate: string) =>
  orderService.skipDeliverySlot({ orderId, requesterUid: UID, requesterRole: "user", routineType: "morning", selectedDate });
const deliver = (orderId: string, date: string) =>
  deliveryService.updateDeliveryBatch({ orderIds: [orderId], date, slot: "morning", outcome: "delivered", agentId: "agent-1", agentName: "Agent" });
const rowsOf = async (orderId: string) =>
  Object.fromEntries((await deliveryRepository.listByOrderId(orderId)).map((r) => [`${r.date}|${r.slot}`, r]));

/** Both requests read before either saves: the first two reads wait for each other. */
function bothReadFirst() {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const meet = async () => {
    arrived += 1;
    if (arrived >= 2) release();
    await open;
  };
  const getById = orderRepository.getById.bind(orderRepository);
  const getByIds = orderRepository.getByIds.bind(orderRepository);
  let metById = false;
  let metByIds = false;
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
    }
    return orders;
  });
}

/**
 * A skip and a paid mark that have both read the order wait for each other just before saving.
 * "together": both saves then start at once. "skip first" / "paid first": the other save only
 * starts after that one has finished.
 */
function meetBeforeSaving(mode: "together" | "skip first" | "paid first") {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  let firstSaved!: () => void;
  const winnerSaved = new Promise<void>((resolve) => (firstSaved = resolve));
  const gate = async (name: "skip first" | "paid first", save: () => Promise<void>) => {
    arrived += 1;
    if (arrived >= 2) release();
    await open;
    if (mode !== "together" && mode !== name) await winnerSaved;
    try {
      await save();
    } finally {
      if (mode === name) firstSaved();
    }
  };
  const saveSkip = orderRepository.saveOrderWithPaymentAmount.bind(orderRepository);
  const savePaid = paymentRepository.updateOrderAndPaymentStatus.bind(paymentRepository);
  let metSkip = false;
  let metPaid = false;
  vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockImplementation(async (...args) => {
    if (metSkip) return saveSkip(...args);
    metSkip = true;
    await gate("skip first", () => saveSkip(...args));
  });
  vi.spyOn(paymentRepository, "updateOrderAndPaymentStatus").mockImplementation(async (...args) => {
    if (metPaid) return savePaid(...args);
    metPaid = true;
    await gate("paid first", () => savePaid(...args));
  });
}

describe("safe order saving on a real MongoDB engine", () => {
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
  });

  beforeEach(() => {
    // The day changes have a cut-off (plan v6, S2): the December dates used here must lie
    // ahead of "now". Only Date is faked.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T04:30:00Z"));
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

  it("(a) customer skip and agent deliver read the same order: both are saved, money and rows right", async () => {
    const { id, paymentId, total } = await seedSubscription();
    bothReadFirst();

    const [skipped, delivered] = await Promise.all([skip(id, "2026-12-09"), deliver(id, "2026-12-08")]);

    expect(skipped.changed).toBe(true);
    expect(delivered.updatedIds).toEqual([id]);
    vi.restoreAllMocks();
    const saved = (await orderRepository.getById(id))!;
    expect(saved.deliveryStatus!["2026-12-08"].morning!.status).toBe("delivered");
    expect(saved.deliveryStatus!["2026-12-09"].morning!.status).toBe("skipped");
    expect(saved.deliveredPrice).toBe(60);
    expect(saved.totalPrice).toBe(total - 30);
    expect(saved.paymentDetails?.amount).toBe(total - 30);
    expect(saved.revision).toBe(2);
    const rows = await rowsOf(id);
    expect(rows["2026-12-08|morning"].slotStatus).toBe("delivered");
    expect(rows["2026-12-09|morning"].slotStatus).toBe("skipped");
    expect(Object.keys(rows)).toHaveLength(16);
    expect((await orderRepository.listChanges(id)).map((record) => record.type)).toEqual(["skip"]);
    expect((await paymentRepository.getById(paymentId))!.amount).toBe(total - 30);
  });

  it("(d) a rival writer on every try: 409 ORDER_CHANGED after three tries, nothing of ours saved", async () => {
    const { id, paymentId, total } = await seedSubscription();
    const getById = orderRepository.getById.bind(orderRepository);
    let rivalWrites = 0;
    vi.spyOn(orderRepository, "getById").mockImplementation(async (orderId) => {
      const order = await getById(orderId);
      // Someone else saves right after our read.
      await (await collection("orders")).updateOne({ id: orderId }, { $inc: { revision: 1 } });
      rivalWrites += 1;
      return order;
    });

    await expect(skip(id, "2026-12-09")).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });

    expect(rivalWrites).toBe(3);
    vi.restoreAllMocks();
    const saved = (await orderRepository.getById(id))!;
    expect(saved.revision).toBe(3);
    expect(saved.deliveryStatus!["2026-12-09"].morning!.status).toBe("pending");
    expect(saved.totalPrice).toBe(total);
    expect((await paymentRepository.getById(paymentId))!.amount).toBe(total);
    expect((await rowsOf(id))["2026-12-09|morning"].slotStatus).toBe("pending");
    expect(await orderRepository.listChanges(id)).toHaveLength(0);
  });

  it("(f) a removed date loses its row, a changed slot changes its row, in the order's own save", async () => {
    const { id } = await seedSubscription();
    const before = (await orderRepository.getById(id))!;
    expect(Object.keys(await rowsOf(id))).toHaveLength(16);

    const { "2026-12-10": _gone, ...dates } = before.deliveryDates!;
    const { "2026-12-10": _goneStatus, ...statuses } = before.deliveryStatus!;
    await orderRepository.saveOrder({ ...before, deliveryDates: dates, deliveryStatus: statuses }, { previous: before });

    const rows = await rowsOf(id);
    expect(rows["2026-12-10|morning"]).toBeUndefined();
    expect(Object.keys(rows)).toHaveLength(15);
    expect((await orderRepository.getById(id))!.revision).toBe(1);
  });

  it("(i) a new subscription is saved with its rows (31 days, two slots: 62 rows + order + payment in one transaction)", async () => {
    const { id } = await seedSubscription(31, ["morning", "evening"]);
    const rows = Object.values(await rowsOf(id));
    expect(rows).toHaveLength(62);
    expect(rows.find((r) => r.date === "2026-12-01" && r.slot === "morning")!.slotStatus).toBe("delivered");
  });

  it("(i) approval: the order is approved and its rows follow (approved address, in-progress order)", async () => {
    const pendingAddress = { ...address, id: "addr-pending", isApproved: "pending" } as Address;
    await (await collection("addresses")).insertOne({ ...pendingAddress, userId: UID });
    const { id, order } = await seedSubscription(5);
    // Make it a waiting order: pending address, pending status.
    const waiting = { ...order, status: "pending", activationDate: null, address: pendingAddress } as Order;
    await (await collection("orders")).replaceOne({ id }, { ...waiting });

    const result = await addressService.reviewAddressApproval({ userId: UID, addressId: pendingAddress.id, isApproved: "approved", orderIds: [id] });

    expect(result.processedOrderIds).toEqual([id]);
    const saved = (await orderRepository.getById(id))!;
    expect(saved.status).toBe("in-progress");
    expect(saved.revision).toBe(1);
    const rows = Object.values(await rowsOf(id));
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.addressIsApproved === "approved" && r.orderStatus === "in-progress")).toBe(true);
  });

  it("(f) a 31-day subscription with two slots is cancelled in one transaction (62 rows + order + payment)", async () => {
    const { id } = await seedSubscription(31, ["morning", "evening"]);
    expect(Object.keys(await rowsOf(id))).toHaveLength(62);

    const cancelled = await orderService.cancelOrderCompletely({ orderId: id, requesterUid: UID, requesterRole: "user" });

    expect(cancelled.status).toBe("cancelled");
    const rows = Object.values(await rowsOf(id));
    expect(rows).toHaveLength(62);
    expect(rows.every((r) => r.orderStatus === "cancelled")).toBe(true);
    expect((await orderRepository.getById(id))!.totalPrice).toBe(30);
  });

  it("(c) paid mark and skip at the same moment: one consistent order and payment, whichever wins", async () => {
    const winners: Record<string, string[]> = { "together": [], "skip first": [], "paid first": [] };
    for (let repeat = 0; repeat < 12; repeat++) {
      const mode = (["together", "skip first", "together", "paid first"] as const)[repeat % 4];
      const { id, paymentId, total } = await seedSubscription();
      // Nothing delivered: the paid mark records the payment's current amount, so a lost skip shows.
      await (await collection("orders")).updateOne({ id }, { $set: { deliveredPrice: 0 } });
      meetBeforeSaving(mode);

      const [skipped, paid] = await Promise.allSettled([
        skip(id, "2026-12-09"),
        paymentService.updatePaymentStatus({ orderId: id, userId: UID, paymentId, undo: false }),
      ]);
      vi.restoreAllMocks();

      expect(paid.status).toBe("fulfilled");
      const skipWon = skipped.status === "fulfilled";
      const amount = skipWon ? total - 30 : total;
      if (skipped.status === "rejected") {
        expect(skipped.reason).toMatchObject({ statusCode: 409, code: "ORDER_PAID" });
      } else {
        expect(skipped.value.changed).toBe(true);
      }
      const saved = (await orderRepository.getById(id))!;
      expect(saved.revision).toBe(skipWon ? 2 : 1);
      expect(saved.deliveryStatus!["2026-12-09"].morning!.status).toBe(skipWon ? "skipped" : "pending");
      expect(saved.totalPrice).toBe(amount);
      expect(saved.paymentDetails).toMatchObject({ amount, success: true });
      const payment = (await paymentRepository.getById(paymentId))!;
      expect(payment).toMatchObject({ amount, success: true });
      expect(payment.paidAt).toBe(saved.paymentDetails!.paidAt);
      const rows = await rowsOf(id);
      expect(Object.keys(rows)).toHaveLength(16);
      expect(rows["2026-12-09|morning"].slotStatus).toBe(skipWon ? "skipped" : "pending");
      expect(await orderRepository.listChanges(id)).toHaveLength(skipWon ? 1 : 0);
      winners[mode].push(skipWon ? "skip" : "paid");
    }
    expect(winners["skip first"]).toEqual(["skip", "skip", "skip"]);
    expect(winners["paid first"]).toEqual(["paid", "paid", "paid"]);
  });
});
