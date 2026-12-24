import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Order } from "../src/models/domain";
import { notificationRepository } from "../src/repositories/notificationRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService, pushRuntime } from "../src/services/notificationService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { installMemoryTable, MemoryTable } from "./helpers/memoryTable";

// Messages after a saved change (plan v6, slice S6, D13): one push to the customer and one
// message to the admins per saved change, the texts of the plan table, retry of the push
// only, and nothing for a failed change, a replay or the delivery agent. In-memory table;
// "now" is 17 Dec 2026 10:00 IST.

const UID = "user-1";
const ADMIN = "admin-1";
const CUSTOMER_TOKEN = "ExponentPushToken[customer]";
const AGENT_TOKEN = "ExponentPushToken[agent]";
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

/** 16-31 Dec, morning, 500 ml at 30; 16 Dec delivered; 17 Dec 1 litre at 58. Total 508. */
function subscription(): Order {
  const deliveryDates: Record<string, Record<string, number>> = {};
  const deliveryStatus: Record<string, Record<string, any>> = {};
  let total = 0;
  for (let day = 16; day <= 31; day++) {
    const date = `2026-12-${day}`;
    const big = day === 17;
    deliveryDates[date] = { morning: big ? 1000 : 500 };
    deliveryStatus[date] = { morning: slotStatus(day === 16 ? "delivered" : "pending", big ? "1 litre" : "500 ml", big ? 58 : 30) };
    total += big ? 58 : 30;
  }
  const payment = { id: "pay-sub", userId: UID, amount: total, method: "cod", success: false, paidAt: null, createdAt: "2026-12-15T06:35:00.000Z" };
  return {
    id: "order-sub",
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
    routineType: "morning",
    durationDays: 16,
    deliveryDates,
    deliveryStatus,
    deliveredDates: { "2026-12-16": { morning: true } },
    schedule: { frequency: "daily", startDate: "2026-12-16", endDate: "2026-12-31" },
    completedAt: null,
    assignedTo: null,
    deliveredBy: "agent-1",
    address,
    paymentId: "pay-sub",
    paymentDetails: payment,
  } as unknown as Order;
}

function seedOrder(order: Order) {
  table.put({ ...order, PK: `ORDER#${order.id}`, SK: "METADATA" });
  table.put({ ...order.paymentDetails, id: order.paymentId, PK: `PAYMENT#${order.paymentId}`, SK: "METADATA" });
}
const storedOrder = () => table.get("ORDER#order-sub") as Order;

const customer = { requesterUid: UID, requesterRole: "user" as const };
const admin = { requesterUid: ADMIN, requesterRole: "admin" as const };
let seq = 0;
const nextId = () => `req-${String(++seq).padStart(6, "0")}`;
const run = (change: any, options: Record<string, unknown> = {}) =>
  subscriptionChangeService.change({ orderId: "order-sub", ...customer, requestId: nextId(), change, ...options } as any);
const skipChange = (date = "2026-12-19") => ({ type: "skip", date, slots: ["morning"] });

let notifyAdmins: any;
let notifyUser: any;
let sleep: any;

function useFakeServices() {
  notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  notifyUser = vi.spyOn(notificationService, "notifyUser").mockResolvedValue({ pushSent: true } as never);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  table = installMemoryTable();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
  sleep = vi.fn(async () => undefined);
  vi.spyOn(pushRuntime, "sleep").mockImplementation(sleep);
  table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user", notificationToken: CUSTOMER_TOKEN });
  table.put({ PK: `USER#${ADMIN}`, SK: "PROFILE", uid: ADMIN, name: "Admin Anu", role: "admin", notificationToken: "" });
  table.put({ PK: "USER#agent-1", SK: "PROFILE", uid: "agent-1", name: "Agent Raj", role: "agent", notificationToken: AGENT_TOKEN });
  seedOrder(subscription());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("texts of the plan table (customer push and admin message)", () => {
  beforeEach(useFakeServices);

  it("skip: 'Delivery updated' to the customer (not stored in the app), '(customer) - Subscription changed' to admins, same body", async () => {
    await run(skipChange());
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][0]).toMatchObject({
      userId: UID,
      userToken: CUSTOMER_TOKEN,
      title: "Delivery updated",
      body: "Skipped: 19 Dec morning. New total ₹478.",
      type: "delivery_skipped",
      orderId: "order-sub",
      persistInApp: false,
      retry: true,
    });
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({
      title: "Test User - Subscription changed",
      body: "Skipped: 19 Dec morning. New total ₹478.",
      type: "delivery_skipped",
      orderId: "order-sub",
      retry: true,
    });
  });

  it("restore, add and move use the same title and their own sentence", async () => {
    await run(skipChange());
    await run({ type: "restore", date: "2026-12-19", slots: ["morning"] });
    await run({ type: "add", date: "2026-12-20", slots: ["evening"] });
    const stored = storedOrder();
    delete stored.deliveryDates!["2026-12-22"];
    delete stored.deliveryStatus!["2026-12-22"];
    table.put({ ...stored, PK: "ORDER#order-sub", SK: "METADATA" });
    await run({ type: "move", fromDate: "2026-12-21", toDate: "2026-12-22", slots: ["morning"] });

    const bodies = notifyUser.mock.calls.map((call: any[]) => [call[0].title, call[0].body, call[0].type]);
    expect(bodies[0]).toEqual(["Delivery updated", "Skipped: 19 Dec morning. New total ₹478.", "delivery_skipped"]);
    expect(bodies[1]).toEqual(["Delivery updated", "Restored: 19 Dec morning. New total ₹508.", "delivery_restored"]);
    expect(bodies[2]).toEqual(["Delivery updated", "Added: 20 Dec evening. New total ₹538.", "subscription_changed"]);
    expect(bodies[3][0]).toBe("Delivery updated");
    expect(bodies[3][1]).toMatch(/^Moved: 21 Dec morning to 22 Dec\. New total ₹[\d,]+\.$/);
    expect(bodies[3][2]).toBe("subscription_changed");
    expect(notifyAdmins).toHaveBeenCalledTimes(4);
  });

  it("plan: 'Delivery plan updated' with the plan, the time slot, the date and the new total", async () => {
    const result = await run({ type: "plan", fromDate: "2026-12-20", frequency: "alternate" });
    const total = result.summary.totalAfter.toLocaleString("en-IN");
    expect(notifyUser.mock.calls[0][0]).toMatchObject({
      title: "Delivery plan updated",
      body: `Alternate days, morning, from 20 Dec. New total ₹${total}.`,
      type: "subscription_changed",
      persistInApp: false,
    });
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({
      title: "Test User - Subscription changed",
      body: `Alternate days, morning, from 20 Dec. New total ₹${total}.`,
    });
  });

  it("an admin made the change: 'Mahaas changed your subscription.' comes first, the admin message adds the admin's name", async () => {
    await run(skipChange(), admin);
    expect(notifyUser.mock.calls[0][0].body).toBe("Mahaas changed your subscription. Skipped: 19 Dec morning. New total ₹478.");
    expect(notifyAdmins.mock.calls[0][0].title).toBe("Test User - Subscription changed");
    expect(notifyAdmins.mock.calls[0][0].body).toBe("Skipped: 19 Dec morning. New total ₹478, by Admin Anu.");
  });

  it("a quantity change sends the same pair of messages", async () => {
    await subscriptionChangeService.notifyQuantityChanged({
      order: { ...storedOrder(), totalPrice: 540 },
      changedSlots: ["2026-12-19 morning", "2026-12-20 morning"],
      quantityKey: "1 litre",
      requester: { uid: UID, role: "user" },
    });
    expect(notifyUser.mock.calls[0][0]).toMatchObject({
      title: "Delivery updated",
      body: "Quantity changed: 19 Dec morning, 20 Dec morning to 1 litre. New total ₹540.",
      type: "delivery_quantity_updated",
      persistInApp: false,
      retry: true,
    });
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ title: "Test User - Subscription changed", type: "delivery_quantity_updated" });
  });
});

