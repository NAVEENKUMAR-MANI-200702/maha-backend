import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { configRepository } from "../src/repositories/configRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService } from "../src/services/notificationService";

function invokeApp(
  app: ReturnType<typeof createApp>,
  options: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter() as any;
    req.method = options.method;
    req.url = options.url;
    req.originalUrl = options.url;
    req.headers = Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    req.connection = {};
    req.socket = {};

    if (options.body !== undefined) {
      req.headers["content-type"] = "application/json";
      req._body = true;
      req.body = JSON.parse(JSON.stringify(options.body));
    }

    const chunks: Buffer[] = [];
    const resHeaders: Record<string, string> = {};
    const res = new EventEmitter() as any;
    res.statusCode = 200;
    res.locals = {};
    res.setHeader = (name: string, value: string) => {
      resHeaders[name.toLowerCase()] = value;
    };
    res.getHeader = (name: string) => resHeaders[name.toLowerCase()];
    res.removeHeader = (name: string) => {
      delete resHeaders[name.toLowerCase()];
    };
    res.writeHead = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.write = (chunk: any) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk?: any) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: any = raw;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        // leave raw
      }
      resolve({ status: res.statusCode, body: parsed });
    };

    app(req, res, (err: any) => {
      if (err) reject(err);
    });

    process.nextTick(() => {
      if (options.body !== undefined) {
        req.emit("data", Buffer.from(JSON.stringify(options.body)));
      }
      req.emit("end");
    });
  });
}

const milkProduct = {
  id: "sample-a1-cow-milk",
  name: "A1 Cow Milk",
  mainImage: "https://example.com/a1.png",
  description: "Fresh A1 Cow Milk",
  isRecurringOrder: true,
  isOutOfStock: false,
  price: 62,
  originalPrice: 67,
  createdAt: "2026-12-01T00:00:00.000Z",
  quantities: {
    "500 ml": { basePrice: 31, highestPrice: 36, maxDistanceKm: 20, distancePricing: [] },
    "750 ml": { basePrice: 47, highestPrice: 52, maxDistanceKm: 20, distancePricing: [] },
    "1 L": { basePrice: 62, highestPrice: 67, maxDistanceKm: 20, distancePricing: [] },
  },
};

const approvedAddress = {
  id: "addr-1",
  customName: "Home",
  contactName: "Test User",
  phoneNumber: "+919876543210",
  houseNumber: "12A",
  locality: "Adyar",
  landmark: "Park",
  city: "Chennai",
  state: "TN",
  country: "India",
  postalCode: "600001",
  latitude: "13.08",
  longitude: "80.27",
  addressType: "Home" as const,
  isDefault: true,
  isApproved: "approved" as const,
};

const pendingAddress = {
  ...approvedAddress,
  id: "addr-pending",
  isApproved: "pending" as const,
};

