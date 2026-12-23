import {
  DeleteTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertLocalTarget } from "../../scripts/local/localEnv";
import { createLocalTable } from "../../scripts/local/table";
import { env } from "../../src/config/env";
import { Address, Order, Payment } from "../../src/models/domain";
import { putItem } from "../../src/repositories/baseRepository";
import { deliveryRepository } from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { orderService } from "../../src/services/orderService";
import { subscriptionChangeService } from "../../src/services/subscriptionChangeService";

// Day changes (plan v6, S2) on a real DynamoDB engine: order, payment, rows and history
// agree after skip, add and move; double tap; the history record's failed condition is not
// taken for an order clash or a missing payment. Own table (the other local files run in
// parallel). "Now" is 7 Dec 2026 10:00 IST (only Date is faked).
vi.hoisted(() => {
  process.env.DYNAMODB_TABLE_NAME = "maha-localSubscriptionChangeTestDb";
});

const client = new DynamoDBClient({
  region: env.AWS_REGION,
  endpoint: env.DYNAMODB_ENDPOINT,
});

async function dropTable() {
  try {
    await client.send(new DeleteTableCommand({ TableName: env.DYNAMODB_TABLE_NAME }));
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
}

const UID = "local-change-user";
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

/** 1-31 Dec 2026, 500 ml at 30, `slots` per day, 1 Dec delivered. */
async function seedSubscription(slots: ("morning" | "evening")[] = ["morning"]) {
  const id = `sc-${Date.now()}-${++counter}`;
  const paymentId = `pay-${id}`;
  const deliveryDates: NonNullable<Order["deliveryDates"]> = {};
  const deliveryStatus: NonNullable<Order["deliveryStatus"]> = {};
  for (let day = 1; day <= 31; day++) {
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
    }
  }
  const total = 31 * slots.length * 30;
  const payment: Payment = { id: paymentId, userId: UID, amount: total, method: "cod", success: false, paidAt: null, createdAt: "2026-11-30T06:00:00.000Z" };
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
    durationDays: 31,
    deliveryDates,
    deliveryStatus,
    deliveredDates: { "2026-12-01": { morning: true } },
    schedule: { frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31" },
    completedAt: null,
    assignedTo: null,
    deliveredBy: "agent-1",
    address,
    paymentId,
    paymentDetails: payment,
  } as Order;
  await orderRepository.saveOrderAndPayment(order, payment);
  return { id, paymentId, total };
}

const rowsOf = async (orderId: string) =>
  Object.fromEntries((await deliveryRepository.listByOrderId(orderId)).map((r) => [`${r.date}|${r.slot}`, r]));
