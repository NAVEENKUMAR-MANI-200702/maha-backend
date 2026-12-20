import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Order } from "../src/models/domain";
import { deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { addressService } from "../src/services/addressService";
import { deliveryService } from "../src/services/deliveryService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";
import { transactWrite } from "../src/repositories/baseRepository";
import { cancelled, installMemoryTable, Item, MemoryTable } from "./helpers/memoryTable";

// Safe order saving (plan v6, slice S1). Two requests that read the same order must not
// overwrite each other, rows of the agent's list are saved with the order, and the
// approval day is an IST day. The in-memory table lets a test make "another request"
// save between this request's read and its save (table.onTransact).

const UID = "user-1";
let table: MemoryTable;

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
  table.put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA" });
  table.put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
}
const storedOrder = (id: string) => table.get(`ORDER#${id}`) as Order & Item;
const storedPayment = (id: string) => table.get(`PAYMENT#${id}`) as Item;
const row = (date: string, slot: string) => table.get(`SCHEDULE#${date}#${slot}`, "ORDER#order-sub");

/** Subscription 16-31 Dec, 500 ml morning at 30, 17 Dec 1 litre at 58 (total 508), 16 Dec delivered. */
function subscription(id = "order-sub", paymentId = "pay-sub"): Order {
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
  const payment = { id: paymentId, userId: UID, amount: 508, method: "cod", success: false, paidAt: null, createdAt: "2026-12-15T06:35:00.000Z" };
  return {
    id,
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
    paymentId,
    paymentDetails: payment,
  } as unknown as Order;
}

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

const skip = (orderId = "order-sub", selectedDate = "2026-12-19") =>
  orderService.skipDeliverySlot({ orderId, requesterUid: UID, requesterRole: "user", routineType: "morning", selectedDate });
const agentDeliver = (orderIds: string[], date = "2026-12-18") =>
  deliveryService.updateDeliveryBatch({ orderIds, date, slot: "morning", outcome: "delivered", agentId: "agent-1", agentName: "Agent" });
const markPaid = () =>
  paymentService.updatePaymentStatus({ orderId: "order-sub", userId: UID, paymentId: "pay-sub", undo: false });
const cancelOrder = () =>
  orderService.cancelOrderCompletely({ orderId: "order-sub", requesterUid: UID, requesterRole: "user" });

/** Runs `work` once, the first time an order is saved: "someone else saves in between". */
function onceAtFirstSave(work: () => Promise<unknown>) {
  let done = false;
  table.onTransact = async () => {
    if (done) return;
    done = true;
    table.onTransact = undefined;
    await work();
  };
}

/** Another writer changes the stored order directly on every attempt: a clash that never ends. */
function bumpOrderOnEverySave(orderId: string) {
  table.onTransact = async () => {
    const stored = storedOrder(orderId);
    table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
  };
}

let notifyAdmins: any;
let notifyUser: any;
let getById: any;

beforeEach(() => {
  // The day changes have a cut-off (plan v6, S2): the dates below must lie ahead of "now".
  // Only Date is faked, so the retry waits still use real timers.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  table = installMemoryTable();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: "ExponentPushToken[test]" });
  notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
  getById = vi.spyOn(orderRepository, "getById");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("(a) two requests read the same order", () => {
  it("customer skip + agent deliver: both are saved, the money is right, notifications go out once", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await agentDeliver(["order-sub"]);
    });

    const result = await skip();

    expect(result.changed).toBe(true);
    const saved = storedOrder("order-sub");
    // The agent's delivery of 18 Dec survived the customer's skip of 19 Dec.
    expect(saved.deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    expect(saved.deliveredDates!["2026-12-18"].morning).toBe(true);
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
    expect(saved.deliveredPrice).toBe(60);
    // 508 minus the skipped 30.
    expect(saved.totalPrice).toBe(478);
    expect(saved.paymentDetails?.amount).toBe(478);
    expect(storedPayment("pay-sub").amount).toBe(478);
    expect(saved.revision).toBe(2);
    // The retry read the order again, and told the admins once.
    expect(getById).toHaveBeenCalledTimes(2);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("the agent's delivery is not undone by a late save of the customer (rows too)", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await agentDeliver(["order-sub"]);
    });

    await skip();

    expect(row("2026-12-18", "morning")).toMatchObject({ slotStatus: "delivered" });
    expect(row("2026-12-19", "morning")).toMatchObject({ slotStatus: "skipped" });
  });
});

