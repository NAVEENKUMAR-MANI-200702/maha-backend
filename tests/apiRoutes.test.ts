import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { configRepository } from "../src/repositories/configRepository";
import { productRepository } from "../src/repositories/productRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { deliveryService } from "../src/services/deliveryService";
import * as oneTimeOrder from "../src/services/oneTimeOrder";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";
import { subscriptionChangeService } from "../src/services/subscriptionChangeService";
import { AppError } from "../src/middleware/errorHandler";
import fakeCoverage from "./fixtures/fake-coverage.json";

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
      // The fake request has no real stream, so hand the parsed body over and
      // tell express.json() it has already run.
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

describe("Express API routes", () => {
  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async uid => uid);
  });

  it("GET /health returns 200 OK", async () => {
    const res = await invokeApp(app, { method: "GET", url: "/health" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.region).toBe("ap-south-1");
  });

  it("GET /api/products filters soft-deleted products", async () => {
    vi.spyOn(productRepository, "listAll").mockResolvedValue([
      {
        id: "p1",
        name: "Active Milk",
        mainImage: "https://example.com/1.png",
        quantities: {},
        price: 50,
        originalPrice: 60,
        description: "Fresh",
        isRecurringOrder: true,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "p2",
        name: "Deleted Milk",
        mainImage: "https://example.com/2.png",
        quantities: {},
        price: 50,
        originalPrice: 60,
        description: "Old",
        isRecurringOrder: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        deletedAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const res = await invokeApp(app, { method: "GET", url: "/api/products" });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe("p1");
  });

  it("rejects unauthenticated requests to protected routes", async () => {
    const res = await invokeApp(app, { method: "GET", url: "/api/users/me" });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("enforces admin RBAC on /api/users", async () => {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "customer-1",
      email: "c@example.com",
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: "customer-1",
      uid: "customer-1",
      name: "Customer",
      email: "c@example.com",
      notificationToken: "",
      role: "user",
      phoneNumber: "",
      photoURL: "",
      isBlocked: false,
    });

    const res = await invokeApp(app, {
      method: "GET",
      url: "/api/users",
      headers: { Authorization: "Bearer valid-token" },
    });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  const authHeader = { Authorization: "Bearer valid-token" };

  function signInAs(role: "user" | "admin" | "delivery-agent", isBlocked = false) {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "u-1",
      email: "u@example.com",
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: "u-1",
      uid: "u-1",
      name: "U",
      email: "u@example.com",
      notificationToken: "",
      role,
      phoneNumber: "+919876543210",
      phoneVerified: true,
      profileCompleted: true,
      hasPassword: true,
      photoURL: "",
      isBlocked,
    });
  }

  const validProduct = {
    name: "New Milk",
    mainImage: "https://example.com/m.png",
    quantities: { "1 litre": { distancePricing: [{ minKm: 0, maxKm: null, price: 50 }] } },
    price: 50,
    originalPrice: 55,
    description: "Fresh",
    isRecurringOrder: true,
  };

  it("bootstrap creates a plain user even if the body asks for admin", async () => {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: "new-1",
      email: "new@example.com",
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue(null);
    vi.spyOn(userRepository, "getUserWithAddresses").mockResolvedValue(null);
    vi.spyOn(userRepository, "createUser").mockImplementation(async (user) => user);

    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/users/bootstrap",
      headers: authHeader,
      body: { name: "New", role: "admin" },
    });

    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe("user");
    expect(res.body.data.addresses).toEqual([]);
  });

  it("POST /api/products: 401 without token, 403 for user, 201 for admin", async () => {
    const noToken = await invokeApp(app, {
      method: "POST",
      url: "/api/products",
      body: validProduct,
    });
    expect(noToken.status).toBe(401);

    signInAs("user");
    const asUser = await invokeApp(app, {
      method: "POST",
      url: "/api/products",
      headers: authHeader,
      body: validProduct,
    });
    expect(asUser.status).toBe(403);

    signInAs("admin");
    vi.spyOn(productRepository, "create").mockImplementation(async (p) => p);
    const asAdmin = await invokeApp(app, {
      method: "POST",
      url: "/api/products",
      headers: authHeader,
      body: validProduct,
    });
    expect(asAdmin.status).toBe(201);
    expect(asAdmin.body.data.name).toBe("New Milk");
  });

  it("admin create with a missing name returns 400 VALIDATION_ERROR", async () => {
    signInAs("admin");
    const { name: _name, ...withoutName } = validProduct;
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/products",
      headers: authHeader,
      body: withoutName,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("admin PATCH does not pass the client's updatedAt to the repository", async () => {
    signInAs("admin");
    const update = vi
      .spyOn(productRepository, "update")
      .mockImplementation(async (id, updates) => ({ id, ...updates }) as never);

    const res = await invokeApp(app, {
      method: "PATCH",
      url: "/api/products/p1",
      headers: authHeader,
      body: { price: 60, updatedAt: "1999-01-01T00:00:00.000Z" },
    });

    expect(res.status).toBe(200);
    const passed = update.mock.calls[0][1] as { updatedAt?: string; price?: number };
    expect(passed.price).toBe(60);
    expect(passed.updatedAt).toBeDefined();
    expect(passed.updatedAt).not.toBe("1999-01-01T00:00:00.000Z");
  });

  describe("the two new prices of a size", () => {
    const withSize = (size: Record<string, unknown>) => ({
      ...validProduct,
      quantities: { "1 litre": { distancePricing: [], ...size } },
    });
    const create = (body: unknown) =>
      invokeApp(app, { method: "POST", url: "/api/products", headers: authHeader, body });

    it("accepts both prices and stores them, with an empty km range list", async () => {
      signInAs("admin");
      const save = vi.spyOn(productRepository, "create").mockImplementation(async (p) => p);
      const res = await create(withSize({ basePrice: 60, highestPrice: 65 }));
      expect(res.status).toBe(201);
      const saved = save.mock.calls[0][0] as { quantities: Record<string, unknown> };
      expect(saved.quantities["1 litre"]).toMatchObject({ basePrice: 60, highestPrice: 65, distancePricing: [] });
    });

    it("accepts a highest price equal to the base and prices with 2 decimals", async () => {
      signInAs("admin");
      vi.spyOn(productRepository, "create").mockImplementation(async (p) => p);
      expect((await create(withSize({ basePrice: 40, highestPrice: 40 }))).status).toBe(201);
      expect((await create(withSize({ basePrice: 30, highestPrice: 32.5 }))).status).toBe(201);
    });

    it.each([
      ["only the base price", { basePrice: 60 }],
      ["only the highest price", { highestPrice: 65 }],
      ["a base price of 0", { basePrice: 0, highestPrice: 65 }],
      ["a negative base price", { basePrice: -1, highestPrice: 65 }],
      ["a highest price below the base", { basePrice: 60, highestPrice: 59 }],
      ["a price with 3 decimals", { basePrice: 60, highestPrice: 65.005 }],
      ["a price sent as text", { basePrice: "60", highestPrice: "65" }],
      ["a null price", { basePrice: null, highestPrice: 65 }],
    ])("%s gives 400 VALIDATION_ERROR and nothing is written", async (_name, size) => {
      signInAs("admin");
      const save = vi.spyOn(productRepository, "create").mockImplementation(async (p) => p);
      const res = await create(withSize(size));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(save).not.toHaveBeenCalled();
    });

    it("PATCH checks the prices the same way", async () => {
      signInAs("admin");
      const update = vi
        .spyOn(productRepository, "update")
        .mockImplementation(async (id, updates) => ({ id, ...updates }) as never);
      const patch = (size: Record<string, unknown>) =>
        invokeApp(app, {
          method: "PATCH",
          url: "/api/products/p1",
          headers: authHeader,
          body: { quantities: { "1 litre": { distancePricing: [], ...size } } },
        });
      expect((await patch({ basePrice: 60 })).status).toBe(400);
      expect(update).not.toHaveBeenCalled();
      expect((await patch({ basePrice: 60, highestPrice: 65 })).status).toBe(200);
    });

    it("a user cannot send them (403)", async () => {
      signInAs("user");
      const res = await create(withSize({ basePrice: 60, highestPrice: 65 }));
      expect(res.status).toBe(403);
    });
  });

  it("GET /api/products/unknown returns 404 PRODUCT_NOT_FOUND", async () => {
    vi.spyOn(productRepository, "getById").mockResolvedValue(null);
    const res = await invokeApp(app, { method: "GET", url: "/api/products/unknown" });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("PRODUCT_NOT_FOUND");
  });

  // ---- Slice 2: addresses, orders, payments, deliveries ----

  const addressBody = {
    customName: "Home",
    contactName: "Test User",
    phoneNumber: "9000000000",
    houseNumber: "12",
    locality: "Main Road",
    landmark: "Near park",
    city: "Chennai",
    country: "India",
    state: "Tamil Nadu",
    postalCode: "600001",
    latitude: "13.0827",
    longitude: "80.2707",
    addressType: "Home",
  };

  function tomorrow() {
    return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  // Address as the app stores it and sends it inside an order (has createdAt).
  const appAddress = {
    ...addressBody,
    id: "addr-1",
    isDefault: true,
    isApproved: "pending",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("POST /api/users/<other uid>/addresses as a user returns 403", async () => {
    signInAs("user");
    const add = vi.spyOn(addressService, "addAddress");
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/users/someone-else/addresses",
      headers: authHeader,
      body: addressBody,
    });
    expect(res.status).toBe(403);
    expect(add).not.toHaveBeenCalled();
  });

  it("POST own addresses ignores isApproved in the body", async () => {
    signInAs("user");
    const add = vi.spyOn(addressService, "addAddress").mockResolvedValue({} as never);
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/users/u-1/addresses",
      headers: authHeader,
      body: { ...addressBody, isApproved: "approved", setAsDefault: true },
    });
    expect(res.status).toBe(201);
    expect(add).toHaveBeenCalledTimes(1);
    const [uid, input, setAsDefault] = add.mock.calls[0];
    expect(uid).toBe("u-1");
    expect(input).not.toHaveProperty("isApproved");
    expect(setAsDefault).toBe(true);
  });

  it("address approval: 403 for a user, 200 for an admin", async () => {
    const review = vi
      .spyOn(addressService, "reviewAddressApproval")
      .mockResolvedValue({ address: {}, processedOrderIds: [], activationDates: [] } as never);
    signInAs("user");
    const asUser = await invokeApp(app, {
      method: "POST",
      url: "/api/users/u-1/addresses/addr-1/approval",
      headers: authHeader,
      body: { isApproved: "approved", orderIds: [] },
    });
    expect(asUser.status).toBe(403);
    expect(review).not.toHaveBeenCalled();

    signInAs("admin");
    const asAdmin = await invokeApp(app, {
      method: "POST",
      url: "/api/users/u-1/addresses/addr-1/approval",
      headers: authHeader,
      body: { isApproved: "approved", orderIds: ["o-1"] },
    });
    expect(asAdmin.status).toBe(200);
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("address approval: the service gets the signed-in admin as reviewedBy, not one from the body", async () => {
    const review = vi
      .spyOn(addressService, "reviewAddressApproval")
      .mockResolvedValue({ address: {}, processedOrderIds: [], activationDates: [] } as never);
    signInAs("admin");
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/users/u-1/addresses/addr-1/approval",
      headers: authHeader,
      body: { isApproved: "approved", orderIds: [], reviewedBy: { uid: "someone-else", name: "Fake" } },
    });
    expect(res.status).toBe(200);
    expect(review.mock.calls[0][0]).toMatchObject({ reviewedBy: { uid: "u-1", name: "U" } });
  });

  const oneTimeBody = {
    userId: "u-1",
    orderItems: [
      {
        productId: "local-paneer",
        quantityKey: "200 g",
        quantity: "200 g",
        price: 90,
        totalPrice: 180,
      },
    ],
    totalPrice: 180,
    activationDate: null,
    address: appAddress,
    paymentDetails: {
      userId: "u-1",
      amount: 180,
      method: "cod",
      paidAt: null,
      success: false,
    },
    paymentId: "",
  };

  it("POST /api/orders/one-time: blocked user gets 403 USER_BLOCKED; missing activationDate gets 400", async () => {
    const place = vi.spyOn(orderService, "placeOneTimeOrder");
    signInAs("user", true);
    const blocked = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/one-time",
      headers: authHeader,
      body: oneTimeBody,
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("USER_BLOCKED");

    signInAs("user");
    const { activationDate: _a, ...withoutActivation } = oneTimeBody;
    const invalid = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/one-time",
      headers: authHeader,
      body: withoutActivation,
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("VALIDATION_ERROR");
    expect(place).not.toHaveBeenCalled();
  });

  it("app payload contract: the exact one-time body built by checkout.tsx is accepted", async () => {
    signInAs("user");
    const place = vi.spyOn(orderService, "placeOneTimeOrder").mockResolvedValue({ id: "o-1" } as never);
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/one-time",
      headers: authHeader,
      body: oneTimeBody,
    });
    expect(res.status).toBe(201);
    const [uid, payload] = place.mock.calls[0] as [string, Record<string, unknown>];
    expect(uid).toBe("u-1");
    expect(payload).not.toHaveProperty("userId");
    expect(payload).not.toHaveProperty("paymentId");
    expect(payload).not.toHaveProperty("paidAt");
    expect(payload.totalPrice).toBe(180);
  });

  it("the time and the day of a one-time order reach the service; anything else is refused", async () => {
    signInAs("user");
    const place = vi.spyOn(orderService, "placeOneTimeOrder").mockResolvedValue({ id: "o-1" } as never);
    const post = (extra: object) => invokeApp(app, {
      method: "POST", url: "/api/orders/one-time", headers: authHeader, body: { ...oneTimeBody, ...extra },
    });
    expect((await post({ routineType: "evening", deliveryDate: "2026-12-18" })).status).toBe(201);
    expect(place.mock.calls[0][1]).toMatchObject({ routineType: "evening", deliveryDate: "2026-12-18" });
    for (const extra of [{ routineType: "both" }, { routineType: "evening", deliveryDate: "tomorrow" }]) {
      expect((await post(extra)).status).toBe(400);
    }
    expect(place).toHaveBeenCalledTimes(1);
  });

  it("PATCH /api/orders/:id/one-time: needs a login, whole numbers and an unblocked user", async () => {
    const change = vi.spyOn(oneTimeOrder, "changeOneTimeOrder").mockResolvedValue({ id: "o-1" } as never);
    const body = { routineType: "morning", revision: 2, items: [{ productId: "p1", quantityKey: "200 g", quantity: 2 }] };
    const patch = (sent: object, headers: Record<string, string> = authHeader) =>
      invokeApp(app, { method: "PATCH", url: "/api/orders/o-1/one-time", headers, body: sent });
    expect((await patch(body, {})).status).toBe(401);
    signInAs("user", true);
    expect((await patch(body)).status).toBe(403);
    signInAs("user");
    for (const wrong of [{ items: [] }, { routineType: "both" }, { items: [{ ...body.items[0], quantity: 0 }] }, { items: [{ ...body.items[0], quantity: 1.5 }] }]) {
      expect((await patch({ ...body, ...wrong })).status).toBe(400);
    }
    expect(change).not.toHaveBeenCalled();
    expect((await patch(body)).status).toBe(200);
    expect(change).toHaveBeenCalledWith({ ...body, orderId: "o-1", requesterUid: "u-1", requesterRole: "user" });
  });

  it("app payload contract: the exact subscription body built by checkout.tsx is accepted", async () => {
    signInAs("user");
    const place = vi
      .spyOn(orderService, "placeRecurringOrder")
      .mockResolvedValue({ id: "o-2" } as never);
    const start = Date.now() + 24 * 60 * 60 * 1000;
    const body = {
      userId: "u-1",
      orderItems: [
        {
          productId: "local-milk",
          quantityKey: "500 ml",
          quantity: "500 ml",
          price: 30,
          totalPrice: 30,
        },
      ],
      pricingSnapshot: {
        distanceKm: 1.2,
        quantityPrices: { "500 ml": 30, "1 litre": 58 },
      },
      totalPrice: 300,
      recurrenceType: "daily",
      quantity: "500 ml",
      routineType: "morning",
      activationDate: start,
      endDate: start + 9 * 24 * 60 * 60 * 1000,
      address: appAddress,
      paymentDetails: {
        userId: "u-1",
        amount: 300,
        method: "cod",
        paidAt: null,
        success: false,
      },
      paymentId: "",
      durationDays: 10,
    };
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/recurring",
      headers: authHeader,
      body,
    });
    expect(res.status).toBe(201);
    const [, payload] = place.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).not.toHaveProperty("userId");
    expect(payload).not.toHaveProperty("paymentId");
    expect(payload).not.toHaveProperty("paidAt");
    expect(payload.durationDays).toBe(10);
  });

  describe("POST /api/orders/recurring schedule field", () => {
    const baseBody = () => {
      const start = Date.now() + 24 * 60 * 60 * 1000;
      return {
        orderItems: [
          { productId: "local-milk", quantityKey: "500 ml", quantity: "500 ml", price: 30, totalPrice: 30 },
        ],
        totalPrice: 210,
        recurrenceType: "14days",
        quantity: "500 ml",
        routineType: "morning",
        activationDate: start,
        durationDays: 14,
        address: appAddress,
        paymentDetails: { userId: "u-1", amount: 210, method: "cod", paidAt: null, success: false },
      };
    };
    const post = (extra: Record<string, unknown>) =>
      invokeApp(app, {
        method: "POST",
        url: "/api/orders/recurring",
        headers: authHeader,
        body: { ...baseBody(), ...extra },
      });

    it("rejects an unknown frequency, a weekday of 7 and a malformed custom date with 400", async () => {
      signInAs("user");
      const place = vi.spyOn(orderService, "placeRecurringOrder").mockResolvedValue({ id: "o-3" } as never);
      const bad = [
        { startDate: "2026-12-18", frequency: "weekly" },
        { startDate: "2026-12-18", frequency: "weekdays", weekdays: [7] },
        { startDate: "2026-12-18", frequency: "custom", dates: ["2026-12-1"] },
      ];
      for (const schedule of bad) {
        const res = await post({ schedule });
        expect(res.status).toBe(400);
      }
      expect(place).not.toHaveBeenCalled();
    });

    it("passes a valid schedule to the service intact", async () => {
      signInAs("user");
      const place = vi.spyOn(orderService, "placeRecurringOrder").mockResolvedValue({ id: "o-4" } as never);
      const schedule = { startDate: "2026-12-18", frequency: "weekdays", weekdays: [1, 3, 5] };
      const res = await post({ schedule });
      expect(res.status).toBe(201);
      const [, payload] = place.mock.calls[0] as [string, Record<string, unknown>];
      expect(payload.schedule).toEqual(schedule);
    });

    it("durationDays 31 is accepted and 32 is refused, with and without a schedule", async () => {
      signInAs("user");
      const place = vi.spyOn(orderService, "placeRecurringOrder").mockResolvedValue({ id: "o-6" } as never);
      const schedule = { startDate: "2026-12-18", frequency: "daily" };
      expect((await post({ durationDays: 31 })).status).toBe(201);
      expect((await post({ durationDays: 31, schedule })).status).toBe(201);
      expect(place).toHaveBeenCalledTimes(2);
      const noSchedule = await post({ durationDays: 32 });
      expect(noSchedule.status).toBe(400);
      expect(noSchedule.body.error.code).toBe("VALIDATION_ERROR");
      expect((await post({ durationDays: 32, schedule })).status).toBe(400);
      expect(place).toHaveBeenCalledTimes(2);
    });

    it("passes no schedule when the body has none", async () => {
      signInAs("user");
      const place = vi.spyOn(orderService, "placeRecurringOrder").mockResolvedValue({ id: "o-5" } as never);
      const res = await post({});
      expect(res.status).toBe(201);
      const [, payload] = place.mock.calls[0] as [string, Record<string, unknown>];
      expect(payload).not.toHaveProperty("schedule");
    });
  });

  it("POST /api/orders/:id/deliver as a user returns 403", async () => {
    signInAs("user");
    const deliver = vi.spyOn(orderService, "markAsDelivered");
    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/orders/o-1/deliver",
      headers: authHeader,
      body: { routineType: "morning", dateString: tomorrow() },
    });
    expect(res.status).toBe(403);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("GET /api/deliveries: 403 for a user, 200 for a delivery agent", async () => {
    const list = vi
      .spyOn(deliveryService, "listDeliveries")
      .mockResolvedValue({ items: [], nextCursor: null } as never);
    const url = `/api/deliveries?date=${tomorrow()}&slot=morning`;

    signInAs("user");
    const asUser = await invokeApp(app, { method: "GET", url, headers: authHeader });
    expect(asUser.status).toBe(403);

    signInAs("delivery-agent");
    const asAgent = await invokeApp(app, { method: "GET", url, headers: authHeader });
    expect(asAgent.status).toBe(200);
    expect(list).toHaveBeenCalledTimes(1);
  });

  describe("day changes (plan v6, S2)", () => {
    const changeBody = {
      requestId: "req-12345678",
      scheduleVersion: 0,
      totalPrice: 478,
      change: { type: "skip", date: "2026-12-19", slots: ["morning"] },
    };
    const post = (url: string, body: unknown) =>
      invokeApp(app, { method: "POST", url, headers: authHeader, body });

    it("POST /changes: the service gets the order, the person, and the body as sent", async () => {
      signInAs("user");
      const change = vi
        .spyOn(subscriptionChangeService, "change")
        .mockResolvedValue({ order: { id: "o-1" }, changed: true, replayed: false, summary: {} } as never);
      const res = await post("/api/orders/o-1/changes", changeBody);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ changed: true, replayed: false });
      expect(change).toHaveBeenCalledWith({
        orderId: "o-1",
        requesterUid: "u-1",
        requesterRole: "user",
        requestId: "req-12345678",
        scheduleVersion: 0,
        totalPrice: 478,
        change: changeBody.change,
      });
    });

    it("POST /changes/preview needs no requestId, version or total, and saves nothing", async () => {
      signInAs("user");
      const preview = vi
        .spyOn(subscriptionChangeService, "preview")
        .mockResolvedValue({ scheduleVersion: 3, summary: { totalAfter: 478 } } as never);
      const res = await post("/api/orders/o-1/changes/preview", { change: changeBody.change });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ scheduleVersion: 3, summary: { totalAfter: 478 } });
      expect(preview).toHaveBeenCalledWith({
        orderId: "o-1",
        requesterUid: "u-1",
        requesterRole: "user",
        change: changeBody.change,
      });
    });

    it("GET /changes returns the history for the order", async () => {
      signInAs("admin");
      const list = vi.spyOn(subscriptionChangeService, "listChanges").mockResolvedValue([{ id: "req-1" }] as never);
      const res = await invokeApp(app, { method: "GET", url: "/api/orders/o-1/changes", headers: authHeader });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([{ id: "req-1" }]);
      expect(list).toHaveBeenCalledWith({ orderId: "o-1", requesterUid: "u-1", requesterRole: "admin" });
    });

    it("a blocked user gets 403 USER_BLOCKED, and without a token 401", async () => {
      signInAs("user", true);
      const change = vi.spyOn(subscriptionChangeService, "change");
      const blocked = await post("/api/orders/o-1/changes", changeBody);
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe("USER_BLOCKED");
      expect(change).not.toHaveBeenCalled();

      const anonymous = await invokeApp(app, { method: "POST", url: "/api/orders/o-1/changes", body: changeBody });
      expect(anonymous.status).toBe(401);
    });

    it.each([
      ["a short requestId", { requestId: "abc" }],
      ["a requestId with a space", { requestId: "req 12345678" }],
      ["a requestId of 65 characters", { requestId: "a".repeat(65) }],
      ["no scheduleVersion", { scheduleVersion: undefined }],
      ["no totalPrice", { totalPrice: undefined }],
      ["an unknown type", { change: { type: "teleport", date: "2026-12-19", slots: ["morning"] } }],
      ["no slots", { change: { type: "skip", date: "2026-12-19", slots: [] } }],
      ["the same slot twice", { change: { type: "skip", date: "2026-12-19", slots: ["morning", "morning"] } }],
      ["three slots", { change: { type: "skip", date: "2026-12-19", slots: ["morning", "evening", "morning"] } }],
      ["a date that is not YYYY-MM-DD", { change: { type: "skip", date: "19/12/2026", slots: ["morning"] } }],
      ["a move without toDate", { change: { type: "move", fromDate: "2026-12-19", slots: ["morning"] } }],
    ])("%s gives 400 VALIDATION_ERROR and calls nothing", async (_name, patch) => {
      signInAs("user");
      const change = vi.spyOn(subscriptionChangeService, "change");
      const res = await post("/api/orders/o-1/changes", { ...changeBody, ...patch });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(change).not.toHaveBeenCalled();
    });

    it("restore, add and move are accepted", async () => {
      signInAs("user");
      const change = vi
        .spyOn(subscriptionChangeService, "change")
        .mockResolvedValue({ order: {}, changed: true, replayed: false, summary: {} } as never);
      for (const body of [
        { type: "restore", date: "2026-12-19", slots: ["morning", "evening"] },
        { type: "add", date: "2026-12-20", slots: ["evening"] },
        { type: "move", fromDate: "2026-12-19", toDate: "2026-12-22", slots: ["morning"] },
      ]) {
        expect((await post("/api/orders/o-1/changes", { ...changeBody, change: body })).status).toBe(200);
      }
      expect(change).toHaveBeenCalledTimes(3);
    });

    it("a plan change is accepted with a frequency, a time slot, or both, and reaches the service as sent", async () => {
      signInAs("user");
      const change = vi
        .spyOn(subscriptionChangeService, "change")
        .mockResolvedValue({ order: {}, changed: true, replayed: false, summary: {} } as never);
      const bodies = [
        { type: "plan", fromDate: "2026-12-20", frequency: "alternate" },
        { type: "plan", fromDate: "2026-12-20", frequency: "weekdays", weekdays: [1, 3, 5] },
        { type: "plan", fromDate: "2026-12-20", frequency: "custom", dates: ["2026-12-22", "2026-12-24"] },
        { type: "plan", fromDate: "2026-12-20", routineType: "evening" },
        { type: "plan", fromDate: "2026-12-20", frequency: "daily", routineType: "both" },
      ];
      for (const body of bodies) {
        expect((await post("/api/orders/o-1/changes", { ...changeBody, change: body })).status).toBe(200);
      }
      expect(change).toHaveBeenCalledTimes(5);
      expect(change.mock.calls.map((call) => call[0].change)).toEqual(bodies);
      const preview = vi
        .spyOn(subscriptionChangeService, "preview")
        .mockResolvedValue({ scheduleVersion: 0, summary: {} } as never);
      expect((await post("/api/orders/o-1/changes/preview", { change: bodies[0] })).status).toBe(200);
      expect(preview).toHaveBeenCalledTimes(1);
    });

    it("an address change and a cancel of the waiting request are accepted", async () => {
      signInAs("user");
      const change = vi
        .spyOn(subscriptionChangeService, "change")
        .mockResolvedValue({ order: {}, changed: true, replayed: false, summary: {} } as never);
      const bodies = [{ type: "address", addressId: "addr-b" }, { type: "cancelAddress" }];
      for (const body of bodies) {
        expect((await post("/api/orders/o-1/changes", { ...changeBody, change: body })).status).toBe(200);
      }
      expect(change.mock.calls.map((call) => call[0].change)).toEqual(bodies);
    });

    it.each([
      ["an address change without an address", { type: "address" }],
      ["an address change with an empty address id", { type: "address", addressId: "" }],
      ["an address change with an address id that is too long", { type: "address", addressId: "a".repeat(129) }],
      ["a cancel with an unknown type spelling", { type: "cancel_address" }],
    ])("%s gives 400 VALIDATION_ERROR and calls nothing", async (_name, body) => {
      signInAs("user");
      const change = vi.spyOn(subscriptionChangeService, "change");
      const res = await post("/api/orders/o-1/changes", { ...changeBody, change: body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(change).not.toHaveBeenCalled();
    });

    it.each([
      ["a plan with neither frequency nor time slot", { type: "plan", fromDate: "2026-12-20" }],
      ["a plan without a date", { type: "plan", frequency: "daily" }],
      ["a plan with an unknown frequency", { type: "plan", fromDate: "2026-12-20", frequency: "monthly" }],
      ["a plan with an unknown time slot", { type: "plan", fromDate: "2026-12-20", routineType: "noon" }],
      ["a plan with weekday 7", { type: "plan", fromDate: "2026-12-20", frequency: "weekdays", weekdays: [7] }],
      ["a plan with a repeated weekday", { type: "plan", fromDate: "2026-12-20", frequency: "weekdays", weekdays: [1, 1] }],
      ["a plan with no custom date", { type: "plan", fromDate: "2026-12-20", frequency: "custom", dates: [] }],
      ["a plan with a date that is not YYYY-MM-DD", { type: "plan", fromDate: "20/12/2026", frequency: "daily" }],
    ])("%s gives 400 VALIDATION_ERROR and calls nothing", async (_name, body) => {
      signInAs("user");
      const change = vi.spyOn(subscriptionChangeService, "change");
      const res = await post("/api/orders/o-1/changes", { ...changeBody, change: body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(change).not.toHaveBeenCalled();
    });

    it("old POST /skip and /restore: same body, same reply shape", async () => {
      signInAs("user");
      const skip = vi
        .spyOn(orderService, "skipDeliverySlot")
        .mockResolvedValue({ order: { id: "o-1" }, changed: true, message: "Tomorrow’s delivery cancelled." } as never);
      const restore = vi
        .spyOn(orderService, "restoreDeliverySlot")
        .mockResolvedValue({ order: { id: "o-1" }, changed: false, message: "No skipped delivery is available to restore." } as never);
      const body = { routineType: "both", selectedDate: "2026-12-19" };

      const skipped = await post("/api/orders/o-1/skip", body);
      expect(skipped.status).toBe(200);
      expect(skipped.body).toEqual({ data: { order: { id: "o-1" }, changed: true, message: "Tomorrow’s delivery cancelled." } });
      expect(skip).toHaveBeenCalledWith({ orderId: "o-1", requesterUid: "u-1", requesterRole: "user", routineType: "both", selectedDate: "2026-12-19" });

      const restored = await post("/api/orders/o-1/restore", body);
      expect(restored.status).toBe(200);
      expect(restored.body.data).toMatchObject({ changed: false, message: "No skipped delivery is available to restore." });
      expect(restore).toHaveBeenCalledTimes(1);

      expect((await post("/api/orders/o-1/skip", { routineType: "noon", selectedDate: "2026-12-19" })).status).toBe(400);
    });

    it("the new refusals reach the app as 4xx with the plan's code and message", async () => {
      signInAs("user");
      vi.spyOn(orderService, "skipDeliverySlot").mockRejectedValue(
        new AppError("This delivery can no longer be modified.", 409, "SLOT_LOCKED"),
      );
      const res = await post("/api/orders/o-1/skip", { routineType: "morning", selectedDate: "2026-12-17" });
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({ code: "SLOT_LOCKED", message: "This delivery can no longer be modified." });
    });
  });

  it("POST /api/payments/:id/mark-paid: 403 for a user and an agent, 200 for an admin", async () => {
    const mark = vi
      .spyOn(paymentService, "updatePaymentStatus")
      .mockResolvedValue({ ok: true } as never);
    const request = () =>
      invokeApp(app, {
        method: "POST",
        url: "/api/payments/pay-1/mark-paid",
        headers: authHeader,
        body: { orderId: "o-1", userId: "u-1" },
      });

    signInAs("user");
    expect((await request()).status).toBe(403);
    signInAs("delivery-agent");
    expect((await request()).status).toBe(403);
    expect(mark).not.toHaveBeenCalled();

    signInAs("admin");
    expect((await request()).status).toBe(200);
    expect(mark).toHaveBeenCalledTimes(1);
  });
});

