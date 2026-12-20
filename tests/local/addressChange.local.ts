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
import {
  buildScheduleEntriesForOrder,
  deliveryRepository,
} from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { subscriptionChangeService } from "../../src/services/subscriptionChangeService";

// Plan changes and address changes (plan v6, slice S3) on a real DynamoDB engine: order,
// payment, agent-list rows and history agree after each change. Own table (the other local
// files run in parallel). Only Date is faked; every test sets its own "now".
vi.hoisted(() => {
  process.env.DYNAMODB_TABLE_NAME = "maha-localAddressChangeTestDb";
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

describe("plan and address changes on a real DynamoDB engine", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  beforeAll(async () => {
    assertLocalTarget(env.DYNAMODB_ENDPOINT, env.DYNAMODB_TABLE_NAME);
    expect(env.DYNAMODB_TABLE_NAME).toBe("maha-localAddressChangeTestDb");
    await dropTable();
    await createLocalTable(client, env.DYNAMODB_TABLE_NAME);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T04:30:00Z"));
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
});
