import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import * as mongodb from "../src/config/mongodb";
import { auditLogRepository } from "../src/repositories/auditLogRepository";
import { operationsRepository } from "../src/repositories/operationsRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { routeRepository } from "../src/repositories/routeRepository";
import { userRepository } from "../src/repositories/userRepository";
import { alertService } from "../src/services/alertService";
import { deliveryService } from "../src/services/deliveryService";
import { operationsService } from "../src/services/operationsService";
import { routeService } from "../src/services/routeService";

function invokeApp(
  app: ReturnType<typeof createApp>,
  options: { method: string; url: string; headers?: Record<string, string>; body?: unknown },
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
    res.removeHeader = (name: string) => delete resHeaders[name.toLowerCase()];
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
      resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
    };
    app(req, res, (err: any) => err && reject(err));
    process.nextTick(() => {
      if (options.body !== undefined) {
        req.emit("data", Buffer.from(JSON.stringify(options.body)));
      }
      req.emit("end");
    });
  });
}

const authHeader = { Authorization: "Bearer valid-token" };
function signInAs(role: "user" | "admin" | "delivery-agent", uid = "actor-1") {
  vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({
    uid,
    email: `${role}@mahaas.in`,
  } as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
    id: uid,
    uid,
    name: `Test ${role}`,
    email: `${role}@mahaas.in`,
    notificationToken: "",
    role,
    phoneNumber: "+919000000000",
    phoneVerified: true,
    profileCompleted: true,
    hasPassword: true,
    photoURL: "",
    isBlocked: false,
  });
}

describe("Phase 1 carry-over: stale cluster preview guard", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("rejects autoClusterCommit with 409 STALE_CLUSTER_PREVIEW when members shifted", async () => {
    vi.spyOn(routeRepository, "listApprovedAddresses").mockResolvedValue([
      {
        id: "a-live",
        userId: "u-live",
        customName: "Home",
        contactName: "Live",
        phoneNumber: "9000000001",
        houseNumber: "1",
        locality: "Anna Nagar",
        city: "Chennai",
        country: "India",
        state: "TN",
        postalCode: "600040",
        latitude: "13.085",
        longitude: "80.21",
        addressType: "Home",
        isApproved: "approved",
      },
    ] as any);
    vi.spyOn(routeRepository, "listActiveAssignmentsForDate").mockResolvedValue([]);
    vi.spyOn(orderRepository, "listAll").mockResolvedValue([]);

    await expect(
      routeService.autoClusterCommit({
        previewHash: "stale-hash-00000",
        requestId: "req-stale",
        clusters: [
          {
            code: "R-01",
            name: "Route 1",
            color: "#D97706",
            areaLabels: ["Anna Nagar"],
            targetCapacity: 100,
            members: [{ userId: "u-gone", addressId: "a-gone" }],
          },
        ],
        actorUid: "adm-1",
        actorName: "Admin",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "STALE_CLUSTER_PREVIEW" });
  });
});

