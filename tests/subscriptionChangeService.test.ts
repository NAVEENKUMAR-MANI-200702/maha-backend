import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docClient } from "../src/config/dynamodb";
import { Order } from "../src/models/domain";
import { orderRepository } from "../src/repositories/orderRepository";
import { deliveryService } from "../src/services/deliveryService";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { installMemoryTable, Item, MemoryTable } from "./helpers/memoryTable";

// Day changes through the service (plan v6, slice S2): load, check, save order + payment +
// rows + history in one transaction, double-tap protection, history, notifications, and the
// old /skip and /restore replies. In-memory table; "now" is 17 Dec 2026 10:00 IST.

const UID = "user-1";
const ADMIN = "admin-1";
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

const slotStatus = (status = "pending", quantityKey = "500 ml", unitPrice = 30) => ({
  status,
  quantity: quantityKey === "1 litre" ? 1000 : 500,
  quantityKey,
  unitPrice,
  deliveredBy: status === "delivered" ? "agent-1" : "N/A",
  deliveredAt: status === "delivered" ? "2026-12-16T01:00:00.000Z" : null,
  note: status === "delivered" ? "delivered" : "N/A",
});

/** 16-31 Dec, 500 ml at 30; 16 Dec delivered; 17 Dec 1 litre at 58. Total 508. */
function subscription(id = "order-sub", paymentId = "pay-sub", slots: ("morning" | "evening")[] = ["morning"]): Order {
  const deliveryDates: Record<string, Record<string, number>> = {};
  const deliveryStatus: Record<string, Record<string, any>> = {};
  let total = 0;
  for (let day = 16; day <= 31; day++) {
    const date = `2026-12-${day}`;
    deliveryDates[date] = {};
    deliveryStatus[date] = {};
    for (const slot of slots) {
      const big = day === 17 && slot === "morning";
      deliveryDates[date][slot] = big ? 1000 : 500;
      deliveryStatus[date][slot] = slotStatus(day === 16 && slot === "morning" ? "delivered" : "pending", big ? "1 litre" : "500 ml", big ? 58 : 30);
      total += big ? 58 : 30;
    }
  }
  const payment = { id: paymentId, userId: UID, amount: total, method: "cod", success: false, paidAt: null, createdAt: "2026-12-15T06:35:00.000Z" };
  return {
    id,
    userId: UID,
    orderItems: [{ productId: "milk", productName: "Milk", quantity: "500 ml", quantityKey: "500 ml", price: 30, totalPrice: total }],
    pricingSnapshot: { distanceKm: 0, quantityPrices: { "500 ml": 30, "1 litre": 58 } },
    totalPrice: total,
    deliveredQuantity: 500,
    deliveredPrice: 30,
    orderDate: "2026-12-15T06:35:00.000Z",
    status: "in-progress",
    requestedStartDate: null,
    activationDate: Date.parse("2026-12-16T00:00:00+05:30"),
    isRecurring: true,
    recurrenceType: "custom",
    routineType: slots.length === 2 ? "both" : slots[0],
    durationDays: 16,
    deliveryDates,
    deliveryStatus,
    deliveredDates: { "2026-12-16": { morning: true } },
    schedule: { frequency: "daily", startDate: "2026-12-16", endDate: "2026-12-31" },
    completedAt: null,
    assignedTo: null,
    deliveredBy: "agent-1",
    address,
    paymentId,
    paymentDetails: payment,
  } as unknown as Order;
}

function seedOrder(order: Order) {
  table.put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA" });
  table.put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
}
const storedOrder = (id = "order-sub") => table.get(`ORDER#${id}`) as Order & Item;
const storedPayment = (id = "pay-sub") => table.get(`PAYMENT#${id}`) as Item;
const history = (id = "order-sub") => table.where(`ORDER#${id}`).filter((item) => String(item.SK).startsWith("CHANGE#"));
const row = (date: string, slot: string, id = "order-sub") => table.get(`SCHEDULE#${date}#${slot}`, `ORDER#${id}`);

const customer = { requesterUid: UID, requesterRole: "user" as const };
const admin = { requesterUid: ADMIN, requesterRole: "admin" as const };

