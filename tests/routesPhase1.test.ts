import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import { stripInternalAddressFields } from "../src/models/domain";
import { notificationRepository } from "../src/repositories/notificationRepository";
import { resolveAssignmentFromList, routeRepository } from "../src/repositories/routeRepository";
import { userRepository } from "../src/repositories/userRepository";
import { routeService } from "../src/services/routeService";
import {
  aggregatePackingItems,
  clusterAddressesBalanced,
  computeRouteWorkload,
  HaversineRoutingProvider,
  suggestBorderStops,
  toValidGeoPoint,
} from "../src/utils/routeLogistics";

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
    process.nextTick(() => req.emit("end"));
  });
}

const authHeader = { Authorization: "Bearer valid-token" };
function signInAs(role: "user" | "admin" | "delivery-agent") {
  vi.spyOn(firebaseAdmin, "verifyFirebaseIdToken").mockResolvedValue({ uid: "u-1", email: "u@mahaas.in" } as never);
  vi.spyOn(userRepository, "getProfileById").mockResolvedValue({
    id: "u-1",
    uid: "u-1",
    name: "User",
    email: "u@mahaas.in",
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

describe("Route Logistics Algorithms", () => {
  it("validates India GeoPoints and rejects missing or swapped coordinates", () => {
    expect(toValidGeoPoint("13.0827", "80.2707")).toEqual({
      type: "Point",
      coordinates: [80.2707, 13.0827],
    });
    expect(toValidGeoPoint("", "")).toBeNull();
    expect(toValidGeoPoint("80.2707", "13.0827")).toBeNull(); // swapped lat/lng
  });

  it("never lets weighted score hide an individual hard capacity violation", () => {
    const res = computeRouteWorkload({
      route: { targetCapacity: 100, maxMilkLitres: 50, maxPhysicalStops: 100 },
      customerCount: 40,
      addressCount: 40,
      physicalStopCount: 30,
      milkLitres: 65, // HARD violation!
      weightKg: 0,
      estimatedDistanceKm: 10,
      estimatedDurationMin: 40,
    });
    expect(res.loadStatus).toBe("over_capacity");
    expect(res.hardViolations.some((v) => v.metric === "milkLitres")).toBe(true);
  });

  it("keeps delivery groups indivisible & flags invalid coords during clustering", () => {
    const preview = clusterAddressesBalanced({
      routeCount: 2,
      targetCapacity: 4,
      addresses: [
        { userId: "u1", addressId: "a1", locality: "Anna Nagar", postalCode: "600040", lat: 13.085, lng: 80.21, deliveryGroupId: "grp-1" },
        { userId: "u2", addressId: "a2", locality: "Anna Nagar", postalCode: "600040", lat: 13.0851, lng: 80.2101, deliveryGroupId: "grp-1" },
        { userId: "u3", addressId: "a3", locality: "Velachery", postalCode: "600042", lat: 12.979, lng: 80.221 },
        { userId: "u4", addressId: "a4", locality: "Velachery", postalCode: "600042", lat: 12.98, lng: 80.222 },
        { userId: "bad", addressId: "abad", locality: "Unknown", postalCode: "600001", lat: null, lng: null },
      ],
    });
    expect(preview.manualReview).toHaveLength(1);
    expect(preview.manualReview[0].addressId).toBe("abad");
    const grpCluster = preview.clusters.filter((c) => c.members.some((m) => m.deliveryGroupId === "grp-1"));
    expect(grpCluster).toHaveLength(1);
    expect(grpCluster[0].members.filter((m) => m.deliveryGroupId === "grp-1")).toHaveLength(2);
    expect(preview.previewHash).toHaveLength(16);
  });

  it("Haversine NN + 2-opt respects locked stops and never worsens distance", async () => {
    const provider = new HaversineRoutingProvider();
    const out = await provider.optimize({
      hub: { latitude: 13.0827, longitude: 80.2707 },
      stops: [
        { id: "s0", lat: 13.09, lng: 80.27, locked: true, memberKeys: ["u0:a0"] },
        { id: "s1", lat: 12.95, lng: 80.15, memberKeys: ["u1:a1"] },
        { id: "s2", lat: 13.08, lng: 80.26, memberKeys: ["u2:a2"] },
        { id: "s3", lat: 13.01, lng: 80.22, memberKeys: ["u3:a3"] },
      ],
    });
    expect(out.isRoadDistance).toBe(false);
    expect(out.orderedStops[0].id).toBe("s0"); // locked!
    expect(out.optimizedDistanceKm).toBeLessThanOrEqual(out.previousDistanceKm);
  });

  it("suggestBorderStops selects nearest stops to target centroid", () => {
    const picked = suggestBorderStops({
      sourceCentroid: { lat: 13.0, lng: 80.2 },
      targetCentroid: { lat: 13.1, lng: 80.3 },
      count: 2,
      sourceAddresses: [
        { userId: "u1", addressId: "far", locality: "South", postalCode: "600001", lat: 12.9, lng: 80.1 },
        { userId: "u2", addressId: "near1", locality: "Border", postalCode: "600002", lat: 13.09, lng: 80.29 },
        { userId: "u3", addressId: "near2", locality: "Border", postalCode: "600002", lat: 13.085, lng: 80.28 },
      ],
    });
    expect(picked.map((p) => p.addressId)).toEqual(["near1", "near2"]);
  });

  it("never mixes incompatible units (ml vs g vs unit) in packing summary", () => {
    const summary = aggregatePackingItems([
      { productId: "cow", productName: "Cow Milk", unit: "ml", quantity: 1000, quantityKey: "1 litre" },
      { productId: "cow", productName: "Cow Milk", unit: "ml", quantity: 500, quantityKey: "500 ml" },
      { productId: "paneer", productName: "Paneer", unit: "g", quantity: 200, quantityKey: "200 g" },
      { productId: "pack", productName: "Butter", unit: "unit", quantity: 1, quantityKey: "1 pack" },
    ]);
    expect(summary).toHaveLength(3);
    expect(summary.find((s) => s.productId === "cow")?.totalQuantity).toBe(1500);
    expect(summary.find((s) => s.productId === "paneer")?.totalQuantity).toBe(200);
    expect(summary.find((s) => s.productId === "pack")?.totalQuantity).toBe(1);
  });

  it("resolves effective-dated & independent morning/evening route assignments", () => {
    const list = [
      {
        id: "a1", userId: "u1", addressId: "addr1", routeId: "r-old", slotScope: "both" as const,
        effectiveFrom: "2026-12-01", effectiveTo: "2026-12-25", status: "ended" as const,
        assignedBy: "adm", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z",
      },
      {
        id: "a2", userId: "u1", addressId: "addr1", routeId: "r-new", slotScope: "both" as const,
        effectiveFrom: "2026-12-26", effectiveTo: null, status: "scheduled" as const,
        assignedBy: "adm", createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z",
      },
      {
        id: "a3", userId: "u1", addressId: "addr1", routeId: "r-pm", slotScope: "evening" as const,
        effectiveFrom: "2026-12-01", effectiveTo: null, status: "active" as const,
        assignedBy: "adm", createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
      },
    ];
    expect(resolveAssignmentFromList(list, "2026-12-25", "morning")?.routeId).toBe("r-old");
    expect(resolveAssignmentFromList(list, "2026-12-26", "morning")?.routeId).toBe("r-new");
    expect(resolveAssignmentFromList(list, "2026-12-26", "evening")?.routeId).toBe("r-pm");
  });

  it("strips internal logistics fields for customer role='user'", () => {
    const cleaned = stripInternalAddressFields({
      id: "addr-1",
      customName: "Home",
      routeId: "r-1",
      eveningRouteId: "r-2",
      deliveryGroupId: "grp-1",
      stopOrder: 7,
      defaultDeliveryAgentId: "agent-1",
      geoPoint: { type: "Point", coordinates: [80.2, 13.0] },
      approvalHistory: [{ status: "approved", at: "2026-12-01", by: "adm", routeId: "r-1", routeCode: "R-01" }],
    });
    expect(cleaned).not.toHaveProperty("routeId");
    expect(cleaned).not.toHaveProperty("eveningRouteId");
    expect(cleaned).not.toHaveProperty("deliveryGroupId");
    expect(cleaned).not.toHaveProperty("stopOrder");
    expect(cleaned).not.toHaveProperty("defaultDeliveryAgentId");
    expect(cleaned).not.toHaveProperty("geoPoint");
    expect(cleaned.approvalHistory?.[0]).not.toHaveProperty("routeId");
  });
});

describe("Routes API RBAC & Phase 1 endpoints", () => {
  const app = createApp();
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userRepository, "resolveAccountUid").mockImplementation(async (uid) => uid);
  });

  it("allows delivery-agents to view ALL routes, blocks customers & blocks agent mutations", async () => {
    vi.spyOn(routeService, "listRoutesSummary").mockResolvedValue({
      date: "2026-12-25",
      routes: [],
      unassignedApprovedCount: 0,
      invalidCoordinatesCount: 0,
      workloadWeights: {} as any,
    });

    signInAs("user");
    expect((await invokeApp(app, { method: "GET", url: "/api/routes", headers: authHeader })).status).toBe(403);

    signInAs("delivery-agent");
    expect((await invokeApp(app, { method: "GET", url: "/api/routes", headers: authHeader })).status).toBe(200);
    expect(
      (await invokeApp(app, {
        method: "POST",
        url: "/api/routes",
        headers: authHeader,
        body: { code: "R-01", name: "Route 1" },
      })).status,
    ).toBe(403);
  });

  it("rejects archiving a non-empty route with 409 ROUTE_NOT_EMPTY", async () => {
    signInAs("admin");
    vi.spyOn(routeRepository, "getRouteById").mockResolvedValue({
      id: "r1", code: "R-01", name: "Route 1", color: "#D97706", slotScope: "both",
      targetCapacity: 100, assignedAgentId: null, areaLabels: [], sortOrder: 1, isActive: true,
      createdAt: "2026-12-01", updatedAt: "2026-12-01",
    });
    vi.spyOn(routeRepository, "countApprovedByRoute").mockResolvedValue(12);
    const res = await invokeApp(app, { method: "POST", url: "/api/routes/r1/archive", headers: authHeader });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ROUTE_NOT_EMPTY");
  });

  it("PATCH /api/notifications/:id/read fixes the pre-existing missing route", async () => {
    signInAs("admin");
    const spy = vi.spyOn(notificationRepository, "markRead").mockResolvedValue({ matchedCount: 1 } as any);
    const res = await invokeApp(app, {
      method: "PATCH",
      url: "/api/notifications/notif-1/read",
      headers: authHeader,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(true);
    expect(spy).toHaveBeenCalledWith("u-1", "notif-1");
  });

  it("refuses past effectiveDate on route transfer", async () => {
    await expect(
      routeService.transferAddresses({
        toRouteId: "r-2",
        addressTargets: [{ userId: "u1", addressId: "a1" }],
        effectiveDate: "2020-01-01",
        requestId: "req-past-date",
        actorUid: "adm",
        actorName: "Admin",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EFFECTIVE_DATE" });
  });
});