describe("Phase 2 operationsService logic", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(alertService, "emit").mockResolvedValue(null as any);
  });

  it("separates cow milk, buffalo milk, other milk, weight, and units in control centre", async () => {
    vi.spyOn(routeService, "listRoutesSummary").mockResolvedValue({
      date: "2026-12-25",
      unassignedApprovedCount: 3,
      invalidCoordinatesCount: 1,
      workloadWeights: {} as any,
      routes: [
        {
          id: "r1",
          code: "R-01",
          name: "Anna Nagar",
          color: "#D97706",
          addressCount: 80,
          physicalStopCount: 65,
          targetCapacity: 100,
          assignedAgentId: "agent-1",
          assignedAgent: { uid: "agent-1", name: "Ravi" },
          workload: { loadStatus: "balanced", scorePct: 78 },
          scheduledToday: {
            morningCount: 60,
            eveningCount: 20,
            milkLitresMorning: 45,
            milkLitresEvening: 15,
            packingMorning: [
              { productId: "cow", productName: "A2 Cow Milk", unit: "ml", totalQuantity: 25000, packetCount: 25, bySize: [] },
              { productId: "buf", productName: "Fresh Buffalo Milk", unit: "ml", totalQuantity: 15000, packetCount: 15, bySize: [] },
              { productId: "bm", productName: "Spiced Buttermilk", unit: "ml", totalQuantity: 5000, packetCount: 20, bySize: [] },
              { productId: "pnr", productName: "Fresh Paneer", unit: "g", totalQuantity: 2500, packetCount: 10, bySize: [] },
              { productId: "pk", productName: "Butter Pack", unit: "unit", totalQuantity: 6, packetCount: 6, bySize: [] },
            ],
            packingEvening: [],
          },
        } as any,
      ],
    });
    vi.spyOn(routeRepository, "listDispatches").mockResolvedValue([
      { routeId: "r1", id: "d1", status: "ready", assignedAgentId: "agent-1", assignedAgentName: "Ravi" } as any,
    ]);
    vi.spyOn(deliveryService, "getDeliveryStats").mockResolvedValue({
      total: 60, delivered: 20, skipped: 5, pending: 35,
    });
    vi.spyOn(operationsRepository, "listAvailability").mockResolvedValue([]);
    vi.spyOn(userRepository, "listDeliveryAgents").mockResolvedValue([{ uid: "agent-1", name: "Ravi" } as any]);
    vi.spyOn(alertService, "countOpen").mockResolvedValue({ total: 2, critical: 1 });
    vi.spyOn(operationsRepository, "listReconciliations").mockResolvedValue([]);

    const cc = await operationsService.getControlCentre({ date: "2026-12-25", slot: "morning" });
    expect(cc.totals.cowMilkLitres).toBe(25);
    expect(cc.totals.buffaloMilkLitres).toBe(15);
    expect(cc.totals.otherMilkLitres).toBe(5);
    expect(cc.totals.otherWeightKg).toBe(2.5);
    expect(cc.totals.otherUnits).toBe(6);
    expect(cc.totals.readyRoutes).toBe(1);
    expect(cc.totals.unassignedAddresses).toBe(3);
  });

  it("emits critical alert when an agent is marked absent and rejects non-agents", async () => {
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ uid: "cust-1", role: "user" } as any);
    await expect(
      operationsService.setAttendance({
        agentId: "cust-1",
        date: "2026-12-25",
        slot: "morning",
        status: "absent",
        actorUid: "adm-1",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_DELIVERY_AGENT" });

    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      uid: "agent-1",
      name: "Ravi",
      fullName: "Ravi Kumar",
      role: "delivery-agent",
    } as any);
    vi.spyOn(operationsRepository, "upsertAvailability").mockImplementation(async (r) => r);
    const rec = await operationsService.setAttendance({
      agentId: "agent-1",
      date: "2026-12-25",
      slot: "morning",
      status: "absent",
      note: "Fever",
      actorUid: "adm-1",
    });
    expect(rec.id).toBe("agent-1:2026-12-25:morning");
    expect(alertService.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.absent", severity: "critical" }),
    );
  });

  it("emergencyReassign swaps dispatch temporarily without modifying permanent route owner", async () => {
    vi.spyOn(routeRepository, "getRouteById").mockResolvedValue({
      id: "r1", code: "R-01", name: "Route 1", assignedAgentId: "agent-1",
    } as any);
    const updateRouteSpy = vi.spyOn(routeRepository, "updateRoute");
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
      uid: "agent-2", name: "Backup", fullName: "Backup Agent", email: "b@mahaas.in", role: "delivery-agent",
    } as any);
    vi.spyOn(routeService, "generateDispatch").mockResolvedValue({
      id: "d1", date: "2026-12-25", slot: "morning", routeId: "r1", routeCode: "R-01", routeName: "Route 1",
      assignedAgentId: "agent-1", assignedAgentName: "Ravi", backupAgentId: "agent-2",
      scheduledStops: 1, scheduledCustomerCount: 1, orderIds: ["ord-1"], packingSummary: [],
      status: "ready", version: 1, createdAt: "2026-12-25", updatedAt: "2026-12-25",
    });
    vi.spyOn(routeRepository, "saveDispatch").mockImplementation(async (d) => d);
    vi.spyOn(deliveryService, "assignAgentBatch").mockResolvedValue({
      updatedIds: ["ord-1"], conflictIds: [], agentName: "Backup Agent",
    });

    const out = await operationsService.emergencyReassign({
      date: "2026-12-25",
      slot: "morning",
      routeId: "r1",
      replacementAgentId: "agent-2",
      actorUid: "adm-1",
      actorName: "Admin",
    });
    expect(out.mode).toBe("whole_route");
    expect(out.assignedCount).toBe(1);
    expect(out.dispatch?.assignedAgentId).toBe("agent-2");
    expect(updateRouteSpy).not.toHaveBeenCalled(); // permanent assignment untouched!
  });

  it("computes inventory reconciliation variance, warns on mismatch, and locks approved records", async () => {
    vi.spyOn(routeRepository, "getRouteById").mockResolvedValue({
      id: "r1", code: "R-01", name: "Route 1", assignedAgentId: "agent-1",
    } as any);
    vi.spyOn(operationsRepository, "getReconciliationByKey").mockResolvedValue(null);
    vi.spyOn(operationsRepository, "saveReconciliation").mockImplementation(async (d) => d);

    const saved = await operationsService.saveReconciliation({
      date: "2026-12-25",
      slot: "morning",
      routeId: "r1",
      actorUid: "agent-1",
      items: [
        {
          productId: "cow",
          productName: "Cow Milk",
          unit: "ml",
          scheduledQty: 10000,
          loadedQty: 10000,
          bufferQty: 1000,
          deliveredQty: 9500,
          returnedQty: 500,
          damagedQty: 500,
          spillageQty: 0,
          adjustmentQty: 0,
        },
      ],
    });
    expect(saved.items[0].variance).toBe(500);
    expect(alertService.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "inventory.variance", severity: "warning" }),
    );

    vi.spyOn(operationsRepository, "getReconciliationByKey").mockResolvedValue({
      ...saved, status: "approved",
    });
    await expect(
      operationsService.saveReconciliation({
        date: "2026-12-25",
        slot: "morning",
        routeId: "r1",
        actorUid: "agent-1",
        items: saved.items,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "RECONCILIATION_LOCKED" });
  });

  it("requires reason for damaged/lost/adjustment packaging entries and calculates balances", async () => {
    await expect(
      operationsService.recordPackagingTx({
        itemType: "glass_bottle",
        direction: "damaged",
        quantity: 2,
        actorUid: "adm-1",
        actorName: "Admin",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "REASON_REQUIRED" });

    vi.spyOn(operationsRepository, "listPackagingTx").mockResolvedValue([
      { id: "1", date: "2026-12-25", itemType: "glass_bottle", direction: "issued", quantity: 20, actorUid: "a", actorName: "A", createdAt: "" },
      { id: "2", date: "2026-12-25", itemType: "glass_bottle", direction: "collected", quantity: 14, actorUid: "a", actorName: "A", createdAt: "" },
      { id: "3", date: "2026-12-25", itemType: "glass_bottle", direction: "damaged", quantity: 1, reason: "Cracked", actorUid: "a", actorName: "A", createdAt: "" },
      { id: "4", date: "2026-12-25", itemType: "crate", direction: "issued", quantity: 5, actorUid: "a", actorName: "A", createdAt: "" },
      { id: "5", date: "2026-12-25", itemType: "crate", direction: "collected", quantity: 4, actorUid: "a", actorName: "A", createdAt: "" },
    ]);
    const summary = await operationsService.getPackagingSummary({});
    expect(summary.summary.glass_bottle.pendingBalance).toBe(5);
    expect(summary.summary.crate.pendingBalance).toBe(1);
  });

  it("aggregates historical route analytics strictly from frozen dispatch snapshots", async () => {
    vi.spyOn(mongodb, "collection").mockResolvedValue({
      find: () => ({
        sort: () => ({
          toArray: async () => [
            {
              routeId: "r1",
              routeCode: "R-01",
              routeName: "Anna Nagar",
              assignedAgentId: "agent-1",
              scheduledStops: 50,
              scheduledCustomerCount: 60,
              status: "completed",
              packingSummary: [{ unit: "ml", totalQuantity: 40000 }],
            },
            {
              routeId: "r1",
              routeCode: "R-01",
              routeName: "Anna Nagar",
              assignedAgentId: "agent-1",
              scheduledStops: 50,
              scheduledCustomerCount: 60,
              status: "dispatched",
              packingSummary: [{ unit: "ml", totalQuantity: 30000 }],
            },
          ],
        }),
      }),
    } as any);
    vi.spyOn(operationsRepository, "listReconciliationsRange").mockResolvedValue([
      {
        routeId: "r1",
        items: [{ unit: "ml", damagedQty: 1000, spillageQty: 500, variance: 500 }],
      } as any,
    ]);
    vi.spyOn(operationsRepository, "listAvailabilityRange").mockResolvedValue([
      { agentId: "agent-1", status: "absent" } as any,
    ]);
    vi.spyOn(operationsRepository, "listPackagingTxRange").mockResolvedValue([
      { itemType: "glass_bottle", direction: "issued", quantity: 100 } as any,
      { itemType: "glass_bottle", direction: "collected", quantity: 82 } as any,
    ]);

    const res = await operationsService.getRouteAnalytics({ from: "2026-12-01", to: "2026-12-25" });
    expect(res.routes[0].completionPct).toBe(50);
    expect(res.routes[0].scheduledMilkLitres).toBe(70);
    expect(res.routes[0].wastageLitres).toBe(1.5);
    expect(res.agents[0].absentDays).toBe(1);
    expect(res.packaging.bottleReturnPct).toBe(82);
  });
});