describe("(b) other pairs of writers", () => {
  // Plan v6, S2 (D24): a subscription that is marked as paid cannot be skipped any more.
  // So when the paid mark lands between the skip's read and save, the retry reads the paid
  // order and refuses; nothing of the paid mark is lost. (Before S2 both were saved.)
  it("customer skip + mark paid in between: the paid mark stays, the retry refuses the skip (ORDER_PAID)", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await markPaid();
    });

    await expect(skip()).rejects.toMatchObject({ statusCode: 409, code: "ORDER_PAID" });

    const saved = storedOrder("order-sub");
    expect(saved.paymentDetails?.success).toBe(true);
    expect(storedPayment("pay-sub").success).toBe(true);
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("pending");
    expect(saved.revision).toBe(1);
    // Paying sets the amount to the delivered value (30); the refused skip did not touch it.
    expect(storedPayment("pay-sub").amount).toBe(30);
    expect(saved.paymentDetails?.amount).toBe(30);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("mark paid + customer skip in between: the skip is saved first, then the paid mark; both stay", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await skip();
    });

    await markPaid();

    const saved = storedOrder("order-sub");
    expect(saved.paymentDetails?.success).toBe(true);
    expect(storedPayment("pay-sub").success).toBe(true);
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
    expect(saved.revision).toBe(2);
    // The order and its payment record agree.
    expect(saved.paymentDetails?.amount).toBe(storedPayment("pay-sub").amount);
    expect(storedPayment("pay-sub").amount).toBe(30);
  });

  it("cancel + agent deliver: the cancelled order is billed for both deliveries", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await agentDeliver(["order-sub"]);
    });

    await cancelOrder();

    const saved = storedOrder("order-sub");
    expect(saved.status).toBe("cancelled");
    expect(saved.deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    expect(saved.deliveredPrice).toBe(60);
    expect(saved.totalPrice).toBe(60);
    expect(saved.paymentDetails?.amount).toBe(60);
    expect(storedPayment("pay-sub").amount).toBe(60);
    // Rows follow the order status: every row now says cancelled.
    expect(row("2026-12-18", "morning")).toMatchObject({ slotStatus: "delivered", orderStatus: "cancelled" });
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("agent deliver + customer skip on the same order the other way round", async () => {
    seedOrder(subscription());
    onceAtFirstSave(async () => {
      await skip();
    });

    const result = await agentDeliver(["order-sub"]);

    expect(result.updatedIds).toEqual(["order-sub"]);
    expect(result.conflictIds).toEqual([]);
    const saved = storedOrder("order-sub");
    expect(saved.deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
    expect(saved.totalPrice).toBe(478);
    expect(saved.revision).toBe(2);
  });
});

describe("(c) revision", () => {
  it("an order without revision gets 1, then 2", async () => {
    seedOrder(subscription());
    expect(storedOrder("order-sub").revision).toBeUndefined();

    await skip("order-sub", "2026-12-19");
    expect(storedOrder("order-sub").revision).toBe(1);

    await skip("order-sub", "2026-12-20");
    expect(storedOrder("order-sub").revision).toBe(2);
  });

  it("a one-time order is also counted", async () => {
    seedOrder(oneTimeOrder());
    await orderService.markAsDelivered({ orderId: "order-once", delivererId: "admin-1", routineType: "both", dateString: "2026-12-15" });
    expect(storedOrder("order-once").revision).toBe(1);
  });

  it("an order that already has a revision counts on from it", async () => {
    seedOrder({ ...subscription(), revision: 7 } as Order);
    await skip();
    expect(storedOrder("order-sub").revision).toBe(8);
  });
});