describe("milk bottlePlan API validation and persistence", () => {
  const app = createApp();
  const authHeader = { Authorization: "Bearer valid-token" };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async (uid) => uid);
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "u-1",
      email: "u@example.com",
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: "u-1",
      uid: "u-1",
      name: "Test User",
      email: "u@example.com",
      notificationToken: "",
      role: "user",
      phoneNumber: "+919876543210",
      phoneVerified: true,
      profileCompleted: true,
      hasPassword: true,
      photoURL: "",
      isBlocked: false,
    });
    vi.spyOn(userRepository, "getAddressById").mockImplementation(async (_uid, id) =>
      id === "addr-pending" ? pendingAddress : approvedAddress,
    );
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({
      latitude: 13.08,
      longitude: 80.27,
      highestPriceKm: 15,
    });
    vi.spyOn(productRepository, "getByIds").mockResolvedValue([milkProduct] as any);
    vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as any);
    vi.spyOn(notificationService, "notifyUser").mockResolvedValue(undefined as any);
  });

  it("quote ignores tampered totals and recomputes bottlePlan and prices server-side", async () => {
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring/quote",
      headers: authHeader,
      body: {
        addressId: "addr-1",
        item: {
          productId: milkProduct.id,
          quantityKey: "500 ml × 1, 1 L × 2",
          quantity: "500 ml × 1, 1 L × 2",
          price: 1,
          totalPrice: 1,
        },
        bottlePlan: {
          morning: { bottles: { "500": 1, "750": 0, "1000": 2 }, totalVolumeMl: 1, totalBottles: 1 },
          evening: { bottles: { "500": 1, "750": 1, "1000": 0 }, totalVolumeMl: 1, totalBottles: 1 },
        },
      },
    });

    expect(res.status).toBe(200);
    // Morning at 0 km: 31 * 1 + 62 * 2 = 155; Evening: 31 * 1 + 47 * 1 = 78
    expect(res.body.data).toEqual({
      approved: true,
      unitPrice: 155,
      eveningUnitPrice: 78,
      bottlePlan: {
        morning: { bottles: { "500": 1, "750": 0, "1000": 2 }, totalVolumeMl: 2500, totalBottles: 3 },
        evening: { bottles: { "500": 1, "750": 1, "1000": 0 }, totalVolumeMl: 1250, totalBottles: 2 },
      },
    });
  });

  it.each([
    ["negative count", { "500": -1, "750": 0, "1000": 1 }],
    ["fractional count", { "500": 1.5, "750": 0, "1000": 0 }],
    ["above max count", { "500": 21, "750": 0, "1000": 0 }],
    ["unknown 250 ml key", { "250": 1, "500": 0, "750": 0, "1000": 0 }],
  ])("rejects invalid bottlePlan (%s) with 400", async (_label, morningBottles) => {
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring/quote",
      headers: authHeader,
      body: {
        addressId: "addr-1",
        item: {
          productId: milkProduct.id,
          quantityKey: "1 L",
          quantity: "1 L",
          price: 62,
          totalPrice: 62,
        },
        bottlePlan: {
          morning: { bottles: morningBottles },
          evening: { bottles: { "500": 0, "750": 0, "1000": 0 } },
        },
      },
    });

    expect(res.status).toBe(400);
  });

  it("rejects both-zero bottlePlan with 400", async () => {
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring/quote",
      headers: authHeader,
      body: {
        addressId: "addr-1",
        item: {
          productId: milkProduct.id,
          quantityKey: "1 L",
          quantity: "1 L",
          price: 62,
          totalPrice: 62,
        },
        bottlePlan: {
          morning: { bottles: { "500": 0, "750": 0, "1000": 0 } },
          evening: { bottles: { "500": 0, "750": 0, "1000": 0 } },
        },
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_QUANTITY");
  });

  it("persists bottlePlan, per-slot volume, and bottle counts on POST /api/orders/recurring", async () => {
    let savedOrder: any = null;
    vi.spyOn(orderRepository, "saveSubscription").mockImplementation(async (order) => {
      savedOrder = order;
    });

    const activationDate = Date.parse("2099-10-09T00:00:00+05:30");
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring",
      headers: authHeader,
      body: {
        orderItems: [
          {
            productId: milkProduct.id,
            quantityKey: "500 ml × 1, 1 L × 2",
            quantity: "500 ml × 1, 1 L × 2",
            price: 155,
            totalPrice: 466,
          },
        ],
        approvedPricingAccepted: true,
        eveningUnitPrice: 78,
        totalPrice: 466,
        recurrenceType: "2days",
        durationDays: 2,
        routineType: "morning", // server derives "both" from bottlePlan
        bottlePlan: {
          morning: { bottles: { "500": 1, "750": 0, "1000": 2 }, totalVolumeMl: 99, totalBottles: 99 },
          evening: { bottles: { "500": 1, "750": 1, "1000": 0 }, totalVolumeMl: 99, totalBottles: 99 },
        },
        activationDate,
        address: approvedAddress,
        paymentDetails: { method: "cod", amount: 466, paidAt: null, success: false },
      },
    });

    expect(res.status).toBe(201);
    expect(savedOrder).toBeTruthy();
    expect(savedOrder.routineType).toBe("both");
    expect(savedOrder.totalPrice).toBe(466);
    expect(savedOrder.bottlePlan).toEqual({
      morning: { bottles: { "500": 1, "750": 0, "1000": 2 }, totalVolumeMl: 2500, totalBottles: 3 },
      evening: { bottles: { "500": 1, "750": 1, "1000": 0 }, totalVolumeMl: 1250, totalBottles: 2 },
    });
    const firstDate = Object.keys(savedOrder.deliveryDates).sort()[0];
    expect(savedOrder.deliveryDates[firstDate]).toEqual({ morning: 2500, evening: 1250 });
    expect(savedOrder.deliveryStatus[firstDate].morning).toMatchObject({
      quantity: 2500,
      bottles: { "500": 1, "750": 0, "1000": 2 },
      totalBottles: 3,
      unitPrice: 155,
    });
    expect(savedOrder.deliveryStatus[firstDate].evening).toMatchObject({
      quantity: 1250,
      bottles: { "500": 1, "750": 1, "1000": 0 },
      totalBottles: 2,
      unitPrice: 78,
    });
  });

  it("overwrites tampered totalPrice on pending unapproved subscriptions with server calculation", async () => {
    let savedOrder: any = null;
    vi.spyOn(orderRepository, "saveSubscription").mockImplementation(async (order) => {
      savedOrder = order;
    });

    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring",
      headers: authHeader,
      body: {
        orderItems: [
          {
            productId: milkProduct.id,
            quantityKey: "500 ml × 1, 750 ml × 1",
            quantity: "500 ml × 1, 750 ml × 1",
            price: 1,
            totalPrice: 1,
          },
        ],
        approvedPricingAccepted: false,
        totalPrice: 1,
        recurrenceType: "2days",
        durationDays: 2,
        routineType: "morning",
        bottlePlan: {
          morning: { bottles: { "500": 1, "750": 1, "1000": 0 } },
          evening: { bottles: { "500": 0, "750": 0, "1000": 0 } },
        },
        activationDate: Date.parse("2099-10-09T00:00:00+05:30"),
        address: pendingAddress,
        paymentDetails: { method: "cod", amount: 1, paidAt: null, success: false },
      },
    });

    expect(res.status).toBe(201);
    // Estimate uses highestPrice: (36 + 52) * 2 = 176
    expect(savedOrder.totalPrice).toBe(176);
    expect(savedOrder.orderItems[0].totalPrice).toBe(176);
  });

  it("PATCH /api/orders/:orderId/quantity updates morning and evening slots with bottle counts and recalculated total", async () => {
    const futureDate = "2099-10-10";
    let savedOrder: any = null;
    const baseOrder: any = {
      id: "order-bottle-qty-1",
      userId: "u-1",
      isRecurring: true,
      status: "in-progress",
      routineType: "both",
      orderItems: [
        {
          productId: milkProduct.id,
          productName: milkProduct.name,
          quantity: "1 L",
          quantityKey: "1 L",
          price: 62,
          totalPrice: 93,
        },
      ],
      deliveryDates: {
        [futureDate]: { morning: 1000, evening: 500 },
      },
      deliveryStatus: {
        [futureDate]: {
          morning: {
            status: "pending",
            quantity: 1000,
            quantityKey: "1 L",
            unitPrice: 62,
            bottles: { "500": 0, "750": 0, "1000": 1 },
            totalBottles: 1,
            deliveredBy: null,
            deliveredAt: null,
            note: null,
          },
          evening: {
            status: "pending",
            quantity: 500,
            quantityKey: "500 ml",
            unitPrice: 31,
            bottles: { "500": 1, "750": 0, "1000": 0 },
            totalBottles: 1,
            deliveredBy: null,
            deliveredAt: null,
            note: null,
          },
        },
      },
      pricingSnapshot: {
        distanceKm: 2,
        center: { latitude: 13.08, longitude: 80.27 },
        quantityPrices: { "500 ml": 31, "750 ml": 47, "1 L": 62 },
      },
      paymentId: "pay-1",
      paymentDetails: { userId: "u-1", amount: 93, method: "cod", paidAt: null, success: false },
      totalPrice: 93,
      address: approvedAddress,
      scheduleVersion: 1,
    };

    vi.spyOn(orderRepository, "getById").mockImplementation(async () => savedOrder ?? baseOrder);
    vi.spyOn(orderRepository, "saveOrderWithPaymentAmount").mockImplementation(async (order) => {
      savedOrder = order;
    });
    vi.spyOn(orderRepository, "saveOrder").mockImplementation(async (order) => {
      savedOrder = order;
      return order;
    });

    // Update morning to 500 ml x 1 + 1 L x 2 = 2500 ml (31 + 124 = 155)
    const morningRes = await invokeApp(app, {
      method: "PATCH",
      url: "/api/orders/order-bottle-qty-1/quantity",
      headers: authHeader,
      body: {
        selectedSlotModify: "morning",
        selectedDateModify: futureDate,
        bottles: { "500": 1, "750": 0, "1000": 2 },
      },
    });
    expect(morningRes.status).toBe(200);
    expect(savedOrder.deliveryDates[futureDate].morning).toBe(2500);
    expect(savedOrder.deliveryStatus[futureDate].morning).toMatchObject({
      quantity: 2500,
      bottles: { "500": 1, "750": 0, "1000": 2 },
      totalBottles: 3,
      unitPrice: 155,
    });
    // Evening stays 31 -> total 155 + 31 = 186
    expect(savedOrder.totalPrice).toBe(186);

    // Update evening to 500 ml x 1 + 750 ml x 1 = 1250 ml (31 + 47 = 78)
    const eveningRes = await invokeApp(app, {
      method: "PATCH",
      url: "/api/orders/order-bottle-qty-1/quantity",
      headers: authHeader,
      body: {
        selectedSlotModify: "evening",
        selectedDateModify: futureDate,
        bottles: { "500": 1, "750": 1, "1000": 0 },
      },
    });
    expect(eveningRes.status).toBe(200);
    expect(savedOrder.deliveryDates[futureDate].evening).toBe(1250);
    expect(savedOrder.deliveryStatus[futureDate].evening).toMatchObject({
      quantity: 1250,
      bottles: { "500": 1, "750": 1, "1000": 0 },
      totalBottles: 2,
      unitPrice: 78,
    });
    // 155 + 78 = 233
    expect(savedOrder.totalPrice).toBe(233);
  });

  it("PATCH /api/orders/:orderId/quantity rejects empty bottle counts with 400", async () => {
    vi.spyOn(orderRepository, "getById").mockResolvedValue({
      id: "order-bottle-qty-2",
      userId: "u-1",
      isRecurring: true,
      status: "in-progress",
      deliveryDates: { "2099-10-10": { morning: 1000 } },
      deliveryStatus: { "2099-10-10": { morning: { status: "pending", deliveredBy: null, deliveredAt: null, note: null } } },
      orderItems: [{ productId: milkProduct.id, quantity: "1 L", quantityKey: "1 L", price: 62, totalPrice: 62 }],
      address: approvedAddress,
    } as any);

    const res = await invokeApp(app, {
      method: "PATCH",
      url: "/api/orders/order-bottle-qty-2/quantity",
      headers: authHeader,
      body: {
        selectedSlotModify: "morning",
        selectedDateModify: "2099-10-10",
        bottles: { "500": 0, "750": 0, "1000": 0 },
      },
    });
    expect(res.status).toBe(400);
  });
});
