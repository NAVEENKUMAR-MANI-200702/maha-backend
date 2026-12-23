import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Order } from "../src/models/domain";
import { configRepository } from "../src/repositories/configRepository";
import { buildScheduleEntriesForOrder, deliveryRepository } from "../src/repositories/deliveryRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService } from "../src/services/notificationService";
import { orderService } from "../src/services/orderService";

// Create-with-schedule on the server (plan v2, Task 2). The repositories are
// spied, so nothing touches DynamoDB; the saved order and the schedule rows
// are read from what the service passes to them. "Now" is fixed to
// 17 Dec 2026 10:00 IST.

const UID = "user-1";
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
  latitude: "13.08",
  longitude: "80.27",
} as Order["address"];

// What the database holds. Prices and approval are read from here, not from the request.
const milk = {
  id: "milk",
  name: "Milk",
  quantities: { "500 ml": { distancePricing: [{ minKm: 0, maxKm: null, price: 30 }] } },
};

const payload = (extra: Record<string, unknown> = {}) =>
  ({
    orderItems: [
      { productId: "milk", quantityKey: "500 ml", quantity: "500 ml", price: 30, totalPrice: 30 },
    ],
    totalPrice: 420,
    recurrenceType: "14days",
    quantity: "500 ml",
    routineType: "morning",
    activationDate: Date.parse("2026-12-18T00:00:00+05:30"),
    durationDays: 14,
    address,
    paymentDetails: { userId: UID, amount: 420, method: "cod", success: false },
    ...extra,
  }) as never;

const schedule = { startDate: "2026-12-18", frequency: "alternate" as const };
const ALT = ["2026-12-18", "2026-12-20", "2026-12-22", "2026-12-24", "2026-12-26", "2026-12-28", "2026-12-30"];

let save: any;
let sync: any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T04:30:00Z"));
  vi.spyOn(productRepository, "getByIds").mockResolvedValue([milk] as never);
  vi.spyOn(userRepository, "getAddressById").mockResolvedValue(address as never);
  vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 13.08, longitude: 80.27 });
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test" } as never);
  vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
  vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as never);
  save = vi.spyOn(orderRepository, "saveOrderAndPayment").mockResolvedValue(undefined as never);
  sync = vi.spyOn(deliveryRepository, "syncOrderSchedule").mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("placeRecurringOrder with schedule", () => {
  it("(a) alternate days: only the generated dates, server total, payment equal, schedule saved", async () => {
    const order = await orderService.placeRecurringOrder(UID, payload({ schedule, totalPrice: 210 }));
    expect(Object.keys(order.deliveryDates ?? {})).toEqual(ALT);
    for (const d of ALT) {
      expect(order.deliveryDates?.[d]).toEqual({ morning: 500 });
      expect(Object.keys(order.deliveryStatus?.[d] ?? {})).toEqual(["morning"]);
    }
    expect(order.totalPrice).toBe(210);
    expect(order.orderItems[0].totalPrice).toBe(210);
    expect(order.paymentDetails?.amount).toBe(210);
    expect(save).toHaveBeenCalledTimes(1);
    expect((save.mock.calls[0][1] as { amount: number }).amount).toBe(210);
    expect(order.schedule).toEqual({ frequency: "alternate", startDate: "2026-12-18", endDate: "2026-12-31" });
    expect(order.scheduleVersion).toBe(0);
    expect(order.durationDays).toBe(14);
    expect(order.requestedStartDate).toBe(Date.parse("2026-12-18T00:00:00+05:30"));
    expect(order.endDate).toBe(Date.parse("2026-12-31T23:59:59.999+05:30"));
    expect(order.recurrenceType).toBe("14days");
    // The rows are saved inside saveOrderAndPayment now, not by a second write.
    expect(sync).not.toHaveBeenCalled();
    const rows = buildScheduleEntriesForOrder(order);
    expect(rows.map((r) => r.date)).toEqual(ALT);
  });

  it("both slots double the server total", async () => {
    const order = await orderService.placeRecurringOrder(
      UID,
      payload({ schedule, routineType: "both", totalPrice: 420 }),
    );
    expect(order.totalPrice).toBe(420);
  });

  it("(b) a client total that differs from the server total is refused with 409 SCHEDULE_CHANGED and nothing is written", async () => {
    await expect(
      orderService.placeRecurringOrder(UID, payload({ schedule, totalPrice: 420 })),
    ).rejects.toMatchObject({ statusCode: 409, code: "SCHEDULE_CHANGED" });
    expect(save).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("(c) an empty schedule is refused with 400 INVALID_SCHEDULE and nothing is written", async () => {
    await expect(
      orderService.placeRecurringOrder(
        UID,
        payload({ schedule: { startDate: "2026-12-28", frequency: "weekdays", weekdays: [0] } }),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_SCHEDULE",
      details: { reason: "EMPTY_SCHEDULE" },
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("a start today is refused (start must be tomorrow or later in IST)", async () => {
    await expect(
      orderService.placeRecurringOrder(
        UID,
        payload({ schedule: { startDate: "2026-12-17", frequency: "daily" } }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_SCHEDULE", details: { reason: "START_NOT_IN_FUTURE" } });
  });

  it("(d) without schedule the order is the daily one from the client dates, with no schedule fields", async () => {
    const order = await orderService.placeRecurringOrder(UID, payload());
    expect(order).not.toHaveProperty("schedule");
    expect(order).not.toHaveProperty("scheduleVersion");
    expect(Object.keys(order.deliveryDates ?? {})).toHaveLength(14);
    expect(order.totalPrice).toBe(420);
    expect(order.durationDays).toBe(14);
  });

  it("(e) dates are the same when the instant is just after midnight IST (UTC evening)", async () => {
    vi.setSystemTime(new Date("2026-12-17T20:00:00Z")); // 18 Dec 01:30 IST
    await expect(
      orderService.placeRecurringOrder(UID, payload({ schedule })),
    ).rejects.toMatchObject({ details: { reason: "START_NOT_IN_FUTURE" } });
    const order = await orderService.placeRecurringOrder(
      UID,
      payload({ schedule: { startDate: "2026-12-19", frequency: "daily" }, totalPrice: 13 * 30 }),
    );
    expect(Object.keys(order.deliveryDates ?? {})[0]).toBe("2026-12-19");
    expect(Object.keys(order.deliveryDates ?? {})).toHaveLength(13);
  });
});
