import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { env } from "../src/config/env";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import * as mongodb from "../src/config/mongodb";
import { auditLogRepository } from "../src/repositories/auditLogRepository";
import { orderRepository } from "../src/repositories/orderRepository";
import { phase3Repository } from "../src/repositories/phase3Repository";
import { routeRepository } from "../src/repositories/routeRepository";
import { userRepository } from "../src/repositories/userRepository";
import { forecastService } from "../src/services/forecastService";
import { phase3Service } from "../src/services/phase3Service";
import { routeService } from "../src/services/routeService";
import {
  getRoutingProviderStatuses,
  OsrmRoutingProvider,
  resolveRoutingProvider,
  VroomOptimizationProvider,
} from "../src/utils/routingProviders";
import { businessToday, istDayStartMs } from "../src/utils/schedule";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";

dayjs.extend(utc);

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
  vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({ uid, email: `${role}@mahaas.in` } as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
    id: uid, uid, name: `Test ${role}`, email: `${role}@mahaas.in`, notificationToken: "", role,
    phoneNumber: "+919000000000", phoneVerified: true, profileCompleted: true, hasPassword: true, photoURL: "", isBlocked: false,
  });
}

describe("Phase 3 optional self-hosted routing providers", () => {
  const origOsrm = env.OSRM_BASE_URL;
  const origVroom = env.VROOM_BASE_URL;
  const origAllow = env.ALLOW_PUBLIC_ROUTING_SERVERS;

  afterEach(() => {
    env.OSRM_BASE_URL = origOsrm;
    env.VROOM_BASE_URL = origVroom;
    env.ALLOW_PUBLIC_ROUTING_SERVERS = origAllow;
    vi.restoreAllMocks();
  });

  it("blocks public demo OSRM/VROOM hosts by default and falls back to free Haversine", () => {
    env.OSRM_BASE_URL = "https://router.project-osrm.org";
    env.VROOM_BASE_URL = "https://solver.vroom-project.org";
    env.ALLOW_PUBLIC_ROUTING_SERVERS = "false";

    const statuses = getRoutingProviderStatuses();
    expect(statuses.find((s) => s.id === "haversine-nn-2opt")?.configured).toBe(true);
    expect(statuses.find((s) => s.id === "osrm-self-hosted")?.configured).toBe(false);
    expect(statuses.find((s) => s.id === "vroom-self-hosted")?.configured).toBe(false);

    const resolved = resolveRoutingProvider("osrm-self-hosted");
    expect(resolved.provider.name).toBe("haversine-nn-2opt");
    expect(resolved.fallbackReason).toMatch(/Blocked public demo host/i);
  });

  it("parses self-hosted OSRM trip responses and enforces locked stops locally", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        code: "Ok",
        trips: [{ distance: 4200 }],
        waypoints: [{ waypoint_index: 0 }, { waypoint_index: 2 }, { waypoint_index: 1 }],
      }),
    } as any);

    const osrm = new OsrmRoutingProvider("http://localhost:5000");
    const out = await osrm.optimize({
      hub: { latitude: 13.08, longitude: 80.27 },
      stops: [
        { id: "a", lat: 13.09, lng: 80.28, memberKeys: ["u1:a"] },
        { id: "b", lat: 13.07, lng: 80.26, memberKeys: ["u2:b"] },
        { id: "c", lat: 13.05, lng: 80.24, memberKeys: ["u3:c"] },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(out.isRoadDistance).toBe(true);
    expect(out.optimizedDistanceKm).toBe(4.2);

    // Locked stop skips external HTTP call and runs local Haversine.
    fetchSpy.mockClear();
    const lockedOut = await osrm.optimize({
      hub: { latitude: 13.08, longitude: 80.27 },
      stops: [
        { id: "a", lat: 13.09, lng: 80.28, locked: true, memberKeys: ["u1:a"] },
        { id: "b", lat: 13.07, lng: 80.26, memberKeys: ["u2:b"] },
        { id: "c", lat: 13.05, lng: 80.24, memberKeys: ["u3:c"] },
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lockedOut.orderedStops[0].id).toBe("a");
  });

  it("parses self-hosted VROOM responses", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 0,
        summary: { distance: 3500 },
        routes: [{ steps: [{ type: "start" }, { type: "job", job: 2 }, { type: "job", job: 1 }, { type: "job", job: 3 }] }],
      }),
    } as any);

    const vroom = new VroomOptimizationProvider("http://localhost:3000");
    const out = await vroom.optimize({
      hub: { latitude: 13.08, longitude: 80.27 },
      stops: [
        { id: "s1", lat: 13.09, lng: 80.28, memberKeys: ["u1:s1"] },
        { id: "s2", lat: 13.07, lng: 80.26, memberKeys: ["u2:s2"] },
        { id: "s3", lat: 13.05, lng: 80.24, memberKeys: ["u3:s3"] },
      ],
    });
    expect(out.isRoadDistance).toBe(true);
    expect(out.optimizedDistanceKm).toBe(3.5);
    expect(out.orderedStops.map((s) => s.id)).toEqual(["s2", "s1", "s3"]);
  });
});