describe("(d) three clashes in a row", () => {
  it("answer 409 ORDER_CHANGED and save nothing (no order, no payment, no rows, no notification)", async () => {
    seedOrder(subscription());
    bumpOrderOnEverySave("order-sub");

    await expect(skip()).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });

    const saved = storedOrder("order-sub");
    // Only the other writer's bumps are there; the skip never landed.
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("pending");
    expect(saved.totalPrice).toBe(508);
    expect(storedPayment("pay-sub").amount).toBe(508);
    expect(table.where("SCHEDULE#")).toHaveLength(0);
    expect(table.transactCount()).toBe(3);
    expect(getById).toHaveBeenCalledTimes(3);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("a busy table (throttling) is tried again, then answers 503 BUSY", async () => {
    seedOrder(subscription());
    table.onTransact = async () => {
      throw cancelled(["ThrottlingError", "None"]);
    };

    await expect(skip()).rejects.toMatchObject({ statusCode: 503, code: "BUSY" });
    expect(table.transactCount()).toBe(3);
    expect(storedOrder("order-sub").revision).toBeUndefined();
  });

  it("one throttled try is not an error", async () => {
    seedOrder(subscription());
    let first = true;
    table.onTransact = async () => {
      if (!first) return;
      first = false;
      throw cancelled(["ProvisionedThroughputExceeded", "None"]);
    };

    await expect(skip()).resolves.toMatchObject({ changed: true });
    expect(storedOrder("order-sub").revision).toBe(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });
});

describe("(e) agent batch", () => {
  function seedThree() {
    for (const n of [1, 2, 3]) seedOrder(subscription(`order-b${n}`, `pay-b${n}`));
  }

  it("a clash on the second order: all three are done, the second from a fresh read", async () => {
    seedThree();
    let done = false;
    table.onTransact = async (ops) => {
      if (done || ops[0].Put?.Item.id !== "order-b2") return;
      done = true;
      // The customer skipped 20 Dec on order 2 after the agent's batch had read it.
      const stored = storedOrder("order-b2");
      const status = { ...stored.deliveryStatus! };
      status["2026-12-20"] = { morning: { ...status["2026-12-20"].morning!, status: "skipped", quantity: 500 } };
      table.put({
        ...stored,
        deliveryDates: { ...stored.deliveryDates!, "2026-12-20": { morning: 0 } },
        deliveryStatus: status,
        revision: (stored.revision ?? 0) + 1,
      });
    };

    const result = await agentDeliver(["order-b1", "order-b2", "order-b3"]);

    expect(result.updatedIds.sort()).toEqual(["order-b1", "order-b2", "order-b3"]);
    expect(result.conflictIds).toEqual([]);
    for (const id of ["order-b1", "order-b2", "order-b3"]) {
      expect(storedOrder(id).deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    }
    // The customer's skip on order 2 was not lost.
    expect(storedOrder("order-b2").deliveryStatus!["2026-12-20"].morning!.status).toBe("skipped");
    expect(storedOrder("order-b2").revision).toBe(2);
    // The customer gets one message for the batch, sent after the saves.
    expect(notifyUser).toHaveBeenCalledTimes(1);
  });

  it("an order that clashes three times goes to conflictIds; the others are still done", async () => {
    seedThree();
    table.onTransact = async (ops) => {
      if (ops[0].Put?.Item.id !== "order-b2") return;
      const stored = storedOrder("order-b2");
      table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
    };

    const result = await agentDeliver(["order-b1", "order-b2", "order-b3"]);

    expect(result.updatedIds.sort()).toEqual(["order-b1", "order-b3"]);
    expect(result.conflictIds).toEqual(["order-b2"]);
    expect(storedOrder("order-b1").deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    expect(storedOrder("order-b3").deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
    expect(storedOrder("order-b2").deliveryStatus!["2026-12-18"].morning!.status).toBe("pending");
  });
});

describe("(f) rows are saved in the same transaction as the order", () => {
  it("one skip is one transaction: order first, the changed row with it, no separate batch write", async () => {
    seedOrder(subscription());
    await deliveryRepository.syncOrderSchedule(storedOrder("order-sub"));
    table.sent.length = 0;

    await skip();

    const transactions = table.sent.filter((s) => s.name === "TransactWriteCommand");
    expect(transactions).toHaveLength(1);
    const ops = transactions[0].input.TransactItems as Item[];
    expect(ops[0].Put.Item).toMatchObject({ PK: "ORDER#order-sub", SK: "METADATA", revision: 1 });
    // Only the slot that changed gets a row write.
    const rowPuts = ops.filter((op) => String(op.Put?.Item.PK).startsWith("SCHEDULE#"));
    expect(rowPuts).toHaveLength(1);
    expect(rowPuts[0].Put.Item).toMatchObject({ date: "2026-12-19", slot: "morning", slotStatus: "skipped" });
    expect(table.sent.some((s) => s.name === "BatchWriteCommand")).toBe(false);
  });

  it("a date that is gone from the order loses its row", async () => {
    seedOrder(subscription());
    const before = storedOrder("order-sub");
    await deliveryRepository.syncOrderSchedule(before);
    expect(row("2026-12-19", "morning")).toBeDefined();

    const { "2026-12-19": _gone, ...dates } = before.deliveryDates!;
    const { "2026-12-19": _goneStatus, ...statuses } = before.deliveryStatus!;
    const after: Order = { ...before, deliveryDates: dates, deliveryStatus: statuses };
    await orderRepository.saveOrder(after, { previous: before });

    expect(row("2026-12-19", "morning")).toBeUndefined();
    expect(row("2026-12-18", "morning")).toBeDefined();
    expect(storedOrder("order-sub").deliveryDates!["2026-12-19"]).toBeUndefined();
  });

  it("buildScheduleRowWrites: nothing changed is nothing written; a changed slot is one put; a removed one is a delete", () => {
    const before = subscription();
    expect(deliveryRepository.buildScheduleRowWrites(before, before)).toEqual([]);

    const skipped: Order = {
      ...before,
      deliveryStatus: {
        ...before.deliveryStatus,
        "2026-12-19": { morning: { ...before.deliveryStatus!["2026-12-19"].morning!, status: "skipped" } },
      },
    };
    const writes = deliveryRepository.buildScheduleRowWrites(before, skipped);
    expect(writes).toHaveLength(1);
    expect(writes[0].Put?.Item).toMatchObject({ date: "2026-12-19", slotStatus: "skipped" });

    const { "2026-12-19": _gone, ...dates } = before.deliveryDates!;
    const { "2026-12-19": _goneStatus, ...statuses } = before.deliveryStatus!;
    const removed = deliveryRepository.buildScheduleRowWrites(before, { ...before, deliveryDates: dates, deliveryStatus: statuses });
    expect(removed).toHaveLength(1);
    expect(removed[0].Delete?.Key).toEqual({ PK: "SCHEDULE#2026-12-19#morning", SK: "ORDER#order-sub" });
  });
});

describe("(g) a missing payment is not a clash", () => {
  it("skip still fails with the database error, once, with nothing saved and nobody told", async () => {
    seedOrder(subscription());
    table.items.delete("PAYMENT#pay-sub|METADATA");

    await expect(skip()).rejects.toMatchObject({ name: "TransactionCanceledException" });

    expect(table.transactCount()).toBe(1);
    expect(getById).toHaveBeenCalledTimes(1);
    expect(storedOrder("order-sub").revision).toBeUndefined();
    expect(storedOrder("order-sub").deliveryStatus!["2026-12-19"].morning!.status).toBe("pending");
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("cancel with a missing payment fails the same way", async () => {
    seedOrder(subscription());
    table.items.delete("PAYMENT#pay-sub|METADATA");

    await expect(cancelOrder()).rejects.toMatchObject({ name: "TransactionCanceledException" });
    expect(table.transactCount()).toBe(1);
    expect(storedOrder("order-sub").status).toBe("in-progress");
  });
});

describe("(h) approval day is an IST day, in any server zone", () => {
  function seedPendingSubscription() {
    const pendingAddress = { ...address, isApproved: "pending" } as Order["address"];
    const order = { ...subscription("order-pending", "pay-pending"), status: "pending", activationDate: null, address: pendingAddress, deliveredPrice: 0, deliveredDates: {} } as unknown as Order;
    order.deliveryDates = { "2026-12-19": { morning: 500 }, "2026-12-20": { morning: 500 }, "2026-12-21": { morning: 500 } };
    order.deliveryStatus = {};
    for (const date of Object.keys(order.deliveryDates)) {
      order.deliveryStatus[date] = { morning: { status: "pending", quantity: 500, quantityKey: "500 ml", unitPrice: 30, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } };
    }
    seedOrder(order);
    table.put({ ...pendingAddress, PK: `USER#${UID}`, SK: "ADDRESS#addr-1", entityType: "ADDRESS" });
  }

  it("approved at 02:00 IST (20:30 UTC the day before): the IST day is the activation day, the day before is not active", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T20:30:00.000Z"));
    seedPendingSubscription();

    await addressService.reviewAddressApproval({ userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: ["order-pending"] });

    const saved = storedOrder("order-pending");
    expect(saved.status).toBe("in-progress");
    expect(saved.activationDate).toBe(Date.parse("2026-12-20T00:00:00+05:30"));
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("not_activated");
    expect(saved.deliveryStatus!["2026-12-20"].morning!.status).toBe("pending");
    expect(saved.deliveryStatus!["2026-12-21"].morning!.status).toBe("pending");
  });

  it("approved at 12:00 IST: the same day counts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T06:30:00.000Z"));
    seedPendingSubscription();

    await addressService.reviewAddressApproval({ userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: ["order-pending"] });

    const saved = storedOrder("order-pending");
    expect(saved.activationDate).toBe(Date.parse("2026-12-20T00:00:00+05:30"));
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("not_activated");
    expect(saved.deliveryStatus!["2026-12-20"].morning!.status).toBe("pending");
  });

  it("an order saved by someone else in between refuses the whole approval with 409 and saves nothing", async () => {
    seedPendingSubscription();
    onceAtFirstSave(async () => {
      const stored = storedOrder("order-pending");
      table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
    });

    await expect(
      addressService.reviewAddressApproval({ userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: ["order-pending"] }),
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });

    expect(table.get(`USER#${UID}`, "ADDRESS#addr-1")!.isApproved).toBe("pending");
    expect(storedOrder("order-pending").status).toBe("pending");
  });

  it("the approval of an order keeps working with the revision of an order that was never saved before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T06:30:00.000Z"));
    seedPendingSubscription();

    await addressService.reviewAddressApproval({ userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: ["order-pending"] });

    expect(storedOrder("order-pending").revision).toBe(1);
    // New and approved orders still get their rows after the approval.
    expect(table.where("SCHEDULE#").length).toBeGreaterThan(0);
  });

  const approve = () =>
    addressService.reviewAddressApproval({ userId: UID, addressId: "addr-1", isApproved: "approved", orderIds: ["order-pending"] });

  it("a late row sync does not set a delivered row back (an agent marks the slot right after the approval commit)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T06:30:00.000Z"));
    seedPendingSubscription();
    let writes = 0;
    const beforeWrite = async () => {
      writes += 1;
      if (writes !== 2) return; // 1 = the approval, 2 = the row sync
      table.onTransact = undefined;
      table.onBatchWrite = undefined;
      await agentDeliver(["order-pending"], "2026-12-20");
    };
    table.onTransact = beforeWrite;
    table.onBatchWrite = beforeWrite;

    await approve();

    expect(storedOrder("order-pending").deliveryStatus!["2026-12-20"].morning!.status).toBe("delivered");
    expect(table.get("SCHEDULE#2026-12-20#morning", "ORDER#order-pending")).toMatchObject({ slotStatus: "delivered" });
    expect(table.get("SCHEDULE#2026-12-21#morning", "ORDER#order-pending")).toMatchObject({ slotStatus: "pending" });
  });

  it("a row sync that fails three times: the approval still succeeds and is reported as approved, the customer is told", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T06:30:00.000Z"));
    seedPendingSubscription();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let writes = 0;
    const failAfterApproval = async () => {
      writes += 1;
      if (writes >= 2) throw cancelled(["ConditionalCheckFailed", "None"]);
    };
    table.onTransact = failAfterApproval;
    table.onBatchWrite = failAfterApproval;

    const result = await approve();

    expect(result.processedOrderIds).toEqual(["order-pending"]);
    expect(table.get(`USER#${UID}`, "ADDRESS#addr-1")!.isApproved).toBe("approved");
    expect(storedOrder("order-pending").status).toBe("in-progress");
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    // The log names the order, nothing personal.
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("order-pending");
    expect(logged).not.toContain("Test User");
    expect(logged).not.toContain("9000000000");
  });
});

