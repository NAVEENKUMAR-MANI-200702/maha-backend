import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { auditLogRepository } from "../src/repositories/auditLogRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { paymentRepository } from "../src/repositories/paymentRepository";
import { productRepository } from "../src/repositories/productRepository";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { dashboardService } from "../src/services/dashboardService";
import { deliveryService } from "../src/services/deliveryService";
import { mediaService } from "../src/services/mediaService";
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

const authHeader = { Authorization: "Bearer valid-token" };

function signInAs(role: "user" | "admin" | "delivery-agent") {
  vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
    uid: "admin-1",
    email: "admin@mahaas.in",
  } as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
    id: "admin-1",
    uid: "admin-1",
    name: "Maha Admin",
    email: "admin@mahaas.in",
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

describe("Admin panel v2 backend endpoints", () => {
  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async (uid) => uid);
    vi.spyOn(auditLogRepository, "insert").mockResolvedValue(undefined);
  });

  it("GET /api/audit-logs rejects non-admins and serves paginated items to admins", async () => {
    signInAs("user");
    expect(
      (await invokeApp(app, { method: "GET", url: "/api/audit-logs", headers: authHeader })).status,
    ).toBe(403);

    signInAs("admin");
    const listPage = vi.spyOn(auditLogRepository, "listPage").mockResolvedValue({
      items: [
        {
          id: "log-1",
          action: "address.approved",
          entityType: "address",
          entityId: "addr-1",
          actorUid: "admin-1",
          actorName: "Maha Admin",
          summary: "Approved Home",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
      ],
      total: 1,
      page: 1,
      limit: 25,
      totalPages: 1,
      hasMore: false,
    });

    const res = await invokeApp(app, {
      method: "GET",
      url: "/api/audit-logs?entityType=address&page=1&limit=25",
      headers: authHeader,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    expect(listPage).toHaveBeenCalledWith(expect.objectContaining({ entityType: "address", page: 1, limit: 25 }));
  });

  it("GET /api/dashboard/summary enforces admin auth and returns aggregated KPIs", async () => {
    signInAs("delivery-agent");
    expect(
      (await invokeApp(app, { method: "GET", url: "/api/dashboard/summary", headers: authHeader })).status,
    ).toBe(403);

    signInAs("admin");
    const summarySpy = vi.spyOn(dashboardService, "getSummary").mockResolvedValue({
      date: "2026-12-25",
      month: "2026-12",
      morning: { total: 10, delivered: 6, skipped: 1, pending: 3 },
      evening: { total: 5, delivered: 0, skipped: 0, pending: 5 },
      packing: { morning: [], evening: [] },
      approvals: { pendingAddressesCount: 2, pendingOrdersCount: 1, pendingAddressChangesCount: 1, totalPendingActions: 3 },
      subscriptions: { activeCount: 12, oneTimePendingCount: 2 },
      catalog: { totalProductsCount: 8, outOfStockProductsCount: 1 },
      people: { totalCustomersCount: 40, totalAgentsCount: 3, blockedUsersCount: 0 },
      revenue: { unpaidAmount: 4200, unpaidCount: 5, paidThisMonthAmount: 18900, paidThisMonthCount: 19 },
      routes: { totalActive: 8, overCapacityCount: 0, unassignedApprovedCount: 0, invalidCoordinatesCount: 0 },
      alerts: { totalOpen: 0, criticalCount: 0 },
      recentAuditLogs: [],
    });

    const res = await invokeApp(app, {
      method: "GET",
      url: "/api/dashboard/summary?date=2026-12-25",
      headers: authHeader,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.revenue.paidThisMonthAmount).toBe(18900);
    expect(summarySpy).toHaveBeenCalledWith("2026-12-25");
  });

  it("POST /api/users/:userId/addresses/:addressId/approval forwards declineReasonCode & declineNote", async () => {
    signInAs("admin");
    const reviewSpy = vi.spyOn(addressService, "reviewAddressApproval").mockResolvedValue({
      address: { customName: "Home", id: "addr-1", isApproved: "declined" } as any,
      processedOrderIds: ["ord-1"],
      activationDates: [],
      addressChangeOrderIds: [],
    });

    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/users/cust-1/addresses/addr-1/approval",
      headers: authHeader,
      body: {
        isApproved: "declined",
        orderIds: ["ord-1"],
        declineReasonCode: "outside_zone",
        declineNote: "3 km past service area",
      },
    });
    expect(res.status).toBe(200);
    expect(reviewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        declineReasonCode: "outside_zone",
        declineNote: "3 km past service area",
      }),
    );
  });

  it("PATCH /api/users/:userId/addresses/:addressId/pricing validates and calls future-only update", async () => {
    signInAs("admin");
    const updateSpy = vi.spyOn(addressService, "updateApprovedAddressPricing").mockResolvedValue({
      address: { customName: "Home", id: "addr-1" } as any,
      effectiveDate: "2099-01-02",
      updatedOrderCount: 1,
      updatedSlotCount: 10,
    });

    const invalid = await invokeApp(app, {
      method: "PATCH",
      url: "/api/users/cust-1/addresses/addr-1/pricing",
      headers: authHeader,
      body: { litrePrices: [{ productId: "p1", price: -5 }] },
    });
    expect(invalid.status).toBe(400);

    const res = await invokeApp(app, {
      method: "PATCH",
      url: "/api/users/cust-1/addresses/addr-1/pricing",
      headers: authHeader,
      body: {
        litrePrices: [{ productId: "p1", price: 62 }],
        effectiveDate: "2099-01-02",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.updatedSlotCount).toBe(10);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        effectiveDate: "2099-01-02",
        litrePrices: [{ productId: "p1", price: 62 }],
      }),
    );
  });

  it("PATCH /api/users/:userId/addresses/:addressId/agent validates role and persists default agent", async () => {
    signInAs("admin");
    const spy = vi.spyOn(addressService, "assignDefaultAgent").mockResolvedValue({
      address: { customName: "Home", id: "addr-1", defaultDeliveryAgentId: "agent-1" } as any,
      agentName: "Ravi",
    });

    const res = await invokeApp(app, {
      method: "PATCH",
      url: "/api/users/cust-1/addresses/addr-1/agent",
      headers: authHeader,
      body: { agentId: "agent-1" },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.agentName).toBe("Ravi");
    expect(spy).toHaveBeenCalledWith({ userId: "cust-1", addressId: "addr-1", agentId: "agent-1" });
  });

  it("delivery agent override & packing summary work as expected", async () => {
    signInAs("delivery-agent");
    expect(
      (
        await invokeApp(app, {
          method: "POST",
          url: "/api/deliveries/assign-agent",
          headers: authHeader,
          body: { orderIds: ["o1"], date: "2026-12-25", slot: "morning", agentId: "agent-1" },
        })
      ).status,
    ).toBe(403);

    const packingSpy = vi.spyOn(deliveryService, "getPackingSummary").mockResolvedValue({
      date: "2026-12-25",
      slot: "morning",
      totals: { orders: 3, pending: 2, delivered: 1, skipped: 0 },
      byProduct: [],
      byAgent: [],
    });
    const packingRes = await invokeApp(app, {
      method: "GET",
      url: "/api/deliveries/packing-summary?date=2026-12-25&slot=morning",
      headers: authHeader,
    });
    expect(packingRes.status).toBe(200);
    expect(packingSpy).toHaveBeenCalledWith("2026-12-25", "morning");

    signInAs("admin");
    const assignSpy = vi.spyOn(deliveryService, "assignAgentBatch").mockResolvedValue({
      updatedIds: ["o1"],
      conflictIds: [],
      agentName: "Ravi",
    });
    const assignRes = await invokeApp(app, {
      method: "POST",
      url: "/api/deliveries/assign-agent",
      headers: authHeader,
      body: { orderIds: ["o1"], date: "2026-12-25", slot: "morning", agentId: "agent-1" },
    });
    expect(assignRes.status).toBe(200);
    expect(assignRes.body.data.updatedIds).toEqual(["o1"]);
    expect(assignSpy).toHaveBeenCalledTimes(1);
  });

  it("POST /api/products/image-upload requires admin and rejects invalid data URI", async () => {
    signInAs("user");
    expect(
      (
        await invokeApp(app, {
          method: "POST",
          url: "/api/products/image-upload",
          headers: authHeader,
          body: { imageDataUri: "data:image/png;base64,iVBORw0KGgo=" },
        })
      ).status,
    ).toBe(403);

    signInAs("admin");
    const invalid = await invokeApp(app, {
      method: "POST",
      url: "/api/products/image-upload",
      headers: authHeader,
      body: { imageDataUri: "https://not-a-data-uri.com/pic.png" },
    });
    expect(invalid.status).toBe(400);

    const uploadSpy = vi.spyOn(mediaService, "uploadProductImage").mockResolvedValue({
      key: "products/abc.png",
      url: "https://cdn.mahaas.in/products/abc.png",
      previewUrl: "https://cdn.mahaas.in/products/abc.png",
    });
    const valid = await invokeApp(app, {
      method: "POST",
      url: "/api/products/image-upload",
      headers: authHeader,
      body: { imageDataUri: "data:image/png;base64,iVBORw0KGgo=" },
    });
    expect(valid.status).toBe(201);
    expect(valid.body.data.key).toBe("products/abc.png");
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it("POST /api/payments/:id/mark-paid persists manual method, referenceNote, and actorUid", async () => {
    signInAs("admin");
    const spy = vi.spyOn(paymentService, "updatePaymentStatus").mockResolvedValue({
      order: { id: "o1" } as any,
      payment: {
        id: "pay-1",
        userId: "cust-1",
        method: "upi",
        amount: 600,
        paidAt: "2026-12-25T00:00:00.000Z",
        success: true,
        referenceNote: "GPay UTR 123456",
        markedPaidBy: "admin-1",
        markedPaidAt: "2026-12-25T00:00:00.000Z",
      },
      notificationSent: false,
    });

    const res = await invokeApp(app, {
      method: "POST",
      url: "/api/payments/pay-1/mark-paid",
      headers: authHeader,
      body: {
        orderId: "o1",
        userId: "cust-1",
        method: "upi",
        referenceNote: "GPay UTR 123456",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.payment.method).toBe("upi");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-1",
        method: "upi",
        referenceNote: "GPay UTR 123456",
        actorUid: "admin-1",
      }),
    );
  });
});

describe("updateApprovedAddressPricing date guard", () => {
  it("refuses effective dates in the past so delivered history is protected", async () => {
    vi.spyOn(userRepository, "getAddressById").mockResolvedValue({
      id: "addr-1",
      customName: "Home",
      contactName: "Test",
      phoneNumber: "9000000000",
      houseNumber: "1",
      locality: "Road",
      city: "Chennai",
      country: "India",
      state: "TN",
      postalCode: "600001",
      addressType: "Home",
      isApproved: "approved",
      latitude: "13.08",
      longitude: "80.27",
      deliveryPricing: {
        distanceKm: 2,
        center: { latitude: 13.08, longitude: 80.27 },
      },
    });
    vi.spyOn(productRepository, "listAll").mockResolvedValue([]);
    vi.spyOn(orderRepository, "listAllByUser").mockResolvedValue([]);
    vi.spyOn(paymentRepository, "listAll").mockResolvedValue([]);

    await expect(
      addressService.updateApprovedAddressPricing({
        userId: "cust-1",
        addressId: "addr-1",
        litrePrices: [{ productId: "p1", price: 62 }],
        effectiveDate: "2020-01-01",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EFFECTIVE_DATE" });
  });
});