const change = (orderId: string, change: any, extra: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({ orderId, requesterUid: UID, requesterRole: "user", requestId: nextRequestId(), change, ...extra } as any);
const paymentAmount = async (paymentId: string) => (await paymentRepository.getById(paymentId))!.amount;

describe("day changes on a real DynamoDB engine", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  beforeAll(async () => {
    assertLocalTarget(env.DYNAMODB_ENDPOINT, env.DYNAMODB_TABLE_NAME);
    expect(env.DYNAMODB_TABLE_NAME).toBe("maha-localSubscriptionChangeTestDb");
    await dropTable();
    await createLocalTable(client, env.DYNAMODB_TABLE_NAME);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T04:30:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // Test users have no notification token, so no push may ever be attempted.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    await dropTable();
  });

  it("skip, add an extra evening and move: order, payment, rows and history agree", async () => {
    const { id, paymentId, total } = await seedSubscription();

    const skipped = await change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] });
    expect(skipped).toMatchObject({ changed: true, replayed: false });
    expect(skipped.summary).toMatchObject({ totalBefore: total, totalAfter: total - 30 });

    vi.setSystemTime(new Date(Date.now() + 60_000));
    await change(id, { type: "add", date: "2026-12-11", slots: ["evening"] });
    vi.setSystemTime(new Date(Date.now() + 60_000));
    // 10 Dec is skipped, so it is free: move the 12th there.
    await change(id, { type: "move", fromDate: "2026-12-12", toDate: "2026-12-10", slots: ["morning"] });

    const stored = (await orderRepository.getById(id))!;
    expect(stored.revision).toBe(3);
    expect(stored.scheduleVersion).toBe(3);
    expect(stored.totalPrice).toBe(total - 30 + 30);
    expect(await paymentAmount(paymentId)).toBe(stored.totalPrice);
    expect(stored.paymentDetails?.amount).toBe(stored.totalPrice);

    expect(stored.deliveryDates!["2026-12-10"].morning).toBe(500);
    expect(stored.deliveryStatus!["2026-12-10"].morning).toMatchObject({ status: "pending", movedFrom: "2026-12-12" });
    expect(stored.deliveryDates!["2026-12-12"].morning).toBe(0);
    expect(stored.deliveryStatus!["2026-12-12"].morning).toMatchObject({ status: "skipped", note: "moved", movedTo: "2026-12-10" });
    expect(stored.deliveryDates!["2026-12-11"]).toEqual({ morning: 500, evening: 500 });

    const rows = await rowsOf(id);
    expect(rows["2026-12-10|morning"]).toMatchObject({ slotStatus: "pending", quantity: 500 });
    expect(rows["2026-12-12|morning"]).toMatchObject({ slotStatus: "skipped" });
    expect(rows["2026-12-11|evening"]).toMatchObject({ slotStatus: "pending", quantity: 500 });
    expect(Object.keys(rows)).toHaveLength(32);

    const history = await orderRepository.listChanges(id);
    expect(history.map((record) => record.type)).toEqual(["move", "add", "skip"]);
    expect(history[0]).toMatchObject({ removed: [{ date: "2026-12-12", slot: "morning" }], added: [{ date: "2026-12-10", slot: "morning" }], byRole: "customer" });
    expect(history[0]).not.toHaveProperty("PK");
  });

  it("history records do not appear in the order lists", async () => {
    const { id } = await seedSubscription();
    await change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] });
    const orders = await orderService.listAllOrdersForUser(UID);
    expect(orders.filter((order) => order.id === id)).toHaveLength(1);
    expect(orders.every((order) => order.userId === UID && Array.isArray(order.orderItems))).toBe(true);
  });

  it("the same requestId twice: one change, one history record", async () => {
    const { id, total } = await seedSubscription();
    const requestId = nextRequestId();
    const first = await change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] }, { requestId });
    const second = await change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] }, { requestId });
    expect(first.replayed).toBe(false);
    expect(second).toMatchObject({ changed: false, replayed: true });
    expect((await orderRepository.listChanges(id))).toHaveLength(1);
    expect((await orderRepository.getById(id))!.revision).toBe(1);
    expect((await orderRepository.getById(id))!.totalPrice).toBe(total - 30);
  });

  it("two taps at the same moment: one change, one history record", async () => {
    const { id, total } = await seedSubscription();
    const requestId = nextRequestId();
    const [a, b] = await Promise.all([
      change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] }, { requestId }),
      change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] }, { requestId }),
    ]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(await orderRepository.listChanges(id)).toHaveLength(1);
    const stored = (await orderRepository.getById(id))!;
    expect(stored.revision).toBe(1);
    expect(stored.totalPrice).toBe(total - 30);
  });

  it("only the history record clashes: a replay, not a clash; the order is not saved", async () => {
    const { id } = await seedSubscription();
    const requestId = nextRequestId();
    const getById = orderRepository.getById.bind(orderRepository);
    let wrote = false;
    vi.spyOn(orderRepository, "getById").mockImplementation(async (orderId) => {
      const order = await getById(orderId);
      if (!wrote) {
        wrote = true;
        // Someone wrote the history record of this request between our read and our save.
        await putItem({ PK: `ORDER#${id}`, SK: `CHANGE#${requestId}`, entityType: "ORDER_CHANGE", id: requestId, orderId: id, type: "skip", at: "2026-12-07T04:29:00.000Z", byUid: UID, byRole: "customer", removed: [], added: [], totalBefore: 1, totalAfter: 1 });
      }
      return order;
    });

    const result = await change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] }, { requestId });

    expect(result).toMatchObject({ changed: false, replayed: true });
    vi.restoreAllMocks();
    expect((await orderRepository.getById(id))!.revision).toBeUndefined();
    expect((await orderRepository.getById(id))!.deliveryStatus!["2026-12-10"].morning!.status).toBe("pending");
  });

  it("a missing payment is still the database error, not a replay and not a clash", async () => {
    const { id, paymentId } = await seedSubscription();
    await client.send(new (await import("@aws-sdk/client-dynamodb")).DeleteItemCommand({
      TableName: env.DYNAMODB_TABLE_NAME,
      Key: { PK: { S: `PAYMENT#${paymentId}` }, SK: { S: "METADATA" } },
    }));

    await expect(change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] })).rejects.toMatchObject({ name: "TransactionCanceledException" });

    expect((await orderRepository.getById(id))!.revision).toBeUndefined();
    expect(await orderRepository.listChanges(id)).toHaveLength(0);
  });

  it("the largest save (move both slots of a date) is 7 items and works on the real engine", async () => {
    const { id } = await seedSubscription(["morning", "evening"]);
    const stored = (await orderRepository.getById(id))!;
    // Free the target date first (skip both slots), then move onto it.
    await change(id, { type: "skip", date: "2026-12-20", slots: ["morning", "evening"] });
    const result = await change(id, { type: "move", fromDate: "2026-12-21", toDate: "2026-12-20", slots: ["morning", "evening"] });
    expect(result.changed).toBe(true);
    const after = (await orderRepository.getById(id))!;
    expect(after.deliveryDates!["2026-12-20"]).toEqual({ morning: 500, evening: 500 });
    expect(after.deliveryDates!["2026-12-21"]).toEqual({ morning: 0, evening: 0 });
    expect(after.totalPrice).toBe(stored.totalPrice - 60);
    const rows = await rowsOf(id);
    expect(rows["2026-12-20|evening"].slotStatus).toBe("pending");
    expect(rows["2026-12-21|evening"].slotStatus).toBe("skipped");
  });

  it("after the cut-off the change is refused and nothing is saved", async () => {
    const { id } = await seedSubscription();
    vi.setSystemTime(new Date("2026-12-09T19:30:00Z")); // 10 Dec 01:00 IST
    await expect(change(id, { type: "skip", date: "2026-12-10", slots: ["morning"] })).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
    expect((await orderRepository.getById(id))!.revision).toBeUndefined();
    expect(await orderRepository.listChanges(id)).toHaveLength(0);
  });
});
