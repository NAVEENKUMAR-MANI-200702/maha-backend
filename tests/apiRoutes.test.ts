import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { deliveryService } from "../src/services/deliveryService";
import { orderService } from "../src/services/orderService";
import { paymentService } from "../src/services/paymentService";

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
      phoneNumber: "",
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
