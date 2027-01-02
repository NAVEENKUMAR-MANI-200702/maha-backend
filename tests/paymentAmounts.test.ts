import { mockMongoFromLegacyFixtures } from "./helpers/mongoStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docClient } from "../scripts/dynamodb/legacy/dynamodb";
import { Order, Payment } from "../src/models/domain";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";

// Bug 2026-12-15-payment-amounts (reports/bugs/2026-12-15-payment-amounts).
// Reproduces bugs 2, 3 and 4 from the slice 2 emulator run (evidence check12-16).
// docClient.send is replaced by a small in-memory table keyed by PK|SK:
// nothing leaves the process. Records are synthetic, shaped like the
// `local:show` output in check13.txt / check16.txt.

const UID = "user-1";
type Item = Record<string, any>;
let table: Map<string, Item>;

const keyOf = (key: { PK: string; SK: string }) => `${key.PK}|${key.SK}`;

function applySetUpdate(item: Item, expression: string, values: Item) {
  // Supports the only shape the payment code uses: "SET a = :a, b = :b".
  for (const part of expression.replace(/^SET\s+/i, "").split(",")) {
    const [field, placeholder] = part.split("=").map((s) => s.trim());
    item[field] = values[placeholder];
  }
}

function put(item: Item) {
  table.set(keyOf(item as any), structuredClone(item));
}

