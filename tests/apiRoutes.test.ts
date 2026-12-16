import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { configRepository } from "../src/repositories/configRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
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
