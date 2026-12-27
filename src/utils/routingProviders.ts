import { env } from "../config/env";
import { HubLocation } from "../models/domain";
import {
  computePathDistanceKm,
  HaversineRoutingProvider,
  OptimizableStop,
  OptimizedRouteOutput,
  RoutingProvider,
} from "./routeLogistics";

const PUBLIC_ROUTING_HOSTS = new Set([
  "router.project-osrm.org",
  "solver.vroom-project.org",
  "routing.openstreetmap.de",
]);

function validateSelfHostedUrl(raw: string | undefined, label: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: false, reason: `${label} not configured` };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `${label} is not a valid URL` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `${label} must use http or https` };
  }
  if (
    PUBLIC_ROUTING_HOSTS.has(parsed.hostname.toLowerCase()) &&
    env.ALLOW_PUBLIC_ROUTING_SERVERS !== "true"
  ) {
    return {
      ok: false,
      reason: `Blocked public demo host (${parsed.hostname}). Set ALLOW_PUBLIC_ROUTING_SERVERS=true only for testing.`,
    };
  }
  return { ok: true, url: trimmed };
}

/**
 * Optional self-hosted OSRM adapter (`/trip/v1/driving/...`).
 * Zero external requests occur unless `OSRM_BASE_URL` is explicitly configured.
 * If stops contain locked positions or OSRM fails/times out, callers fall back cleanly to Haversine NN + 2-opt.
 */