beforeEach(() => {
  table = new Map();
  mockMongoFromLegacyFixtures(table);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  vi.spyOn(docClient, "send").mockImplementation((async (command: any) => {
    const name = command.constructor.name as string;
    const input = command.input as Item;
    switch (name) {
      case "GetCommand": {
        const item = table.get(keyOf(input.Key));
        return { Item: item ? structuredClone(item) : undefined };
      }
      case "PutCommand":
        put(input.Item);
        return {};
      case "TransactWriteCommand":
        for (const op of input.TransactItems) {
          if (op.Put) put(op.Put.Item);
          if (op.Update) {
            const existing = table.get(keyOf(op.Update.Key));
            if (!existing && op.Update.ConditionExpression) {
              throw new Error("ConditionalCheckFailed");
            }
            const next = existing ?? { ...op.Update.Key };
            applySetUpdate(next, op.Update.UpdateExpression, op.Update.ExpressionAttributeValues);
            table.set(keyOf(op.Update.Key), next);
          }
        }
        return {};
      case "BatchWriteCommand":
        for (const requests of Object.values(input.RequestItems) as any[]) {
          for (const request of requests) {
            if (request.PutRequest) put(request.PutRequest.Item);
          }
        }
        return { UnprocessedItems: {} };
      case "QueryCommand":
        return { Items: [] };
      default:
        return {};
    }
  }) as never);

  put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const address = {
  id: "addr-1",
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9000000000",
  houseNumber: "12",
  locality: "Behind test school",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  addressType: "Home",
  isDefault: true,
  isApproved: "approved",
} as Order["address"];

function seedOrder(order: Order) {
  put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA" });
  put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
}

function storedOrder(id: string): Order {
  return table.get(`ORDER#${id}|METADATA`) as Order;
}
function storedPayment(id: string): Payment {
  return table.get(`PAYMENT#${id}|METADATA`) as Payment;
}

/** One-time order f36b87eb... from check13: paneer 200 g x 2, 180, in-progress, unpaid. */
function oneTimeOrder(): Order {
  const payment = { id: "pay-once", userId: UID, amount: 180, method: "cod", success: false, paidAt: null, createdAt: "2026-12-15T06:30:00.000Z" };
  return {
    id: "order-once",
    userId: UID,
    orderItems: [{ productId: "paneer", productName: "Paneer", quantity: 2, quantityKey: "200 g", price: 90, totalPrice: 180 }],
    totalPrice: 180,
    deliveredQuantity: 0,
    deliveredPrice: 0,
    orderDate: "2026-12-15T06:30:00.000Z",
    status: "in-progress",
    requestedStartDate: null,
    activationDate: Date.parse("2026-12-15T00:00:00+05:30"),
    isRecurring: false,
    recurrenceType: "none",
    completedAt: null,
    assignedTo: null,
    deliveredBy: null,
    address,
    paymentId: "pay-once",
    paymentDetails: payment,
  } as unknown as Order;
}

/**
 * Subscription e79c5214... from check12/13: 500 ml morning 16-31 Dec at 30,
 * 17 Dec changed to 1000 ml at 58 (total 15*30 + 58 = 508), 16 Dec delivered (30).
 */
function subscription(): Order {
  const deliveryDates: Record<string, { morning: number }> = {};
  const deliveryStatus: Record<string, any> = {};
  for (let day = 16; day <= 31; day++) {
    const date = `2026-12-${day}`;
    const big = day === 17;
    deliveryDates[date] = { morning: big ? 1000 : 500 };
    deliveryStatus[date] = {
      morning: {
        status: day === 16 ? "delivered" : "pending",
        quantity: big ? 1000 : 500,
        quantityKey: big ? "1 litre" : "500 ml",
        unitPrice: big ? 58 : 30,
        deliveredBy: day === 16 ? "agent-1" : "N/A",
        deliveredAt: day === 16 ? "2026-12-16T01:00:00.000Z" : null,
        note: day === 16 ? "delivered" : "N/A",
      },
    };
  }
  const payment = { id: "pay-sub", userId: UID, amount: 508, method: "cod", success: false, paidAt: null, createdAt: "2026-12-15T06:35:00.000Z" };
  return {
    id: "order-sub",
    userId: UID,
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, totalPrice: 508 }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": 30, "1 litre": 58 } },
    totalPrice: 508,
    deliveredQuantity: 500,
    deliveredPrice: 30,
    orderDate: "2026-12-15T06:35:00.000Z",
    status: "in-progress",
    requestedStartDate: null,
    activationDate: Date.parse("2026-12-16T00:00:00+05:30"),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: "morning",
    durationDays: 16,
    deliveryDates,
    deliveryStatus,
    deliveredDates: { "2026-12-16": { morning: true } },
    completedAt: null,
    assignedTo: null,
    deliveredBy: "agent-1",
    address,
    paymentId: "pay-sub",
    paymentDetails: payment,
  } as unknown as Order;
}

describe("bug 2: a delivered one-time order must have a payable delivered value", () => {
  it("marking a one-time order delivered sets deliveredPrice to the order total", async () => {
    seedOrder(oneTimeOrder());

    await orderService.markAsDelivered({
      orderId: "order-once",
      delivererId: "admin-1",
      routineType: "both",
      dateString: "2026-12-15",
    });

    const saved = storedOrder("order-once");
    expect(saved.status).toBe("delivered");
    // Payments (Mahaa src/util/pendingPayments.ts:21-23) lists only deliveredPrice > 0.
    expect(saved.deliveredPrice).toBe(180);
  });
});

describe("bug 3: Mark as Paid on a subscription records what was delivered", () => {
  it("records the delivered value (30), not the planned month (508)", async () => {
    seedOrder(subscription());

    const result = await paymentService.updatePaymentStatus({
      orderId: "order-sub",
      userId: UID,
      paymentId: "pay-sub",
      undo: false,
    });

    expect(result.payment.success).toBe(true);
    expect(result.payment.amount).toBe(30);
    expect(storedPayment("pay-sub").amount).toBe(30);
    expect(storedOrder("order-sub").paymentDetails?.amount).toBe(30);
  });

  it("keeps the existing amount when nothing has been delivered yet", async () => {
    const order = subscription();
    order.deliveredPrice = 0;
    seedOrder(order);

    const result = await paymentService.updatePaymentStatus({
      orderId: "order-sub",
      userId: UID,
      paymentId: "pay-sub",
      undo: false,
    });

    expect(result.payment.success).toBe(true);
    expect(result.payment.amount).toBe(508);
  });

  it("undo keeps the amount and sets success false", async () => {
    seedOrder(subscription());
    await paymentService.updatePaymentStatus({
      orderId: "order-sub",
      userId: UID,
      paymentId: "pay-sub",
      undo: false,
    });

    const result = await paymentService.updatePaymentStatus({
      orderId: "order-sub",
      userId: UID,
      paymentId: "pay-sub",
      undo: true,
    });

    expect(result.payment.success).toBe(false);
    expect(result.payment.amount).toBe(30);
    expect(storedPayment("pay-sub").success).toBe(false);
    expect(storedPayment("pay-sub").amount).toBe(30);
  });
});

describe("bug 4: cancelling a subscription reduces the amount to the delivered days", () => {
  it("after cancel with one delivered day, total and payment amount are 30", async () => {
    seedOrder(subscription());

    await orderService.cancelOrderCompletely({
      orderId: "order-sub",
      requesterUid: UID,
      requesterRole: "user",
    });

    const saved = storedOrder("order-sub");
    expect(saved.status).toBe("cancelled");
    expect(saved.totalPrice).toBe(30);
    expect(saved.orderItems[0].totalPrice).toBe(30);
    expect(saved.paymentDetails?.amount).toBe(30);
    expect(storedPayment("pay-sub").amount).toBe(30);
  });

  it("after the payment was marked paid, the payment stays and only the total is reduced", async () => {
    const order = subscription();
    order.paymentDetails = { ...order.paymentDetails!, success: true, paidAt: "2026-12-16T02:00:00.000Z", amount: 30 };
    seedOrder(order);

    await orderService.cancelOrderCompletely({
      orderId: "order-sub",
      requesterUid: UID,
      requesterRole: "user",
    });

    const saved = storedOrder("order-sub");
    expect(saved.status).toBe("cancelled");
    expect(saved.totalPrice).toBe(30);
    expect(saved.paymentDetails?.amount).toBe(30);
    expect(saved.paymentDetails?.success).toBe(true);
    expect(storedPayment("pay-sub").amount).toBe(30);
  });

  it("a paid amount that differs from the delivered value is not rewritten", async () => {
    const order = subscription();
    order.paymentDetails = { ...order.paymentDetails!, success: true, paidAt: "2026-12-16T02:00:00.000Z", amount: 508 };
    seedOrder(order);

    await orderService.cancelOrderCompletely({
      orderId: "order-sub",
      requesterUid: UID,
      requesterRole: "user",
    });

    const saved = storedOrder("order-sub");
    expect(saved.totalPrice).toBe(30);
    expect(saved.paymentDetails?.amount).toBe(508);
    expect(storedPayment("pay-sub").amount).toBe(508);
  });

  it("cancelling a one-time order leaves total and amount unchanged", async () => {
    seedOrder(oneTimeOrder());

    await orderService.cancelOrderCompletely({
      orderId: "order-once",
      requesterUid: UID,
      requesterRole: "user",
    });

    const saved = storedOrder("order-once");
    expect(saved.status).toBe("cancelled");
    expect(saved.totalPrice).toBe(180);
    expect(saved.paymentDetails?.amount).toBe(180);
    expect(storedPayment("pay-once").amount).toBe(180);
  });

  it("cancelling twice gives the same values", async () => {
    seedOrder(subscription());
    const params = { orderId: "order-sub", requesterUid: UID, requesterRole: "user" as const };

    await orderService.cancelOrderCompletely(params);
    await orderService.cancelOrderCompletely(params);

    const saved = storedOrder("order-sub");
    expect(saved.status).toBe("cancelled");
    expect(saved.totalPrice).toBe(30);
    expect(saved.paymentDetails?.amount).toBe(30);
    expect(storedPayment("pay-sub").amount).toBe(30);
  });
});

/** Priya: subscription 16-31 Dec, cancelled on 15 Dec before any delivery. */
function undeliveredSubscription(): Order {
  const order = subscription();
  order.deliveredPrice = 0;
  order.deliveredQuantity = 0;
  order.deliveredDates = {};
  for (const date of Object.keys(order.deliveryStatus ?? {})) {
    order.deliveryStatus![date].morning = { ...order.deliveryStatus![date].morning!, status: "pending", deliveredBy: "N/A", deliveredAt: null, note: "N/A" };
  }
  return order;
}

describe("M1: cancel with nothing delivered closes the payment", () => {
  const cancelParams = { orderId: "order-sub", requesterUid: UID, requesterRole: "user" as const };
  const markPaidParams = { orderId: "order-sub", userId: UID, paymentId: "pay-sub", undo: false };

  it("deliveredPrice 0: keeps the payment and closes it with cancelledAt", async () => {
    seedOrder(undeliveredSubscription());

    await orderService.cancelOrderCompletely(cancelParams);

    const payment = storedPayment("pay-sub");
    const order = storedOrder("order-sub");
    expect(order.status).toBe("cancelled");
    expect(order.totalPrice).toBe(0);
    expect(payment).toBeDefined();
    expect(payment.success).toBe(false);
    expect(payment.amount).toBe(0);
    expect(payment.cancelledAt).toEqual(expect.any(String));
    expect(order.paymentDetails?.cancelledAt).toBe(payment.cancelledAt);
  });

  it("deliveredPrice undefined: same result", async () => {
    const order = undeliveredSubscription();
    delete (order as Partial<Order>).deliveredPrice;
    seedOrder(order);

    await orderService.cancelOrderCompletely(cancelParams);

    const payment = storedPayment("pay-sub");
    expect(storedOrder("order-sub").status).toBe("cancelled");
    expect(payment.success).toBe(false);
    expect(payment.amount).toBe(0);
    expect(payment.cancelledAt).toEqual(expect.any(String));
    expect(storedOrder("order-sub").paymentDetails?.cancelledAt).toBe(payment.cancelledAt);
  });

  it("mark-paid refuses a closed payment with 409 PAYMENT_CANCELLED and writes nothing", async () => {
    seedOrder(undeliveredSubscription());
    await orderService.cancelOrderCompletely(cancelParams);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();

    await expect(paymentService.updatePaymentStatus(markPaidParams)).rejects.toMatchObject({
      statusCode: 409,
      code: "PAYMENT_CANCELLED",
    });

    expect(storedPayment("pay-sub").success).toBe(false);
    expect(storedPayment("pay-sub").paidAt ?? null).toBeNull();
    expect(storedOrder("order-sub").paymentDetails?.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("undo after cancel is rejected with 409", async () => {
    seedOrder(undeliveredSubscription());
    await orderService.cancelOrderCompletely(cancelParams);

    await expect(
      paymentService.updatePaymentStatus({ ...markPaidParams, undo: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("cancelling twice keeps the first cancelledAt", async () => {
    seedOrder(undeliveredSubscription());
    await orderService.cancelOrderCompletely(cancelParams);
    const first = storedPayment("pay-sub").cancelledAt;
    expect(first).toEqual(expect.any(String));

    await new Promise((resolve) => setTimeout(resolve, 5));
    await orderService.cancelOrderCompletely(cancelParams);

    expect(storedPayment("pay-sub").cancelledAt).toBe(first);
    expect(storedOrder("order-sub").paymentDetails?.cancelledAt).toBe(first);
  });

  it("regression: partial delivery (30) is not closed and can be marked paid", async () => {
    seedOrder(subscription());
    await orderService.cancelOrderCompletely(cancelParams);

    expect(storedPayment("pay-sub").amount).toBe(30);
    expect(storedPayment("pay-sub").cancelledAt).toBeUndefined();
    expect(storedOrder("order-sub").paymentDetails?.cancelledAt).toBeUndefined();

    const result = await paymentService.updatePaymentStatus(markPaidParams);
    expect(result.payment.success).toBe(true);
    expect(result.payment.amount).toBe(30);
  });

  it("regression: a paid subscription with nothing delivered leaves the payment untouched", async () => {
    const order = undeliveredSubscription();
    order.paymentDetails = { ...order.paymentDetails!, success: true, paidAt: "2026-12-15T07:00:00.000Z", amount: 508 };
    seedOrder(order);

    await orderService.cancelOrderCompletely(cancelParams);

    const payment = storedPayment("pay-sub");
    expect(payment.success).toBe(true);
    expect(payment.amount).toBe(508);
    expect(payment.cancelledAt).toBeUndefined();
    expect(storedOrder("order-sub").paymentDetails?.cancelledAt).toBeUndefined();
  });

  // Until 2027-01-02 it stayed open, and the dashboard counted it as unpaid.
  it("a cancelled one-time order closes its payment too; the amount stays", async () => {
    seedOrder(oneTimeOrder());

    await orderService.cancelOrderCompletely({ orderId: "order-once", requesterUid: UID, requesterRole: "user" });

    expect(storedPayment("pay-once").amount).toBe(180);
    expect(storedPayment("pay-once").cancelledAt).toEqual(expect.any(String));
    expect(storedOrder("order-once").paymentDetails?.cancelledAt).toBe(storedPayment("pay-once").cancelledAt);
  });
});
