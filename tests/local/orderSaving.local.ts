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
import { putItem, updateItem } from "../../src/repositories/baseRepository";
import { addressKeys } from "../../src/models/dynamoKeys";
import { addressService } from "../../src/services/addressService";
import { deliveryRepository } from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { deliveryService } from "../../src/services/deliveryService";
import { orderService } from "../../src/services/orderService";

// Safe order saving (plan v6, S1) on a real DynamoDB engine: (a) two requests that read
// the same order, (d) clashes that never end, (f) rows saved with the order.
// Own table, so it does not clash with the other local test files (they run in parallel).
// Runs before src/ is imported.
vi.hoisted(() => {
  process.env.DYNAMODB_TABLE_NAME = "maha-localOrderSavingTestDb";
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

describe("safe order saving on a real DynamoDB engine", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  beforeAll(async () => {
    assertLocalTarget(env.DYNAMODB_ENDPOINT, env.DYNAMODB_TABLE_NAME);
    expect(env.DYNAMODB_TABLE_NAME).toBe("maha-localOrderSavingTestDb");
    await dropTable();
    await createLocalTable(client, env.DYNAMODB_TABLE_NAME);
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
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    await dropTable();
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
    const { paymentRepository } = await import("../../src/repositories/paymentRepository");
    expect((await paymentRepository.getById(paymentId))!.amount).toBe(total - 30);
  });

  it("(d) a rival writer on every try: 409 ORDER_CHANGED after three tries, nothing of ours saved", async () => {
    const { id, paymentId, total } = await seedSubscription();
    const getById = orderRepository.getById.bind(orderRepository);
    let rivalWrites = 0;
    vi.spyOn(orderRepository, "getById").mockImplementation(async (orderId) => {
      const order = await getById(orderId);
      // Someone else saves right after our read.
      await updateItem({
        Key: { PK: `ORDER#${orderId}`, SK: "METADATA" },
        UpdateExpression: "SET revision = if_not_exists(revision, :zero) + :one",
        ExpressionAttributeValues: { ":zero": 0, ":one": 1 },
      });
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
    const { paymentRepository } = await import("../../src/repositories/paymentRepository");
    expect((await paymentRepository.getById(paymentId))!.amount).toBe(total);
    expect((await rowsOf(id))["2026-12-09|morning"].slotStatus).toBe("pending");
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
    await putItem({ ...pendingAddress, ...addressKeys(UID, pendingAddress.id), entityType: "ADDRESS" });
    const { id, order } = await seedSubscription(5);
    // Make it a waiting order: pending address, pending status.
    const waiting = { ...order, status: "pending", activationDate: null, address: pendingAddress } as Order;
    await putItem({ ...waiting, PK: `ORDER#${id}`, SK: "METADATA", GSI1PK: `USER_ORDERS#${UID}`, GSI1SK: `${order.orderDate}#${id}`, GSI2PK: "ORDER_STATUS#pending", GSI2SK: `${order.orderDate}#${id}`, GSI3PK: "ENTITY#ORDER", GSI3SK: `${order.orderDate}#${id}`, entityType: "ORDER" });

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
});