describe("Coverage config routes", () => {
  const app = createApp();
  const auth = { Authorization: "Bearer valid-token" };

  function signInAs(role: "admin" | "user") {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: `${role}-1`,
      email: `${role}@example.com`,
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: `${role}-1`,
      uid: `${role}-1`,
      name: role,
      email: `${role}@example.com`,
      notificationToken: "",
      role,
      phoneNumber: "",
      photoURL: "",
      isBlocked: false,
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async uid => uid);
  });

  it("GET /api/config/coverage is public and returns null when unset", async () => {
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(null);
    const res = await invokeApp(app, { method: "GET", url: "/api/config/coverage" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: null });
  });

  it("GET /api/config/coverage returns the stored GeoJSON", async () => {
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(fakeCoverage);
    const res = await invokeApp(app, { method: "GET", url: "/api/config/coverage" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(fakeCoverage);
  });

  it("PUT /api/config/coverage stores valid GeoJSON for an admin", async () => {
    signInAs("admin");
    const setSpy = vi
      .spyOn(configRepository, "setCoverage")
      .mockImplementation(async (value) => value);
    const res = await invokeApp(app, {
      method: "PUT",
      url: "/api/config/coverage",
      headers: auth,
      body: fakeCoverage,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(fakeCoverage);
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it("PUT /api/config/coverage is forbidden for a normal user", async () => {
    signInAs("user");
    const setSpy = vi.spyOn(configRepository, "setCoverage");
    const res = await invokeApp(app, {
      method: "PUT",
      url: "/api/config/coverage",
      headers: auth,
      body: fakeCoverage,
    });
    expect(res.status).toBe(403);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("PUT /api/config/coverage rejects invalid GeoJSON with INVALID_COVERAGE", async () => {
    signInAs("admin");
    const setSpy = vi.spyOn(configRepository, "setCoverage");
    const res = await invokeApp(app, {
      method: "PUT",
      url: "/api/config/coverage",
      headers: auth,
      body: { type: "FeatureCollection", features: [] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_COVERAGE");
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("DELETE /api/config/coverage clears the coverage for an admin", async () => {
    signInAs("admin");
    const delSpy = vi.spyOn(configRepository, "deleteCoverage").mockResolvedValue();
    const res = await invokeApp(app, {
      method: "DELETE",
      url: "/api/config/coverage",
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: null });
    expect(delSpy).toHaveBeenCalledTimes(1);
  });

  it("DELETE /api/config/coverage is forbidden for a normal user", async () => {
    signInAs("user");
    const delSpy = vi.spyOn(configRepository, "deleteCoverage");
    const res = await invokeApp(app, {
      method: "DELETE",
      url: "/api/config/coverage",
      headers: auth,
    });
    expect(res.status).toBe(403);
    expect(delSpy).not.toHaveBeenCalled();
  });
});

describe("Address coverage check", () => {
  const app = createApp();
  const auth = { Authorization: "Bearer valid-token" };

  const baseAddress = {
    customName: "Home",
    contactName: "Test User",
    phoneNumber: "9999999999",
    houseNumber: "12",
    locality: "Somewhere",
    landmark: "Near park",
    city: "Typed City",
    state: "Typed State",
    country: "Typed Country",
    postalCode: "641001",
    addressType: "Home",
  };
  const INSIDE = { latitude: "11.07", longitude: "76.95" };
  const OUTSIDE = { latitude: "11.5", longitude: "77.0" };
  const existingInside = {
    ...baseAddress,
    id: "a1",
    city: "Coimbatore",
    state: "Tamil Nadu",
    country: "India",
    ...INSIDE,
    isApproved: "approved",
    isDefault: true,
  };

  function signInAs(role: "admin" | "user", uid = "user-1") {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: role === "admin" ? "admin-1" : uid,
      email: "x@example.com",
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: role === "admin" ? "admin-1" : uid,
      uid: role === "admin" ? "admin-1" : uid,
      name: role,
      email: "x@example.com",
      notificationToken: "",
      role,
      phoneNumber: "",
      photoURL: "",
      isBlocked: false,
    });
  }

  function spies(existing: any[] = []) {
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 13.08, longitude: 80.27 });
    // Moving a pin now checks for orders that wait for the address: none here.
    vi.spyOn(orderRepository, "listAllByUser").mockResolvedValue([]);
    vi.spyOn(userRepository, "getAddresses").mockResolvedValue(existing as never);
    vi.spyOn(userRepository, "getAddressById").mockImplementation(
      async (_uid, id) => (existing.find((a) => a.id === id) ?? null) as never,
    );
    vi.spyOn(userRepository, "getUserWithAddresses").mockResolvedValue({
      id: "user-1",
    } as never);
    vi.spyOn(userRepository, "updateUserFields").mockResolvedValue(undefined as never);
    return vi.spyOn(userRepository, "saveAddress").mockImplementation(
      async (_uid, address) => address,
    );
  }

  const coverageOn = () =>
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(fakeCoverage);
  const coverageOff = () =>
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(null);

  const post = (body: unknown, url = "/api/users/user-1/addresses") =>
    invokeApp(app, { method: "POST", url, headers: auth, body });
  const patch = (updates: unknown, id = "a1", url = "/api/users/user-1/addresses") =>
    invokeApp(app, {
      method: "PATCH",
      url: `${url}/${id}`,
      headers: auth,
      body: { updates },
    });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async uid => uid);
  });

  it("coverage unset: creating an address without a point still works", async () => {
    signInAs("user");
    coverageOff();
    const save = spies();
    const res = await post(baseAddress);
    expect(res.status).toBe(201);
    expect(save.mock.calls[0][1]).toMatchObject({ city: "Typed City" });
  });

  it("coverage set, inside: saves with city/state/country from the area", async () => {
    signInAs("user");
    coverageOn();
    const save = spies();
    const res = await post({ ...baseAddress, ...INSIDE });
    expect(res.status).toBe(201);
    expect(save.mock.calls[0][1]).toMatchObject({
      city: "Coimbatore",
      state: "Tamil Nadu",
      country: "India",
    });
  });

  it("coverage set, outside: 422 ADDRESS_OUTSIDE_COVERAGE and nothing saved", async () => {
    signInAs("user");
    coverageOn();
    const save = spies();
    const res = await post({ ...baseAddress, ...OUTSIDE });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("ADDRESS_OUTSIDE_COVERAGE");
    expect(save).not.toHaveBeenCalled();
    expect(userRepository.updateUserFields).not.toHaveBeenCalled();
  });

  it("coverage set, no point: 400 ADDRESS_LOCATION_REQUIRED", async () => {
    signInAs("user");
    coverageOn();
    const save = spies();
    const res = await post(baseAddress);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ADDRESS_LOCATION_REQUIRED");
    expect(save).not.toHaveBeenCalled();
  });

  it("coverage set, non-numeric point: 400 ADDRESS_LOCATION_REQUIRED", async () => {
    signInAs("user");
    coverageOn();
    spies();
    const res = await post({ ...baseAddress, latitude: "abc", longitude: "xyz" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ADDRESS_LOCATION_REQUIRED");
  });

  it("edit: an outside saved address with the same point can change other fields", async () => {
    signInAs("user");
    coverageOn();
    const old = { ...existingInside, ...OUTSIDE, city: "Old City" };
    const save = spies([old]);
    const res = await patch({ customName: "Renamed" });
    expect(res.status).toBe(200);
    expect(save.mock.calls[0][1]).toMatchObject({
      customName: "Renamed",
      city: "Old City",
    });
  });

  it("edit: moving the point outside is rejected with 422", async () => {
    signInAs("user");
    coverageOn();
    const save = spies([existingInside]);
    const res = await patch(OUTSIDE);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("ADDRESS_OUTSIDE_COVERAGE");
    expect(save).not.toHaveBeenCalled();
  });

  it("edit: moving an old address without a point inside works", async () => {
    signInAs("user");
    coverageOn();
    const { latitude, longitude, ...noPoint } = existingInside;
    const save = spies([noPoint]);
    const res = await patch({ ...INSIDE, city: "Typed City" });
    expect(res.status).toBe(200);
    expect(save.mock.calls[0][1]).toMatchObject({
      latitude: "11.07",
      city: "Coimbatore",
    });
  });

  it("edit: an old address without a point and no new point is rejected", async () => {
    signInAs("user");
    coverageOn();
    const { latitude, longitude, ...noPoint } = existingInside;
    const save = spies([noPoint]);
    const res = await patch({ customName: "Renamed" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ADDRESS_LOCATION_REQUIRED");
    expect(save).not.toHaveBeenCalled();
  });

  it("edit: moving to another inside point refreshes city/state/country", async () => {
    signInAs("user");
    coverageOn();
    const save = spies([{ ...existingInside, city: "Stale" }]);
    const res = await patch({ latitude: "11.22", longitude: "77.22", city: "Typed City" });
    expect(res.status).toBe(200);
    expect(save.mock.calls[0][1]).toMatchObject({ city: "Coimbatore" });
  });

  it("an admin editing a user's address follows the same rules", async () => {
    signInAs("admin");
    coverageOn();
    const save = spies([existingInside]);
    const res = await patch(OUTSIDE);
    expect(res.status).toBe(422);
    expect(save).not.toHaveBeenCalled();
  });

  it("a stored coverage that no longer parses fails closed with 500", async () => {
    signInAs("user");
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue({ type: "nope" });
    const save = spies();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await post({ ...baseAddress, ...INSIDE });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("COVERAGE_CONFIG_INVALID");
    expect(save).not.toHaveBeenCalled();
  });
});

describe("Center location config routes", () => {
  const app = createApp();
  const auth = { Authorization: "Bearer valid-token" };
  const stored = {
    latitude: 11.0,
    longitude: 77.0,
    name: "Main shop",
    address: "1 Market Road",
    highestPriceKm: 15,
  };

  function signInAs(role: "admin" | "user") {
    vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
      uid: `${role}-1`,
      email: `${role}@example.com`,
    } as never);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      id: `${role}-1`,
      uid: `${role}-1`,
      name: role,
      email: `${role}@example.com`,
      notificationToken: "",
      role,
      phoneNumber: "+919876543210",
      phoneVerified: true,
      profileCompleted: true,
      hasPassword: true,
      photoURL: "",
      isBlocked: false,
    });
  }

  const put = (body: unknown) =>
    invokeApp(app, { method: "PUT", url: "/api/config/location", headers: auth, body });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async uid => uid);
  });

  it("GET is public and returns the new center fields when set", async () => {
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(stored);
    const res = await invokeApp(app, { method: "GET", url: "/api/config/location" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(stored);
  });

  it("GET of a center with only a point returns only the point", async () => {
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 11, longitude: 77 });
    const res = await invokeApp(app, { method: "GET", url: "/api/config/location" });
    expect(res.body.data).toEqual({ latitude: 11, longitude: 77 });
  });

  it("PUT with only the point keeps the stored name, address and highestPriceKm", async () => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(stored);
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 12.5, longitude: 78.5 });
    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith({ ...stored, latitude: 12.5, longitude: 78.5 });
    expect(res.body.data).toEqual({ ...stored, latitude: 12.5, longitude: 78.5 });
  });

  it("PUT sets new fields and keeps the others", async () => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue({ latitude: 11, longitude: 77 });
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77, name: "Main shop", highestPriceKm: 15 });
    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith({ latitude: 11, longitude: 77, name: "Main shop", highestPriceKm: 15 });
  });

  it("PUT with null clears that field only", async () => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(stored);
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77, highestPriceKm: null });
    expect(res.status).toBe(200);
    const saved = set.mock.calls[0][0];
    expect(saved).not.toHaveProperty("highestPriceKm");
    expect(saved).toMatchObject({ name: "Main shop", address: "1 Market Road" });
  });

  it("PUT works when no center is stored yet", async () => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(null);
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77 });
    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith({ latitude: 11, longitude: 77 });
  });

  it.each([
    ["0", 0],
    ["0.09", 0.09],
    ["100.5", 100.5],
    ["text", "15"],
  ])("highestPriceKm %s gives 400 and nothing is written", async (_name, value) => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(stored);
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77, highestPriceKm: value });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([0.1, 15, 100])("highestPriceKm %s is accepted", async (value) => {
    signInAs("admin");
    vi.spyOn(configRepository, "getHubLocation").mockResolvedValue(null);
    vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77, highestPriceKm: value });
    expect(res.status).toBe(200);
  });

  it("a user gets 403 and nothing is written", async () => {
    signInAs("user");
    const set = vi.spyOn(configRepository, "setHubLocation").mockImplementation(async (l) => l);
    const res = await put({ latitude: 11, longitude: 77, highestPriceKm: 15 });
    expect(res.status).toBe(403);
    expect(set).not.toHaveBeenCalled();
  });

  it("no token gives 401", async () => {
    const res = await invokeApp(app, {
      method: "PUT",
      url: "/api/config/location",
      body: { latitude: 11, longitude: 77 },
    });
    expect(res.status).toBe(401);
  });
});