describe("Phase 3 demand forecasting (zero paid AI)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("keeps confirmed schedules, 14-day moving average estimates, buffer, and units separate", async () => {
    const today = businessToday();
    const tomorrow = dayjs.utc(today).add(1, "day").format("YYYY-MM-DD");
    const dayAfter = dayjs.utc(today).add(2, "day").format("YYYY-MM-DD");
    const weekOut = dayjs.utc(today).add(7, "day").format("YYYY-MM-DD");

    vi.spyOn(routeRepository, "listRoutes").mockResolvedValue([
      { id: "r1", code: "R-01", name: "Anna Nagar" } as any,
    ]);
    vi.spyOn(routeRepository, "listApprovedAddresses").mockResolvedValue([
      { id: "addr1", userId: "u1", routeId: "r1" } as any,
    ]);
    vi.spyOn(routeRepository, "listActiveAssignmentsForDate").mockResolvedValue([]);
    vi.spyOn(orderRepository, "listAll").mockResolvedValue([
      {
        id: "rec-cow",
        userId: "u1",
        isRecurring: true,
        status: "in-progress",
        routineType: "morning",
        recurrenceType: "custom",
        activationDate: istDayStartMs(today),
        schedule: { frequency: "daily", startDate: today, endDate: weekOut },
        address: { id: "addr1", isApproved: "approved", routeId: "r1" },
        orderItems: [{ productId: "cow", productName: "A2 Cow Milk", quantity: "1 litre", price: 60, totalPrice: 60 }],
        deliveryStatus: {
          [tomorrow]: { morning: { status: "skipped", deliveredBy: null, deliveredAt: null, note: null } },
          [dayAfter]: { morning: { status: "pending", quantity: 1500, deliveredBy: null, deliveredAt: null, note: null } },
        },
      } as any,
      {
        id: "hist-ghee",
        userId: "u1",
        isRecurring: false,
        status: "delivered",
        activationDate: istDayStartMs(today),
        address: { id: "addr1", isApproved: "approved", routeId: "r1" },
        orderItems: [{ productId: "ghee", productName: "Pure Ghee", quantity: "500 g", price: 380, totalPrice: 380 }],
      } as any,
      {
        id: "future-paneer",
        userId: "u1",
        isRecurring: false,
        status: "pending",
        activationDate: istDayStartMs(tomorrow),
        address: { id: "addr1", isApproved: "approved", routeId: "r1" },
        orderItems: [{ productId: "pnr", productName: "Fresh Paneer", quantity: "250 g", price: 110, totalPrice: 110 }],
      } as any,
      ...(["pending", "skipped"] as const).map((status) => ({
        id: `evening-curd-${status}`,
        userId: "u1",
        isRecurring: false,
        status: "in-progress",
        routineType: "evening",
        activationDate: istDayStartMs(tomorrow),
        address: { id: "addr1", isApproved: "approved", routeId: "r1" },
        orderItems: [{ productId: "curd", productName: "Curd", quantityKey: "1 kg", quantity: 3, price: 90, totalPrice: 270 }],
        deliveryStatus: { [tomorrow]: { evening: { status, quantity: 3, deliveredBy: null, deliveredAt: null, note: null } } },
      }) as any),
    ]);

    const fc = await forecastService.getDemandForecast({ days: 7, bufferPct: 10 });
    // A one-time order with a time of day counts there; a skipped one does not count.
    const curd = fc.products.find((p) => p.productId === "curd")!;
    expect(curd.confirmedTotalQty).toBe(3);
    expect(curd).toMatchObject({ confirmedEveningQty: 3, confirmedMorningQty: 0 });
    // Cow milk: 7 days minus 1 skipped (tomorrow) = 6 days; dayAfter overridden 1500ml => 5*1000 + 1500 = 6500ml
    const cow = fc.products.find((p) => p.productId === "cow")!;
    expect(cow.confirmedTotalQty).toBe(6500);
    expect(cow.bufferQty).toBe(Math.ceil(6500 * 0.1));
    // Historical ghee (500g in last 14d) produces separate statistical estimate for 7d: 500/14 * 7 = 250g
    const ghee = fc.products.find((p) => p.productId === "ghee")!;
    expect(ghee.confirmedTotalQty).toBe(0);
    expect(ghee.estimatedAdditionalQty).toBe(250);
    // Approved future one-time paneer appears in confirmed solids.
    const paneer = fc.products.find((p) => p.productId === "pnr")!;
    expect(paneer.confirmedTotalQty).toBe(250);
    expect(fc.totals.cowMilk.confirmedLitres).toBe(6.5);
  });
});