describe("Phase 2 HTTP RBAC enforcement", () => {
  const app = createApp();
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async (uid) => uid);
    vi.spyOn(auditLogRepository, "insert").mockResolvedValue(undefined);
  });

  it("blocks customers from all Phase 2 routes and limits delivery-agents appropriately", async () => {
    vi.spyOn(operationsService, "getControlCentre").mockResolvedValue({ date: "2026-12-25", slot: "morning", totals: {}, deliveries: {}, routes: [] } as any);
    vi.spyOn(operationsService, "listReconciliations").mockResolvedValue([]);
    vi.spyOn(operationsService, "getPackagingSummary").mockResolvedValue({ summary: {}, recentTransactions: [] } as any);

    signInAs("user");
    expect((await invokeApp(app, { method: "GET", url: "/api/operations/control-centre", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/inventory/reconciliations", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/packaging/summary", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/analytics/operations", headers: authHeader })).status).toBe(403);

    signInAs("delivery-agent");
    expect((await invokeApp(app, { method: "GET", url: "/api/operations/control-centre", headers: authHeader })).status).toBe(200);
    expect((await invokeApp(app, { method: "GET", url: "/api/inventory/reconciliations", headers: authHeader })).status).toBe(200);
    expect((await invokeApp(app, { method: "GET", url: "/api/packaging/summary", headers: authHeader })).status).toBe(200);
    // Admin-only mutations & analytics remain forbidden for agents.
    expect((await invokeApp(app, { method: "GET", url: "/api/operations/attendance", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "POST", url: "/api/operations/emergency-reassign", headers: authHeader, body: { date: "2026-12-25", slot: "morning", routeId: "r1", replacementAgentId: "a2" } })).status).toBe(403);
    expect((await invokeApp(app, { method: "PATCH", url: "/api/inventory/reconciliations/rec-1/approve", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/analytics/operations", headers: authHeader })).status).toBe(403);
  });
});