let seq = 0;
const nextId = () => `req-${String(++seq).padStart(6, "0")}`;
const run = (change: any, options: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({ orderId: "order-sub", ...customer, requestId: nextId(), change, ...options } as any);
const skipChange = (date = "2026-12-19", slots: any = ["morning"]) => ({ type: "skip", date, slots });

let notifyAdmins: any;
let notifyUser: any;
let getById: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  table = installMemoryTable();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: "ExponentPushToken[test]" });
  table.put({ PK: `USER#${ADMIN}`, SK: "PROFILE", uid: ADMIN, name: "Admin Anu", role: "admin", notificationToken: "" });
  notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
  getById = vi.spyOn(orderRepository, "getById");
  seedOrder(subscription());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a saved change", () => {
  it("saves order, payment, rows and one history record in one transaction", async () => {
    const result = await run(skipChange(), { requestId: "req-skip-01" });

    expect(result).toMatchObject({ changed: true, replayed: false });
    expect(result.summary).toMatchObject({ totalBefore: 508, totalAfter: 478, deliveriesBefore: 16, deliveriesAfter: 15 });
    expect(table.transactCount()).toBe(1);

    const saved = storedOrder();
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
    expect(saved.deliveryDates!["2026-12-19"].morning).toBe(0);
    expect(saved.totalPrice).toBe(478);
    expect(saved.paymentDetails?.amount).toBe(478);
    expect(storedPayment().amount).toBe(478);
    expect(saved.revision).toBe(1);
    expect(saved.scheduleVersion).toBe(1);
    expect(row("2026-12-19", "morning")).toMatchObject({ slotStatus: "skipped" });

    const records = history();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      PK: "ORDER#order-sub",
      SK: "CHANGE#req-skip-01",
      entityType: "ORDER_CHANGE",
      id: "req-skip-01",
      orderId: "order-sub",
      type: "skip",
      byUid: UID,
      byRole: "customer",
      byName: "Test User",
      removed: [{ date: "2026-12-19", slot: "morning" }],
      added: [],
      totalBefore: 508,
      totalAfter: 478,
    });
    expect(records[0].at).toBe("2026-12-17T04:30:00.000Z");
    // The history record is not an order: it has no index keys, so order lists never see it.
    expect(records[0].GSI1PK).toBeUndefined();
    expect(records[0].GSI2PK).toBeUndefined();
    expect(records[0].GSI3PK).toBeUndefined();
  });

  it("the returned order carries the revision that is stored now", async () => {
    const result = await run(skipChange());
    expect(result.order.revision).toBe(storedOrder().revision);
  });

  it("the largest save of S2 (move both slots) is 7 items: order, payment, 4 rows, history", async () => {
    table.items.clear();
    seedOrder(subscription("order-sub", "pay-sub", ["morning", "evening"]));
    for (const slot of ["morning", "evening"]) {
      const order = storedOrder();
      delete order.deliveryDates!["2026-12-22"][slot as "morning"];
      delete order.deliveryStatus!["2026-12-22"][slot as "morning"];
      table.put(order);
    }
    await run({ type: "move", fromDate: "2026-12-19", toDate: "2026-12-22", slots: ["morning", "evening"] });

    const sent = table.sent.filter((entry) => entry.name === "TransactWriteCommand");
    expect(sent).toHaveLength(1);
    expect(sent[0].input.TransactItems).toHaveLength(7);
    // The order is item 0 and the payment item 1.
    expect(sent[0].input.TransactItems[0].Put.Item.PK).toBe("ORDER#order-sub");
    expect(sent[0].input.TransactItems[1].Update.Key.PK).toBe("PAYMENT#pay-sub");
    expect(sent[0].input.TransactItems[6].Put.Item.SK).toMatch(/^CHANGE#/);
    expect(storedOrder().deliveryStatus!["2026-12-22"].evening).toMatchObject({ movedFrom: "2026-12-19" });
    expect(row("2026-12-22", "evening")).toMatchObject({ slotStatus: "pending" });
  });

  it("tells the admins and the customer once for skip, restore, add and move (texts: changeNotifications.test.ts)", async () => {
    await run(skipChange());
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ title: "Test User - Subscription changed", type: "delivery_skipped", orderId: "order-sub" });
    expect(notifyAdmins.mock.calls[0][0].body).toBe("Skipped: 19 Dec morning. New total ₹478.");
    expect(notifyUser).toHaveBeenCalledTimes(1);

    await run({ type: "restore", date: "2026-12-19", slots: ["morning"] });
    expect(notifyAdmins).toHaveBeenCalledTimes(2);
    expect(notifyAdmins.mock.calls[1][0]).toMatchObject({ title: "Test User - Subscription changed", type: "delivery_restored" });
    expect(notifyUser).toHaveBeenCalledTimes(2);
    expect(notifyUser.mock.calls[1][0]).toMatchObject({ title: "Delivery updated", persistInApp: false });

    await run({ type: "add", date: "2026-12-20", slots: ["evening"] });
    expect(notifyAdmins).toHaveBeenCalledTimes(3);
    expect(notifyAdmins.mock.calls[2][0]).toMatchObject({ type: "subscription_changed", orderId: "order-sub" });
    expect(notifyAdmins.mock.calls[2][0].body).toContain("20 Dec evening");

    await run(skipChange("2026-12-25"));
    await run({ type: "move", fromDate: "2026-12-26", toDate: "2026-12-25", slots: ["morning"] });
    // 25 Dec is skipped now, so it is free: the move works.
    expect(notifyAdmins).toHaveBeenCalledTimes(5);
    expect(notifyAdmins.mock.calls[4][0]).toMatchObject({ type: "subscription_changed" });
  });

  it("a failed notification does not undo the change", async () => {
    notifyAdmins.mockRejectedValue(new Error("push down"));
    const result = await run(skipChange());
    expect(result.changed).toBe(true);
    expect(storedOrder().deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
  });
});