describe("Phase 3 vehicles, procurement & strict recorded-only financials", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("blocks duplicate vehicle labels and flags over-capacity utilization", async () => {
    vi.spyOn(phase3Repository, "getVehicleByLabel").mockResolvedValue({ id: "v0", label: "EV-01" } as any);
    await expect(
      phase3Service.createVehicle({
        label: "EV-01", type: "ev", maxMilkLitres: 50, maxWeightKg: 60, maxCrates: 4, maxStops: 40,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "DUPLICATE_VEHICLE" });

    vi.spyOn(phase3Repository, "listVehicles").mockResolvedValue([
      {
        id: "v1", label: "Bike-1", type: "bike", maxMilkLitres: 30, maxWeightKg: 40, maxCrates: 3, maxStops: 50,
        assignedRouteId: "r1", isActive: true, createdAt: "", updatedAt: "",
      },
    ]);
    vi.spyOn(routeService, "listRoutesSummary").mockResolvedValue({
      date: "2026-12-25",
      unassignedApprovedCount: 0,
      invalidCoordinatesCount: 0,
      workloadWeights: {} as any,
      routes: [
        {
          id: "r1", code: "R-01", name: "Anna Nagar", physicalStopCount: 62,
          scheduledToday: { milkLitresMorning: 42, milkLitresEvening: 10 },
        } as any,
      ],
    });

    const list = await phase3Service.listVehiclesWithUtilization();
    expect(list[0].utilization.overMilkCap).toBe(true);
    expect(list[0].utilization.overStopCap).toBe(true);
  });

  it("drafts tomorrow's procurement orders directly from forecast", async () => {
    vi.spyOn(phase3Repository, "getSupplierById").mockResolvedValue({
      id: "sup-1", name: "Kaveri Dairy", defaultDailyCommitmentLitres: 200, productTypes: ["Cow Milk"],
      isActive: true, createdAt: "", updatedAt: "",
    });
    vi.spyOn(forecastService, "getDemandForecast").mockResolvedValue({
      startDate: "2026-12-26",
      bufferPct: 5,
      products: [
        {
          productId: "cow", productName: "Cow Milk", unit: "ml", milkType: "cow",
          confirmedMorningQty: 50000, confirmedEveningQty: 0, confirmedTotalQty: 50000,
          estimatedAdditionalQty: 2000, bufferQty: 2600, recommendedOrderQty: 54600,
        },
      ],
    } as any);
    vi.spyOn(phase3Repository, "saveProcurementOrder").mockImplementation(async (po) => po);

    const out = await phase3Service.createDraftsFromForecast({
      supplierId: "sup-1", bufferPct: 5, actorUid: "adm-1",
    });
    expect(out.createdCount).toBe(1);
    expect(out.orders[0].orderedQty).toBe(54600);
    expect(out.orders[0].status).toBe("draft");
  });

  it("returns null financial metrics when cost data is missing and computes exact ratios when present", async () => {
    vi.spyOn(mongodb, "collection").mockImplementation(async (name: string) => {
      if (name === "dailyDispatches") {
        return {
          find: () => ({
            toArray: async () => [
              {
                date: "2026-12-25", slot: "morning", routeId: "r1", routeCode: "R-01", routeName: "Anna Nagar",
                scheduledCustomerCount: 20, orderIds: ["o1"], packingSummary: [{ unit: "ml", totalQuantity: 25000 }],
              },
            ],
          }),
        } as any;
      }
      return {
        find: () => ({
          project: () => ({
            toArray: async () => [
              {
                id: "o1", status: "delivered", deliveredPrice: 1500,
                deliveryStatus: { "2026-12-25": { morning: { status: "delivered", unitPrice: 1500 } } },
              },
            ],
          }),
        }),
      } as any;
    });

    // No expenses recorded yet => strictly null (never invent ₹0 cost or fake profit!)
    vi.spyOn(phase3Repository, "listExpenses").mockResolvedValue([]);
    const noCost = await phase3Service.getFinancialPerformance({ from: "2026-12-01", to: "2026-12-25" });
    expect(noCost.routes[0].revenueInr).toBe(1500);
    expect(noCost.routes[0].recordedExpensesInr).toBeNull();
    expect(noCost.routes[0].costPerDelivery).toBeNull();
    expect(noCost.routes[0].costPerLitre).toBeNull();
    expect(noCost.routes[0].netMarginInr).toBeNull();

    // With actual logged fuel expense => exact derived ratios
    vi.spyOn(phase3Repository, "listExpenses").mockResolvedValue([
      {
        id: "e1", routeId: "r1", routeCode: "R-01", date: "2026-12-25", category: "fuel",
        amountInr: 500, recordedBy: "adm-1", recordedByName: "Admin", createdAt: "",
      },
    ]);
    const withCost = await phase3Service.getFinancialPerformance({ from: "2026-12-01", to: "2026-12-25" });
    expect(withCost.routes[0].recordedExpensesInr).toBe(500);
    expect(withCost.routes[0].costPerDelivery).toBe(25);
    expect(withCost.routes[0].costPerLitre).toBe(20);
    expect(withCost.routes[0].netMarginInr).toBe(1000);
  });
});