describe("when nothing is sent", () => {
  beforeEach(useFakeServices);

  it("the same request id again: no second message", async () => {
    await run(skipChange(), { requestId: "req-same-01" });
    const again = await run(skipChange(), { requestId: "req-same-01" });
    expect(again).toMatchObject({ changed: false, replayed: true });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("a refused change sends nothing", async () => {
    await expect(run(skipChange("2026-12-16"))).rejects.toBeTruthy();
    expect(notifyUser).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("a clash and the retry that follows send one message, not two", async () => {
    let done = false;
    table.onTransact = async () => {
      if (done) return;
      done = true;
      table.onTransact = undefined;
      const stored = storedOrder() as any;
      table.put({ ...stored, revision: (stored.revision ?? 0) + 1 });
    };
    expect(await run(skipChange())).toMatchObject({ changed: true });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });
});

describe("the push itself (real notification service, Expo mocked)", () => {
  const recipients = () => (fetch as any).mock.calls.map((call: any[]) => JSON.parse(call[1].body).to);

  beforeEach(() => {
    notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  });

  it("push down: the change stays, three tries, after 300 and 900 ms, each with a 5 second limit", async () => {
    (fetch as any).mockRejectedValue(new Error("network down"));
    const result = await run(skipChange());
    expect(result.changed).toBe(true);
    expect((storedOrder() as any).deliveryStatus["2026-12-19"].morning.status).toBe("skipped");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((call: any[]) => call[0])).toEqual([300, 900]);
    for (const call of (fetch as any).mock.calls) expect(call[1].signal).toBeDefined();
  });

  it("429 then 503 then success: three tries and the push is sent", async () => {
    (fetch as any)
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    await run(skipChange());
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("an answer such as 400 is not retried", async () => {
    (fetch as any).mockResolvedValue({ ok: false, status: 400 });
    await run(skipChange());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("a customer without a token: no request, the change is saved", async () => {
    table.put({ PK: `USER#${UID}`, SK: "PROFILE", uid: UID, name: "Test User", role: "user" });
    const result = await run(skipChange());
    expect(result.changed).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an admin who switched notifications off gets the in-app message only; the agent gets nothing", async () => {
    notifyAdmins.mockRestore();
    vi.spyOn(userRepository, "listAdmins").mockResolvedValue([
      { uid: ADMIN, name: "Admin Anu", role: "admin", notificationsEnabled: false, notificationToken: "ExponentPushToken[off]" },
      { uid: "admin-2", name: "Admin Bala", role: "admin", notificationToken: "ExponentPushToken[on]" },
    ] as never);
    const createMany = vi.spyOn(notificationRepository, "createMany").mockResolvedValue(undefined as never);
    await run(skipChange());

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].map((item: any) => item.userId)).toEqual([ADMIN, "admin-2"]);
    expect(recipients().sort()).toEqual([CUSTOMER_TOKEN, "ExponentPushToken[on]"].sort());
    expect(recipients()).not.toContain(AGENT_TOKEN);
    expect(recipients()).not.toContain("ExponentPushToken[off]");
  });

  it("other callers of the push are not retried", async () => {
    (fetch as any).mockRejectedValue(new Error("network down"));
    await notificationService.notifyUser({ userId: UID, userToken: CUSTOMER_TOKEN, title: "t", body: "b", type: "x", persistInApp: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