describe("double tap (same requestId)", () => {
  it("the second request is a replay: no second change, no second history record, no second message", async () => {
    const first = await run(skipChange(), { requestId: "req-same-01" });
    const second = await run(skipChange(), { requestId: "req-same-01" });

    expect(first).toMatchObject({ changed: true, replayed: false });
    expect(second).toMatchObject({ changed: false, replayed: true });
    expect(second.order.id).toBe("order-sub");
    expect(second.summary).toMatchObject({ removed: [{ date: "2026-12-19", slot: "morning" }], totalBefore: 508, totalAfter: 478 });
    expect(history()).toHaveLength(1);
    expect(storedOrder().revision).toBe(1);
    expect(table.transactCount()).toBe(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("a retry with the version and total of the preview is still a replay, not ORDER_CHANGED", async () => {
    // The first answer was lost. The app sends the same body again; the order has moved on to version 1.
    const body = { requestId: "req-lost-01", scheduleVersion: 0, totalPrice: 478 };
    await run(skipChange(), body);
    const again = await run(skipChange(), body);
    expect(again).toMatchObject({ changed: false, replayed: true });
    expect(history()).toHaveLength(1);
  });

  it("two taps at the same moment: one change, one history record, one message", async () => {
    // The first request is cancelled by the second one, which saves between its read and its save.
    let done = false;
    table.onTransact = async () => {
      if (done) return;
      done = true;
      table.onTransact = undefined;
      await run(skipChange(), { requestId: "req-race-01" });
    };

    const result = await run(skipChange(), { requestId: "req-race-01" });

    expect(result).toMatchObject({ changed: false, replayed: true });
    expect(history()).toHaveLength(1);
    expect(storedOrder().revision).toBe(1);
    expect(storedOrder().totalPrice).toBe(478);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("only the history record clashes (order and payment fine): answered as a replay, not as a clash and not saved twice", async () => {
    table.onTransact = async () => {
      table.onTransact = undefined;
      // Someone wrote the history record of this request, but did not touch the order.
      table.put({ PK: "ORDER#order-sub", SK: "CHANGE#req-marker-01", entityType: "ORDER_CHANGE", id: "req-marker-01", orderId: "order-sub", type: "skip", at: "2026-12-17T04:29:59.000Z", byUid: UID, byRole: "customer", removed: [{ date: "2026-12-19", slot: "morning" }], added: [], totalBefore: 508, totalAfter: 478 });
    };

    const result = await run(skipChange(), { requestId: "req-marker-01" });

    expect(result).toMatchObject({ changed: false, replayed: true });
    expect(table.transactCount()).toBe(1); // the one that was cancelled
    expect(storedOrder().revision).toBeUndefined();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(getById).toHaveBeenCalledTimes(2);
  });

  it("a missing payment is still the database error, not a replay and not a clash", async () => {
    table.items.delete("PAYMENT#pay-sub|METADATA");
    await expect(run(skipChange())).rejects.toMatchObject({ name: "TransactionCanceledException" });
    expect(table.transactCount()).toBe(1);
    expect(getById).toHaveBeenCalledTimes(1);
    expect(storedOrder().revision).toBeUndefined();
    expect(history()).toHaveLength(0);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("a missing payment together with an existing history record is still the database error", async () => {
    table.items.delete("PAYMENT#pay-sub|METADATA");
    table.onTransact = async () => {
      table.onTransact = undefined;
      table.put({ PK: "ORDER#order-sub", SK: "CHANGE#req-both-001", entityType: "ORDER_CHANGE" });
    };
    await expect(run(skipChange(), { requestId: "req-both-001" })).rejects.toMatchObject({ name: "TransactionCanceledException" });
  });

  it("a clash that never ends gives 409 ORDER_CHANGED after 3 tries, nothing saved, nobody told", async () => {
    table.onTransact = async () => {
      const stored = storedOrder();
      table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
    };
    await expect(run(skipChange())).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    expect(getById).toHaveBeenCalledTimes(3);
    expect(history()).toHaveLength(0);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("an order clash is a retry, and the retry sees the other change", async () => {
    let done = false;
    table.onTransact = async () => {
      if (done) return;
      done = true;
      table.onTransact = undefined;
      await run({ type: "skip", date: "2026-12-20", slots: ["morning"] });
    };
    await run(skipChange());
    const saved = storedOrder();
    expect(saved.deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
    expect(saved.deliveryStatus!["2026-12-20"].morning!.status).toBe("skipped");
    expect(saved.totalPrice).toBe(448);
    expect(saved.revision).toBe(2);
    expect(history()).toHaveLength(2);
  });
});

describe("version and total the customer saw", () => {
  it("an old scheduleVersion gives 409 ORDER_CHANGED and saves nothing", async () => {
    await run(skipChange("2026-12-20"));
    expect(storedOrder().scheduleVersion).toBe(1);

    await expect(run(skipChange(), { scheduleVersion: 0, totalPrice: 478 })).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    expect(table.transactCount()).toBe(1);
    // A version mismatch is not a clash: no retry.
    expect(getById).toHaveBeenCalledTimes(2);
  });

  it("a changed total gives 409 ORDER_CHANGED", async () => {
    await expect(run(skipChange(), { scheduleVersion: 0, totalPrice: 400 })).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CHANGED" });
    expect(table.transactCount()).toBe(0);
  });

  it("the version and total from the preview are accepted", async () => {
    const preview = await subscriptionChangeService.preview({ orderId: "order-sub", ...customer, change: skipChange() } as any);
    const result = await run(skipChange(), { scheduleVersion: preview.scheduleVersion, totalPrice: preview.summary.totalAfter });
    expect(result.changed).toBe(true);
  });

  it("the preview saves nothing", async () => {
    const preview = await subscriptionChangeService.preview({ orderId: "order-sub", ...customer, change: skipChange() } as any);
    expect(preview.scheduleVersion).toBe(0);
    expect(preview.summary).toMatchObject({ totalBefore: 508, totalAfter: 478, removed: [{ date: "2026-12-19", slot: "morning" }] });
    expect(table.transactCount()).toBe(0);
    expect(table.sent.some((entry) => ["PutCommand", "UpdateCommand", "DeleteCommand", "BatchWriteCommand"].includes(entry.name))).toBe(false);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("the preview refuses what the change would refuse", async () => {
    await expect(subscriptionChangeService.preview({ orderId: "order-sub", ...customer, change: skipChange("2026-12-17") } as any)).rejects.toMatchObject({ code: "SLOT_LOCKED" });
  });
});

describe("who and which order (R3, D24)", () => {
  it("a stranger gets 403", async () => {
    await expect(run(skipChange(), { requesterUid: "someone-else", requesterRole: "user" })).rejects.toMatchObject({ statusCode: 403 });
    expect(table.transactCount()).toBe(0);
  });

  it("an admin may change it, and the history says admin with the name", async () => {
    await run(skipChange(), { ...admin });
    expect(history()[0]).toMatchObject({ byUid: ADMIN, byRole: "admin", byName: "Admin Anu" });
    // The customer's name is still the one in the admin message.
    expect(notifyAdmins.mock.calls[0][0].title).toBe("Test User - Subscription changed");
  });

  it("an order marked as paid is refused (ORDER_PAID)", async () => {
    const order = storedOrder();
    table.put({ ...order, paymentDetails: { ...order.paymentDetails, success: true } });
    await expect(run(skipChange())).rejects.toMatchObject({ statusCode: 409, code: "ORDER_PAID" });
    expect(table.transactCount()).toBe(0);
  });

  it("a cancelled order is refused (ORDER_CLOSED)", async () => {
    table.put({ ...storedOrder(), status: "cancelled" });
    await expect(run(skipChange())).rejects.toMatchObject({ statusCode: 409, code: "ORDER_CLOSED" });
  });

  it("a delivered slot is refused (SLOT_LOCKED)", async () => {
    vi.setSystemTime(new Date("2026-12-15T04:30:00Z"));
    await expect(run(skipChange("2026-12-16"))).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
  });

  it("an order that still waits for approval may be changed", async () => {
    const waiting = { ...storedOrder(), status: "pending", activationDate: null, address: { ...address, isApproved: "pending" } };
    table.put(waiting);
    const result = await run(skipChange());
    expect(result.changed).toBe(true);
    expect(storedOrder().status).toBe("pending");
  });

  it("an unknown order is 404", async () => {
    await expect(run(skipChange(), { orderId: "nope" })).rejects.toMatchObject({ statusCode: 404, code: "ORDER_NOT_FOUND" });
  });
});

describe("history (GET /changes)", () => {
  beforeEach(() => {
    // The in-memory table does not answer queries: serve the history query from its items.
    const inner = vi.mocked(docClient.send).getMockImplementation()!;
    vi.mocked(docClient.send).mockImplementation((async (command: any) => {
      if (command.constructor.name === "QueryCommand" && String(command.input.KeyConditionExpression).includes("begins_with")) {
        const pk = command.input.ExpressionAttributeValues[":pk"];
        const prefix = command.input.ExpressionAttributeValues[":prefix"] ?? command.input.ExpressionAttributeValues[":sk"];
        return { Items: table.where(pk).filter((item) => String(item.SK).startsWith(prefix)) };
      }
      return (inner as any)(command);
    }) as never);
  });

  it("lists the changes newest first; a customer does not see names", async () => {
    await run(skipChange("2026-12-19"));
    vi.setSystemTime(new Date("2026-12-17T05:30:00Z"));
    await run(skipChange("2026-12-20"), { ...admin });

    const asCustomer = await subscriptionChangeService.listChanges({ orderId: "order-sub", ...customer } as any);
    expect(asCustomer.map((record) => record.removed[0].date)).toEqual(["2026-12-20", "2026-12-19"]);
    expect(asCustomer[0].byRole).toBe("admin");
    expect(asCustomer.every((record) => record.byName === undefined)).toBe(true);
    // The admin's id is hidden from the customer; the customer's own id stays.
    expect(asCustomer[0]).not.toHaveProperty("byUid");
    expect(asCustomer[1].byUid).toBe(UID);
    expect(asCustomer[0]).not.toHaveProperty("PK");

    const asAdmin = await subscriptionChangeService.listChanges({ orderId: "order-sub", ...admin } as any);
    expect(asAdmin.map((record) => record.byName)).toEqual(["Admin Anu", "Test User"]);
  });

  it("a stranger gets 403", async () => {
    await expect(subscriptionChangeService.listChanges({ orderId: "order-sub", requesterUid: "x", requesterRole: "user" } as any)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("old /skip and /restore (same reply, same messages)", () => {
  const skipOld = (selectedDate = "2026-12-19", routineType: any = "morning") =>
    orderService.skipDeliverySlot({ orderId: "order-sub", requesterUid: UID, requesterRole: "user", routineType, selectedDate });
  const restoreOld = (selectedDate = "2026-12-19", routineType: any = "morning") =>
    orderService.restoreDeliverySlot({ orderId: "order-sub", requesterUid: UID, requesterRole: "user", routineType, selectedDate });

  it("skip: { order, changed: true, message }, then the same again is unchanged with the old text", async () => {
    const first = await skipOld();
    expect(Object.keys(first).sort()).toEqual(["changed", "message", "order"]);
    expect(first).toMatchObject({ changed: true, message: "Tomorrow’s delivery cancelled." });
    expect(first.order.totalPrice).toBe(478);

    const again = await skipOld();
    expect(Object.keys(again).sort()).toEqual(["changed", "message", "order"]);
    expect(again).toMatchObject({ changed: false, message: "Tomorrow’s delivery is already cancelled." });
    expect(table.transactCount()).toBe(1);
    expect(history()).toHaveLength(1);
  });

  it("skip of a slot that is not there: unchanged, old text", async () => {
    const result = await skipOld("2026-12-19", "evening");
    expect(result).toMatchObject({ changed: false, message: "No scheduled delivery is available to skip." });
    expect(table.transactCount()).toBe(0);
  });

  it("skip 'both' on a morning-only date skips the morning (as before)", async () => {
    const result = await skipOld("2026-12-19", "both");
    expect(result.changed).toBe(true);
    expect(storedOrder().deliveryStatus!["2026-12-19"].morning!.status).toBe("skipped");
  });

  it("restore: changed true with the old text; again: unchanged with the old text", async () => {
    await skipOld();
    const restored = await restoreOld();
    expect(Object.keys(restored).sort()).toEqual(["changed", "message", "order"]);
    expect(restored).toMatchObject({ changed: true, message: "Delivery restored successfully." });
    expect(restored.order.totalPrice).toBe(508);
    expect(storedPayment().amount).toBe(508);

    const again = await restoreOld();
    expect(again).toMatchObject({ changed: false, message: "No skipped delivery is available to restore." });
  });

  it("a delivered slot is not skipped: unchanged with the old text (not a new refusal)", async () => {
    vi.setSystemTime(new Date("2026-12-15T04:30:00Z"));
    const result = await skipOld("2026-12-16");
    expect(result).toMatchObject({ changed: false, message: "No scheduled delivery is available to skip." });
  });

  it("new refusals only: after the cut-off, last delivery, closed, paid", async () => {
    await expect(skipOld("2026-12-17")).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });

    table.put({ ...storedOrder(), status: "cancelled" });
    await expect(skipOld()).rejects.toMatchObject({ code: "ORDER_CLOSED" });
    await expect(restoreOld()).rejects.toMatchObject({ code: "ORDER_CLOSED" });
  });

  it("the last delivery cannot be skipped with the old endpoint either", async () => {
    const order = storedOrder();
    for (const [date, slots] of Object.entries(order.deliveryDates!)) {
      if (date !== "2026-12-31" && date !== "2026-12-16") {
        slots.morning = 0;
        order.deliveryStatus![date].morning = { ...order.deliveryStatus![date].morning!, status: "skipped", note: "skipped" };
      }
    }
    order.deliveryStatus!["2026-12-17"].morning = { ...order.deliveryStatus!["2026-12-17"].morning!, status: "delivered", deliveredBy: "agent-1" };
    table.put(order);
    await expect(skipOld("2026-12-31")).rejects.toMatchObject({ statusCode: 400, code: "LAST_DELIVERY" });
  });

  it("restore of a slot skipped by the delivery agent is refused", async () => {
    const order = storedOrder();
    order.deliveryDates!["2026-12-19"].morning = 0;
    order.deliveryStatus!["2026-12-19"].morning = { ...order.deliveryStatus!["2026-12-19"].morning!, status: "skipped", deliveredBy: "Agent Raj", note: "Skipped by delivery agent" };
    table.put(order);
    await expect(restoreOld()).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
  });

  it("the old /skip and /restore send the new messages once each (S6 replaced the old texts)", async () => {
    await skipOld();
    await restoreOld();
    expect(notifyAdmins.mock.calls.map((call: any[]) => [call[0].title, call[0].body, call[0].type])).toEqual([
      ["Test User - Subscription changed", "Skipped: 19 Dec morning. New total ₹478.", "delivery_skipped"],
      ["Test User - Subscription changed", "Restored: 19 Dec morning. New total ₹508.", "delivery_restored"],
    ]);
    expect(notifyUser.mock.calls.map((call: any[]) => [call[0].title, call[0].body, call[0].type])).toEqual([
      ["Delivery updated", "Skipped: 19 Dec morning. New total ₹478.", "delivery_skipped"],
      ["Delivery updated", "Restored: 19 Dec morning. New total ₹508.", "delivery_restored"],
    ]);
  });

  it("an old clash still retries (S1 behaviour)", async () => {
    let done = false;
    table.onTransact = async () => {
      if (done) return;
      done = true;
      table.onTransact = undefined;
      const stored = storedOrder();
      table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
    };
    expect(await skipOld()).toMatchObject({ changed: true });
  });
});

describe("agent restore of a moved delivery", () => {
  it("restoreDeliveryBatch refuses a moved delivery (conflictIds) and still restores one skipped by a customer", async () => {
    // 22 Dec is free, so the 19th can move there; the 20th is skipped by the customer.
    const order = storedOrder();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    table.put(order);
    await run({ type: "move", fromDate: "2026-12-19", toDate: "2026-12-22", slots: ["morning"] });
    await run({ type: "skip", date: "2026-12-20", slots: ["morning"] });
    const before = storedOrder();

    const moved = await deliveryService.restoreDeliveryBatch({ orderIds: ["order-sub"], date: "2026-12-19", slot: "morning" });
    expect(moved).toEqual({ updatedIds: [], conflictIds: ["order-sub"] });
    expect(storedOrder()).toEqual(before);

    const plain = await deliveryService.restoreDeliveryBatch({ orderIds: ["order-sub"], date: "2026-12-20", slot: "morning" });
    expect(plain.updatedIds).toEqual(["order-sub"]);
    expect(storedOrder().deliveryStatus!["2026-12-20"].morning!.status).toBe("pending");
    expect(storedOrder().deliveryStatus!["2026-12-19"].morning).toMatchObject({ status: "skipped", movedTo: "2026-12-22" });
  });
});

describe("marking a moved delivery as delivered", () => {
  const deliver = (date = "2026-12-19") =>
    orderService.markAsDelivered({ orderId: "order-sub", delivererId: "agent-1", routineType: "morning", dateString: date });

  it("is refused (409 SLOT_LOCKED), nothing saved, no message; a normal delivery still works", async () => {
    const order = storedOrder();
    delete order.deliveryDates!["2026-12-22"];
    delete order.deliveryStatus!["2026-12-22"];
    table.put(order);
    await run({ type: "move", fromDate: "2026-12-19", toDate: "2026-12-22", slots: ["morning"] });
    const before = storedOrder();
    notifyUser.mockClear();
    notifyAdmins.mockClear();

    await expect(deliver("2026-12-19")).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED", message: "This delivery can no longer be modified." });
    expect(storedOrder()).toEqual(before);
    expect(notifyUser).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();

    await deliver("2026-12-18");
    expect(storedOrder().deliveryStatus!["2026-12-18"].morning!.status).toBe("delivered");
  });
});

describe("cut-off second, closed order, other user", () => {
  const MORNING_CUTOFF = "2026-12-18T19:30:00Z"; // 01:00 IST on the 19th
  const EVENING_CUTOFF = "2026-12-19T08:30:00Z"; // 14:00 IST on the 19th

  it.each([
    ["morning", MORNING_CUTOFF],
    ["evening", EVENING_CUTOFF],
  ] as const)("%s skip: one second before the cut-off works, at the cut-off second it is refused", async (slot, cutoff) => {
    const at = Date.parse(cutoff);
    const fresh = () => {
      table = installMemoryTable();
      table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: "" });
      seedOrder(subscription("order-sub", "pay-sub", ["morning", "evening"]));
    };

    fresh();
    vi.setSystemTime(new Date(at - 1000));
    await expect(run(skipChange("2026-12-19", [slot]))).resolves.toMatchObject({ changed: true });

    fresh();
    vi.setSystemTime(new Date(at));
    await expect(run(skipChange("2026-12-19", [slot]))).rejects.toMatchObject({ statusCode: 409, code: "SLOT_LOCKED" });
    expect(history()).toHaveLength(0);
  });

  it("a replay after the order was closed is still answered as a replay", async () => {
    await run(skipChange(), { requestId: "req-closed-01" });
    table.put({ ...storedOrder(), status: "completed" });
    await expect(run(skipChange(), { requestId: "req-closed-01" })).resolves.toMatchObject({ changed: false, replayed: true });
    await expect(run(skipChange("2026-12-20"), { requestId: "req-closed-02" })).rejects.toMatchObject({ code: "ORDER_CLOSED" });
  });

  it("the same requestId from another user gets 403", async () => {
    await run(skipChange(), { requestId: "req-other-01" });
    await expect(run(skipChange(), { requestId: "req-other-01", requesterUid: "someone-else", requesterRole: "user" })).rejects.toMatchObject({ statusCode: 403 });
  });
});