describe("Phase 3 HTTP RBAC enforcement", () => {
  const app = createApp();
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async (uid) => uid);
    vi.spyOn(auditLogRepository, "insert").mockResolvedValue(undefined);
  });

  it("restricts forecast, procurement, and finance to admins; allows agents read-only vehicles", async () => {
    vi.spyOn(phase3Service, "listVehiclesWithUtilization").mockResolvedValue([]);
    vi.spyOn(forecastService, "getDemandForecast").mockResolvedValue({ horizonDays: 7, products: [] } as any);

    signInAs("user");
    expect((await invokeApp(app, { method: "GET", url: "/api/forecast/demand", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/vehicles", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/procurement/suppliers", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/analytics/financials", headers: authHeader })).status).toBe(403);

    signInAs("delivery-agent");
    expect((await invokeApp(app, { method: "GET", url: "/api/vehicles", headers: authHeader })).status).toBe(200);
    expect((await invokeApp(app, { method: "POST", url: "/api/vehicles", headers: authHeader, body: { label: "B1", type: "bike", maxMilkLitres: 20, maxWeightKg: 25, maxCrates: 2, maxStops: 30 } })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/forecast/demand", headers: authHeader })).status).toBe(403);
    expect((await invokeApp(app, { method: "GET", url: "/api/analytics/financials", headers: authHeader })).status).toBe(403);

    signInAs("admin");
    expect((await invokeApp(app, { method: "GET", url: "/api/forecast/demand?days=7", headers: authHeader })).status).toBe(200);
    expect((await invokeApp(app, { method: "GET", url: "/api/forecast/routing-providers", headers: authHeader })).status).toBe(200);
  });
});