describe("(i) a new subscription is saved with its rows, in one transaction", () => {
  const newOrder = () => ({ ...subscription("order-new", "pay-new"), revision: undefined }) as Order;

  it("order is item 0, payment item 1, then the rows; one transaction", async () => {
    const order = newOrder();
    await orderRepository.saveOrderAndPayment(order, order.paymentDetails as never);

    expect(table.transactCount()).toBe(1);
    const ops = table.sent.find((s) => s.name === "TransactWriteCommand")!.input.TransactItems as Item[];
    expect(ops[0].Put.Item.PK).toBe("ORDER#order-new");
    expect(ops[1].Put.Item.PK).toBe("PAYMENT#pay-new");
    expect(table.where("SCHEDULE#")).toHaveLength(16);
    expect(table.sent.some((s) => s.name === "BatchWriteCommand")).toBe(false);
  });

  it("a failing save leaves no order, no payment and no rows", async () => {
    table.onTransact = async () => {
      throw cancelled(["None", "None", "ValidationError"]);
    };
    const order = newOrder();
    await expect(orderRepository.saveOrderAndPayment(order, order.paymentDetails as never)).rejects.toBeDefined();
    expect(table.get("ORDER#order-new")).toBeUndefined();
    expect(table.get("PAYMENT#pay-new")).toBeUndefined();
    expect(table.where("SCHEDULE#")).toHaveLength(0);
  });

  it("a one-time order has no rows", async () => {
    const order = oneTimeOrder();
    await orderRepository.saveOrderAndPayment(order, order.paymentDetails as never);
    expect(table.where("SCHEDULE#")).toHaveLength(0);
    expect(table.get("ORDER#order-once")).toBeDefined();
  });
});

describe("(j) at most 100 items in one transaction", () => {
  const puts = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ Put: { TableName: "t", Item: { PK: `X#${i}`, SK: "METADATA" } } }));

  it("100 items are saved", async () => {
    await transactWrite(puts(100));
    expect(table.transactCount()).toBe(1);
    expect(table.where("X#")).toHaveLength(100);
  });

  it("101 items are refused before DynamoDB is called, nothing saved", async () => {
    await expect(transactWrite(puts(101))).rejects.toMatchObject({ code: "TOO_MANY_WRITES" });
    expect(table.transactCount()).toBe(0);
    expect(table.where("X#")).toHaveLength(0);
  });

  it("an order save with 101 items (order + rows + extra) is refused the same way", async () => {
    seedOrder(subscription());
    const before = storedOrder("order-sub");
    await expect(
      orderRepository.saveOrder(before, { previous: before, extraItems: puts(100) as never }),
    ).rejects.toMatchObject({ code: "TOO_MANY_WRITES" });
    expect(table.transactCount()).toBe(0);
    expect(storedOrder("order-sub").revision).toBeUndefined();
  });
});