export class OsrmRoutingProvider implements RoutingProvider {
  readonly name = "osrm-self-hosted" as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 4500) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  async optimize(params: {
    hub: HubLocation;
    stops: OptimizableStop[];
    returnToHub?: boolean;
  }): Promise<OptimizedRouteOutput> {
    const { hub, stops, returnToHub = false } = params;
    const previousDistanceKm = computePathDistanceKm(hub, stops, returnToHub);
    if (stops.length <= 2 || stops.some((s) => s.locked)) {
      // Respect locked stops locally using Haversine when locks are present.
      const fallback = await new HaversineRoutingProvider().optimize(params);
      return {
        ...fallback,
        distanceLabel: stops.some((s) => s.locked)
          ? "Estimated straight-line distance (locked stops enforced locally)"
          : fallback.distanceLabel,
      };
    }

    const coords = [
      `${hub.longitude},${hub.latitude}`,
      ...stops.map((s) => `${s.lng},${s.lat}`),
    ].join(";");
    const roundtrip = returnToHub ? "true" : "false";
    const destination = returnToHub ? "" : "&destination=any";
    const url = `${this.baseUrl}/trip/v1/driving/${coords}?source=first${destination}&roundtrip=${roundtrip}&overview=false`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
      const json = (await res.json()) as {
        code?: string;
        trips?: { distance?: number }[];
        waypoints?: { waypoint_index: number }[];
      };
      if (json.code !== "Ok" || !json.trips?.[0] || !Array.isArray(json.waypoints)) {
        throw new Error("OSRM returned invalid trip payload");
      }

      const orderedStops: OptimizableStop[] = [];
      const orderPairs = json.waypoints
        .map((wp, inputIdx) => ({ inputIdx, visitPos: wp.waypoint_index }))
        .filter((p) => p.inputIdx > 0) // index 0 is the hub
        .sort((a, b) => a.visitPos - b.visitPos);
      for (const pair of orderPairs) {
        const stop = stops[pair.inputIdx - 1];
        if (stop) orderedStops.push(stop);
      }

      const optimizedDistanceKm = Math.round(((json.trips[0].distance ?? 0) / 1000) * 100) / 100;
      return {
        provider: this.name,
        isRoadDistance: true,
        distanceLabel: "Road distance via self-hosted OSRM",
        orderedStops: orderedStops.length === stops.length ? orderedStops : [...stops],
        previousDistanceKm,
        optimizedDistanceKm,
        savedKm: Math.max(0, Math.round((previousDistanceKm - optimizedDistanceKm) * 100) / 100),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Optional self-hosted VROOM VRP optimization adapter (`POST /`).
 * Zero external requests occur unless `VROOM_BASE_URL` is explicitly configured.
 */
export class VroomOptimizationProvider implements RoutingProvider {
  readonly name = "vroom-self-hosted" as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 6000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  async optimize(params: {
    hub: HubLocation;
    stops: OptimizableStop[];
    returnToHub?: boolean;
  }): Promise<OptimizedRouteOutput> {
    const { hub, stops, returnToHub = false } = params;
    const previousDistanceKm = computePathDistanceKm(hub, stops, returnToHub);
    if (stops.length <= 2 || stops.some((s) => s.locked)) {
      return new HaversineRoutingProvider().optimize(params);
    }

    const body = {
      vehicles: [
        {
          id: 1,
          start: [hub.longitude, hub.latitude],
          ...(returnToHub ? { end: [hub.longitude, hub.latitude] } : {}),
        },
      ],
      jobs: stops.map((s, idx) => ({
        id: idx + 1,
        location: [s.lng, s.lat],
      })),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`VROOM HTTP ${res.status}`);
      const json = (await res.json()) as {
        code?: number;
        summary?: { distance?: number };
        routes?: { steps?: { type: string; job?: number }[] }[];
      };
      const steps = json.routes?.[0]?.steps ?? [];
      const orderedStops = steps
        .filter((st) => st.type === "job" && typeof st.job === "number")
        .map((st) => stops[st.job! - 1])
        .filter((s): s is OptimizableStop => Boolean(s));

      const rawMeters = json.summary?.distance;
      const optimizedDistanceKm =
        typeof rawMeters === "number" && rawMeters > 0
          ? Math.round((rawMeters / 1000) * 100) / 100
          : computePathDistanceKm(hub, orderedStops, returnToHub);

      return {
        provider: this.name,
        isRoadDistance: typeof rawMeters === "number" && rawMeters > 0,
        distanceLabel:
          typeof rawMeters === "number" && rawMeters > 0
            ? "Road optimization via self-hosted VROOM"
            : "Estimated distance via self-hosted VROOM",
        orderedStops: orderedStops.length === stops.length ? orderedStops : [...stops],
        previousDistanceKm,
        optimizedDistanceKm,
        savedKm: Math.max(0, Math.round((previousDistanceKm - optimizedDistanceKm) * 100) / 100),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface RoutingProviderStatus {
  id: OptimizedRouteOutput["provider"];
  label: string;
  cost: string;
  configured: boolean;
  isRoadDistance: boolean;
  statusNote: string;
}

export function getRoutingProviderStatuses(): RoutingProviderStatus[] {
  const osrmCheck = validateSelfHostedUrl(env.OSRM_BASE_URL, "OSRM_BASE_URL");
  const vroomCheck = validateSelfHostedUrl(env.VROOM_BASE_URL, "VROOM_BASE_URL");
  return [
    {
      id: "haversine-nn-2opt",
      label: "Local Haversine (NN + 2-opt)",
      cost: "₹0 / Free (Built-in)",
      configured: true,
      isRoadDistance: false,
      statusNote: "Active default. Uses straight-line distances with locked-stop & group preservation.",
    },
    {
      id: "osrm-self-hosted",
      label: "Self-Hosted OSRM",
      cost: "Optional Self-Host",
      configured: osrmCheck.ok,
      isRoadDistance: true,
      statusNote: osrmCheck.ok
        ? "Configured via OSRM_BASE_URL (optional road-distance trip solver)."
        : osrmCheck.reason,
    },
    {
      id: "vroom-self-hosted",
      label: "Self-Hosted VROOM",
      cost: "Optional Self-Host",
      configured: vroomCheck.ok,
      isRoadDistance: true,
      statusNote: vroomCheck.ok
        ? "Configured via VROOM_BASE_URL (optional vehicle-routing optimizer)."
        : vroomCheck.reason,
    },
  ];
}

export function resolveRoutingProvider(
  preferred?: OptimizedRouteOutput["provider"],
): { provider: RoutingProvider; fallbackReason: string | null } {
  if (preferred === "osrm-self-hosted") {
    const check = validateSelfHostedUrl(env.OSRM_BASE_URL, "OSRM_BASE_URL");
    if (check.ok) return { provider: new OsrmRoutingProvider(check.url), fallbackReason: null };
    return { provider: new HaversineRoutingProvider(), fallbackReason: check.reason };
  }
  if (preferred === "vroom-self-hosted") {
    const check = validateSelfHostedUrl(env.VROOM_BASE_URL, "VROOM_BASE_URL");
    if (check.ok) return { provider: new VroomOptimizationProvider(check.url), fallbackReason: null };
    return { provider: new HaversineRoutingProvider(), fallbackReason: check.reason };
  }
  return { provider: new HaversineRoutingProvider(), fallbackReason: null };
}
