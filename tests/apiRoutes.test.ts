import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";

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

  function signInAs(role: "user" | "admin") {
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
      isBlocked: false,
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
});
