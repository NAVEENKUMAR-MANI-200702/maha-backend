import { createHash } from "node:crypto";
import {
  DEFAULT_WORKLOAD_WEIGHTS,
  DispatchPackingItem,
  GeoPoint,
  HubLocation,
  Route,
  RouteBoundary,
  RouteLoadStatus,
  RouteWorkloadWeights,
} from "../models/domain";

const INDIA_LAT_MIN = 6;
const INDIA_LAT_MAX = 38;
const INDIA_LNG_MIN = 68;
const INDIA_LNG_MAX = 98;

export const ROUTE_PALETTE = [
  "#D97706", // amber
  "#059669", // emerald
  "#0284C7", // sky
  "#7C3AED", // violet
  "#E11D48", // rose
  "#0D9488", // teal
  "#EA580C", // orange
  "#4F46E5", // indigo
  "#65A30D", // lime
  "#DB2777", // pink
  "#0891B2", // cyan
  "#CA8A04", // yellow-dark
];

export function parseValidLatLng(
  latitude?: string | number | null,
  longitude?: string | number | null,
): { lat: number; lng: number } | null {
  if (latitude === undefined || latitude === null || longitude === undefined || longitude === null) {
    return null;
  }
  const latStr = String(latitude).trim();
  const lngStr = String(longitude).trim();
  if (!latStr || !lngStr) return null;
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < INDIA_LAT_MIN || lat > INDIA_LAT_MAX || lng < INDIA_LNG_MIN || lng > INDIA_LNG_MAX) {
    return null;
  }
  return { lat, lng };
}

export function toValidGeoPoint(
  latitude?: string | number | null,
  longitude?: string | number | null,
): GeoPoint | null {
  const coords = parseValidLatLng(latitude, longitude);
  if (!coords) return null;
  return { type: "Point", coordinates: [coords.lng, coords.lat] };
}

/** Straight-line Haversine distance in km (not actual road distance). */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function pointInRouteBoundary(
  boundary: RouteBoundary | null | undefined,
  lat: number,
  lng: number,
): boolean {
  if (!boundary?.coordinates?.length) return false;
  const inRing = (ring: [number, number][]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const intersect = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };
  if (!inRing(boundary.coordinates[0])) return false;
  for (let h = 1; h < boundary.coordinates.length; h++) {
    if (inRing(boundary.coordinates[h])) return false;
  }
  return true;
}

export interface RouteWorkloadInput {
  route: Pick<
    Route,
    | "targetCapacity"
    | "maxPhysicalStops"
    | "maxMilkLitres"
    | "maxWeightKg"
    | "maxDurationMin"
    | "maxDistanceKm"
  >;
  customerCount: number;
  addressCount: number;
  physicalStopCount: number;
  milkLitres: number;
  weightKg: number;
  estimatedDistanceKm: number | null;
  estimatedDurationMin: number | null;
}

export interface HardCapacityViolation {
  metric: "customers" | "stops" | "milkLitres" | "weightKg" | "durationMin" | "distanceKm";
  actual: number;
  limit: number;
  message: string;
}

export interface RouteWorkloadResult {
  scorePct: number;
  loadStatus: RouteLoadStatus;
  hardViolations: HardCapacityViolation[];
  metrics: {
    customers: { actual: number; limit: number; pct: number };
    stops: { actual: number; limit: number; pct: number };
    milkLitres: { actual: number; limit: number | null; pct: number | null };
    weightKg: { actual: number; limit: number | null; pct: number | null };
    distanceKm: { actual: number | null; limit: number | null; pct: number | null; isEstimate: true };
    durationMin: { actual: number | null; limit: number | null; pct: number | null; isEstimate: true };
  };
}

const pct = (actual: number, limit: number) =>
  limit > 0 ? Math.round((actual / limit) * 1000) / 10 : 0;

/**
 * Multi-metric normalized workload scorer.
 * A weighted score NEVER masks an individual hard capacity violation.
 */
export function computeRouteWorkload(
  input: RouteWorkloadInput,
  weights: RouteWorkloadWeights = DEFAULT_WORKLOAD_WEIGHTS,
): RouteWorkloadResult {
  const custLimit = Math.max(1, input.route.targetCapacity || 100);
  const stopLimit = Math.max(1, input.route.maxPhysicalStops || custLimit);
  const milkLimit = input.route.maxMilkLitres && input.route.maxMilkLitres > 0 ? input.route.maxMilkLitres : null;
  const weightLimit = input.route.maxWeightKg && input.route.maxWeightKg > 0 ? input.route.maxWeightKg : null;
  const distLimit = input.route.maxDistanceKm && input.route.maxDistanceKm > 0 ? input.route.maxDistanceKm : null;
  const durLimit = input.route.maxDurationMin && input.route.maxDurationMin > 0 ? input.route.maxDurationMin : null;

  const custPct = pct(input.addressCount, custLimit);
  const stopPct = pct(input.physicalStopCount, stopLimit);
  const milkPct = milkLimit ? pct(input.milkLitres, milkLimit) : null;
  const weightPct = weightLimit ? pct(input.weightKg, weightLimit) : null;
  const distPct = distLimit && input.estimatedDistanceKm !== null ? pct(input.estimatedDistanceKm, distLimit) : null;
  const durPct = durLimit && input.estimatedDurationMin !== null ? pct(input.estimatedDurationMin, durLimit) : null;

  const hardViolations: HardCapacityViolation[] = [];
  if (input.addressCount > custLimit) {
    hardViolations.push({
      metric: "customers",
      actual: input.addressCount,
      limit: custLimit,
      message: `${input.addressCount} homes exceed max ${custLimit}`,
    });
  }
  if (input.route.maxPhysicalStops && input.physicalStopCount > stopLimit) {
    hardViolations.push({
      metric: "stops",
      actual: input.physicalStopCount,
      limit: stopLimit,
      message: `${input.physicalStopCount} physical stops exceed max ${stopLimit}`,
    });
  }
  if (milkLimit && input.milkLitres > milkLimit) {
    hardViolations.push({
      metric: "milkLitres",
      actual: Math.round(input.milkLitres * 100) / 100,
      limit: milkLimit,
      message: `${input.milkLitres.toFixed(1)} L milk exceeds max ${milkLimit} L`,
    });
  }
  if (weightLimit && input.weightKg > weightLimit) {
    hardViolations.push({
      metric: "weightKg",
      actual: Math.round(input.weightKg * 100) / 100,
      limit: weightLimit,
      message: `${input.weightKg.toFixed(1)} kg exceeds max ${weightLimit} kg`,
    });
  }
  if (distLimit && input.estimatedDistanceKm !== null && input.estimatedDistanceKm > distLimit) {
    hardViolations.push({
      metric: "distanceKm",
      actual: Math.round(input.estimatedDistanceKm * 100) / 100,
      limit: distLimit,
      message: `Est. ${input.estimatedDistanceKm.toFixed(1)} km exceeds max ${distLimit} km`,
    });
  }
  if (durLimit && input.estimatedDurationMin !== null && input.estimatedDurationMin > durLimit) {
    hardViolations.push({
      metric: "durationMin",
      actual: Math.round(input.estimatedDurationMin),
      limit: durLimit,
      message: `Est. ${Math.round(input.estimatedDurationMin)} min exceeds max ${durLimit} min`,
    });
  }

  // Only aggregate metrics that are actually available / configured.
  let weightedSum = 0;
  let totalWeight = 0;
  const addMetric = (valPct: number | null, weight: number) => {
    if (valPct === null || weight <= 0) return;
    weightedSum += valPct * weight;
    totalWeight += weight;
  };
  addMetric(stopPct, weights.stops);
  addMetric(custPct, weights.customers);
  addMetric(durPct, weights.duration);
  addMetric(distPct, weights.distance);
  const volWeightPct =
    milkPct !== null && weightPct !== null
      ? Math.max(milkPct, weightPct)
      : (milkPct ?? weightPct);
  addMetric(volWeightPct, weights.volumeWeight);

  const scorePct = totalWeight > 0 ? Math.round((weightedSum / totalWeight) * 10) / 10 : custPct;

  let loadStatus: RouteLoadStatus;
  if (hardViolations.length > 0 || scorePct > 100) {
    loadStatus = "over_capacity";
  } else if (scorePct >= 95 || custPct >= 95) {
    loadStatus = "near_full";
  } else if (scorePct >= 70 || custPct >= 70) {
    loadStatus = "balanced";
  } else {
    loadStatus = "underload";
  }

  return {
    scorePct,
    loadStatus,
    hardViolations,
    metrics: {
      customers: { actual: input.addressCount, limit: custLimit, pct: custPct },
      stops: { actual: input.physicalStopCount, limit: stopLimit, pct: stopPct },
      milkLitres: { actual: Math.round(input.milkLitres * 100) / 100, limit: milkLimit, pct: milkPct },
      weightKg: { actual: Math.round(input.weightKg * 100) / 100, limit: weightLimit, pct: weightPct },
      distanceKm: {
        actual: input.estimatedDistanceKm !== null ? Math.round(input.estimatedDistanceKm * 100) / 100 : null,
        limit: distLimit,
        pct: distPct,
        isEstimate: true,
      },
      durationMin: {
        actual: input.estimatedDurationMin !== null ? Math.round(input.estimatedDurationMin) : null,
        limit: durLimit,
        pct: durPct,
        isEstimate: true,
      },
    },
  };
}

export interface ClusterAddressPoint {
  userId: string;
  addressId: string;
  locality: string;
  postalCode: string;
  lat: number | null;
  lng: number | null;
  deliveryGroupId?: string | null;
  estimatedMilkLitres?: number;
}

export interface ProposedCluster {
  clusterIndex: number;
  code: string;
  name: string;
  color: string;
  dominantLocality: string;
  dominantPostalCode: string;
  areaLabels: string[];
  centroid: { lat: number; lng: number };
  targetCapacity: number;
  addressCount: number;
  physicalStopCount: number;
  estimatedMilkLitres: number;
  members: { userId: string; addressId: string; deliveryGroupId?: string | null }[];
}

export interface ClusterPreviewResult {
  recommendedMinRoutes: number;
  previewHash: string;
  clusters: ProposedCluster[];
  manualReview: {
    userId: string;
    addressId: string;
    locality: string;
    postalCode: string;
    reason: string;
  }[];
}

interface SuperPoint {
  key: string;
  lat: number;
  lng: number;
  weight: number; // address count (group kept indivisible!)
  milkLitres: number;
  members: ClusterAddressPoint[];
}

function topLabel(values: string[]): string {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const clean = raw.trim();
    if (!clean) continue;
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  let best = "";
  let bestCount = -1;
  for (const [label, count] of counts) {
    if (count > bestCount || (count === bestCount && label < best)) {
      best = label;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Deterministic workload-aware balanced geographic clustering.
 * - Keeps deliveryGroupId members strictly together.
 * - Never assigns missing/invalid coordinate addresses silently (returns manualReview[]).
 * - Produces SHA-256 previewHash for stale-preview detection on commit.
 */
export function clusterAddressesBalanced(params: {
  addresses: ClusterAddressPoint[];
  routeCount: number;
  targetCapacity: number;
  maxMilkLitres?: number | null;
}): ClusterPreviewResult {
  const targetCapacity = Math.max(1, Math.floor(params.targetCapacity || 100));
  const valid: ClusterAddressPoint[] = [];
  const manualReview: ClusterPreviewResult["manualReview"] = [];

  for (const addr of params.addresses) {
    const coords = parseValidLatLng(addr.lat, addr.lng);
    if (!coords) {
      manualReview.push({
        userId: addr.userId,
        addressId: addr.addressId,
        locality: addr.locality,
        postalCode: addr.postalCode,
        reason: "Missing or invalid India coordinates",
      });
      continue;
    }
    valid.push({ ...addr, lat: coords.lat, lng: coords.lng });
  }

  const recommendedMinRoutes = Math.max(1, Math.ceil(valid.length / targetCapacity));
  const k = Math.max(1, Math.min(25, Math.floor(params.routeCount || recommendedMinRoutes), Math.max(1, valid.length)));

  // Build indivisible super-points for delivery groups.
  const groupMap = new Map<string, ClusterAddressPoint[]>();
  const singles: ClusterAddressPoint[] = [];
  for (const addr of valid) {
    if (addr.deliveryGroupId) {
      const list = groupMap.get(addr.deliveryGroupId) ?? [];
      list.push(addr);
      groupMap.set(addr.deliveryGroupId, list);
    } else {
      singles.push(addr);
    }
  }

  const superPoints: SuperPoint[] = [];
  for (const [groupId, members] of groupMap) {
    const lat = members.reduce((s, m) => s + m.lat!, 0) / members.length;
    const lng = members.reduce((s, m) => s + m.lng!, 0) / members.length;
    superPoints.push({
      key: `grp:${groupId}`,
      lat,
      lng,
      weight: members.length,
      milkLitres: members.reduce((s, m) => s + (m.estimatedMilkLitres ?? 0), 0),
      members,
    });
  }
  for (const addr of singles) {
    superPoints.push({
      key: `addr:${addr.userId}:${addr.addressId}`,
      lat: addr.lat!,
      lng: addr.lng!,
      weight: 1,
      milkLitres: addr.estimatedMilkLitres ?? 0,
      members: [addr],
    });
  }

  // Deterministic sort for reproducible clustering & k-means++ style spread init.
  superPoints.sort((a, b) => a.lat - b.lat || a.lng - b.lng || a.key.localeCompare(b.key));

  const hashPayload = {
    routeCount: k,
    targetCapacity,
    keys: valid.map((a) => `${a.userId}:${a.addressId}`).sort(),
  };
  const previewHash = createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex").slice(0, 16);

  if (superPoints.length === 0) {
    return { recommendedMinRoutes: 1, previewHash, clusters: [], manualReview };
  }

  // Deterministic farthest-first seed selection (no Math.random!).
  const centroids: { lat: number; lng: number }[] = [
    { lat: superPoints[0].lat, lng: superPoints[0].lng },
  ];
  while (centroids.length < k && centroids.length < superPoints.length) {
    let bestIdx = 0;
    let bestMinDist = -1;
    for (let i = 0; i < superPoints.length; i++) {
      const sp = superPoints[i];
      let minDist = Infinity;
      for (const c of centroids) {
        const d = haversineKm(sp.lat, sp.lng, c.lat, c.lng);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        bestIdx = i;
      }
    }
    centroids.push({ lat: superPoints[bestIdx].lat, lng: superPoints[bestIdx].lng });
  }

  const assignment = new Int32Array(superPoints.length);
  const maxIter = 12;

  for (let iter = 0; iter < maxIter; iter++) {
    const loads = new Float64Array(centroids.length);
    const milkLoads = new Float64Array(centroids.length);
    let changed = false;

    // Assign largest groups first so apartments never break capacity unnecessarily.
    const order = superPoints
      .map((_, i) => i)
      .sort((a, b) => superPoints[b].weight - superPoints[a].weight || a - b);

    for (const idx of order) {
      const sp = superPoints[idx];
      let bestCluster = 0;
      let bestScore = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const dist = haversineKm(sp.lat, sp.lng, centroids[c].lat, centroids[c].lng);
        const capPenalty =
          loads[c] + sp.weight > targetCapacity
            ? 2.5 + (loads[c] + sp.weight - targetCapacity) * 0.25
            : (loads[c] / targetCapacity) * 0.6;
        const milkPenalty =
          params.maxMilkLitres && milkLoads[c] + sp.milkLitres > params.maxMilkLitres
            ? 3.0
            : 0;
        const score = dist + capPenalty + milkPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestCluster = c;
        }
      }
      if (assignment[idx] !== bestCluster) {
        assignment[idx] = bestCluster;
        changed = true;
      }
      loads[bestCluster] += sp.weight;
      milkLoads[bestCluster] += sp.milkLitres;
    }

    // Recompute weighted centroids.
    const sumLat = new Float64Array(centroids.length);
    const sumLng = new Float64Array(centroids.length);
    const sumW = new Float64Array(centroids.length);
    for (let i = 0; i < superPoints.length; i++) {
      const c = assignment[i];
      const sp = superPoints[i];
      sumLat[c] += sp.lat * sp.weight;
      sumLng[c] += sp.lng * sp.weight;
      sumW[c] += sp.weight;
    }
    for (let c = 0; c < centroids.length; c++) {
      if (sumW[c] > 0) {
        centroids[c] = { lat: sumLat[c] / sumW[c], lng: sumLng[c] / sumW[c] };
      }
    }
    if (!changed && iter > 1) break;
  }

  const buckets: SuperPoint[][] = Array.from({ length: centroids.length }, () => []);
  for (let i = 0; i < superPoints.length; i++) {
    buckets[assignment[i]].push(superPoints[i]);
  }

  const clusters: ProposedCluster[] = buckets
    .filter((b) => b.length > 0)
    .map((bucket, idx) => {
      const members = bucket.flatMap((sp) => sp.members);
      const dominantLocality = topLabel(members.map((m) => m.locality));
      const dominantPostalCode = topLabel(members.map((m) => m.postalCode));
      const areaLabels = [...new Set(members.flatMap((m) => [m.locality.trim(), m.postalCode.trim()]).filter(Boolean))].slice(0, 8);
      const lat = members.reduce((s, m) => s + m.lat!, 0) / members.length;
      const lng = members.reduce((s, m) => s + m.lng!, 0) / members.length;
      const suffix = dominantLocality || dominantPostalCode || `Zone ${idx + 1}`;
      return {
        clusterIndex: idx + 1,
        code: `R-${String(idx + 1).padStart(2, "0")}`,
        name: `Route ${idx + 1} — ${suffix}`,
        color: ROUTE_PALETTE[idx % ROUTE_PALETTE.length],
        dominantLocality,
        dominantPostalCode,
        areaLabels,
        centroid: { lat: Math.round(lat * 1_000_000) / 1_000_000, lng: Math.round(lng * 1_000_000) / 1_000_000 },
        targetCapacity,
        addressCount: members.length,
        physicalStopCount: bucket.length,
        estimatedMilkLitres: Math.round(bucket.reduce((s, sp) => s + sp.milkLitres, 0) * 100) / 100,
        members: members.map((m) => ({
          userId: m.userId,
          addressId: m.addressId,
          ...(m.deliveryGroupId ? { deliveryGroupId: m.deliveryGroupId } : {}),
        })),
      };
    });

  return { recommendedMinRoutes, previewHash, clusters, manualReview };
}

/* ---------- Routing Provider Interface + Free Haversine NN + 2-opt ---------- */

export interface OptimizableStop {
  id: string; // stop key (group id or userId:addressId)
  lat: number;
  lng: number;
  locked?: boolean;
  memberKeys: string[]; // "userId:addressId" entries kept together
}

export interface OptimizedRouteOutput {
  provider: "haversine-nn-2opt" | "osrm-self-hosted" | "vroom-self-hosted";
  isRoadDistance: boolean;
  distanceLabel: string;
  orderedStops: OptimizableStop[];
  previousDistanceKm: number;
  optimizedDistanceKm: number;
  savedKm: number;
}

export interface RoutingProvider {
  readonly name: OptimizedRouteOutput["provider"];
  optimize(params: {
    hub: HubLocation;
    stops: OptimizableStop[];
    returnToHub?: boolean;
  }): Promise<OptimizedRouteOutput>;
}

export function computePathDistanceKm(
  hub: { latitude: number; longitude: number },
  stops: { lat: number; lng: number }[],
  returnToHub = false,
): number {
  if (stops.length === 0) return 0;
  let total = haversineKm(hub.latitude, hub.longitude, stops[0].lat, stops[0].lng);
  for (let i = 0; i < stops.length - 1; i++) {
    total += haversineKm(stops[i].lat, stops[i].lng, stops[i + 1].lat, stops[i + 1].lng);
  }
  if (returnToHub) {
    const last = stops[stops.length - 1];
    total += haversineKm(last.lat, last.lng, hub.latitude, hub.longitude);
  }
  return Math.round(total * 100) / 100;
}

/**
 * Pure TypeScript zero-cost optimizer: Greedy Nearest-Neighbor + 2-opt refinement.
 * Respects locked stop indices and keeps apartment delivery groups indivisible.
 */
export class HaversineRoutingProvider implements RoutingProvider {
  readonly name = "haversine-nn-2opt" as const;

  async optimize(params: {
    hub: HubLocation;
    stops: OptimizableStop[];
    returnToHub?: boolean;
  }): Promise<OptimizedRouteOutput> {
    const { hub, stops, returnToHub = false } = params;
    const previousDistanceKm = computePathDistanceKm(hub, stops, returnToHub);
    if (stops.length <= 2) {
      return {
        provider: this.name,
        isRoadDistance: false,
        distanceLabel: "Estimated straight-line distance (not road distance)",
        orderedStops: [...stops],
        previousDistanceKm,
        optimizedDistanceKm: previousDistanceKm,
        savedKm: 0,
      };
    }

    const lockedSlots = new Map<number, OptimizableStop>();
    const unlocked: OptimizableStop[] = [];
    stops.forEach((s, idx) => {
      if (s.locked) lockedSlots.set(idx, s);
      else unlocked.push(s);
    });

    // Nearest-neighbor ordering for unlocked stops.
    const remaining = [...unlocked];
    const nn: OptimizableStop[] = [];
    let curLat = hub.latitude;
    let curLng = hub.longitude;
    while (remaining.length > 0) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const d = haversineKm(curLat, curLng, remaining[i].lat, remaining[i].lng);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const next = remaining.splice(bestIdx, 1)[0];
      nn.push(next);
      curLat = next.lat;
      curLng = next.lng;
    }

    // Reconstruct full sequence respecting locked slots.
    const rebuild = (seq: OptimizableStop[]) => {
      const out: OptimizableStop[] = [];
      let u = 0;
      for (let i = 0; i < stops.length; i++) {
        out.push(lockedSlots.has(i) ? lockedSlots.get(i)! : seq[u++]);
      }
      return out;
    };

    // 2-opt refinement on unlocked stops (bounded iterations for Lambda safety).
    let bestSeq = nn;
    let bestDist = computePathDistanceKm(hub, rebuild(bestSeq), returnToHub);
    const maxPasses = Math.min(200, Math.max(10, Math.ceil(600 / Math.max(1, bestSeq.length))));

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      for (let i = 0; i < bestSeq.length - 1; i++) {
        for (let j = i + 1; j < bestSeq.length; j++) {
          const candidate = [
            ...bestSeq.slice(0, i),
            ...bestSeq.slice(i, j + 1).reverse(),
            ...bestSeq.slice(j + 1),
          ];
          const d = computePathDistanceKm(hub, rebuild(candidate), returnToHub);
          if (d + 1e-4 < bestDist) {
            bestSeq = candidate;
            bestDist = d;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }

    const orderedStops = rebuild(bestSeq);
    const optimizedDistanceKm = Math.round(bestDist * 100) / 100;
    const savedKm = Math.max(0, Math.round((previousDistanceKm - optimizedDistanceKm) * 100) / 100);

    return {
      provider: this.name,
      isRoadDistance: false,
      distanceLabel: "Estimated straight-line distance (not road distance)",
      orderedStops,
      previousDistanceKm,
      optimizedDistanceKm,
      savedKm,
    };
  }
}

export const defaultRoutingProvider: RoutingProvider = new HaversineRoutingProvider();

/* ---------- Border-stop rebalance suggestion ---------- */

export function suggestBorderStops(params: {
  sourceAddresses: ClusterAddressPoint[];
  targetCentroid: { lat: number; lng: number } | null;
  sourceCentroid: { lat: number; lng: number } | null;
  count: number;
}): ClusterAddressPoint[] {
  const wanted = Math.max(1, Math.min(params.count, params.sourceAddresses.length));
  const withCoords = params.sourceAddresses
    .map((addr) => ({ addr, coords: parseValidLatLng(addr.lat, addr.lng) }))
    .filter((x): x is { addr: ClusterAddressPoint; coords: { lat: number; lng: number } } => Boolean(x.coords));

  // Keep delivery groups together when scoring distance.
  const scored = withCoords.map(({ addr, coords }) => {
    const score = params.targetCentroid
      ? haversineKm(coords.lat, coords.lng, params.targetCentroid.lat, params.targetCentroid.lng)
      : params.sourceCentroid
        ? -haversineKm(coords.lat, coords.lng, params.sourceCentroid.lat, params.sourceCentroid.lng)
        : 0;
    return { addr, score };
  });

  // Sort by closeness to target (or farthest from source centroid when target is empty).
  scored.sort((a, b) => a.score - b.score || a.addr.locality.localeCompare(b.addr.locality));

  const picked: ClusterAddressPoint[] = [];
  const seen = new Set<string>();
  const groupMembers = new Map<string, ClusterAddressPoint[]>();
  for (const a of params.sourceAddresses) {
    if (!a.deliveryGroupId) continue;
    const list = groupMembers.get(a.deliveryGroupId) ?? [];
    list.push(a);
    groupMembers.set(a.deliveryGroupId, list);
  }

  for (const { addr } of scored) {
    if (picked.length >= wanted) break;
    const key = `${addr.userId}:${addr.addressId}`;
    if (seen.has(key)) continue;
    if (addr.deliveryGroupId && groupMembers.has(addr.deliveryGroupId)) {
      const grp = groupMembers.get(addr.deliveryGroupId)!;
      if (picked.length > 0 && picked.length + grp.length > wanted + 2) continue;
      for (const m of grp) {
        const mk = `${m.userId}:${m.addressId}`;
        if (!seen.has(mk)) {
          seen.add(mk);
          picked.push(m);
        }
      }
    } else {
      seen.add(key);
      picked.push(addr);
    }
  }

  return picked;
}

/* ---------- Unit-Safe Packing Aggregator (never mixes ml/g/unit) ---------- */

export function detectProductUnit(rawQty: string | number): "ml" | "g" | "unit" {
  const unit = String(rawQty).toLowerCase();
  if (/kg|kilogram/.test(unit)) return "g";
  if (/(^|[^a-z])g(ram)?s?\b|gm\b/.test(unit)) return "g";
  if (/l|litre|liter|ml|millilitre|milliliter/.test(unit)) return "ml";
  return "unit";
}

export function aggregatePackingItems(
  entries: {
    productId: string;
    productName: string;
    unit: "ml" | "g" | "unit";
    quantity: number;
    quantityKey: string;
    packetCount?: number;
  }[],
): DispatchPackingItem[] {
  const byKey = new Map<
    string,
    {
      productId: string;
      productName: string;
      unit: "ml" | "g" | "unit";
      totalQuantity: number;
      packetCount: number;
      sizes: Map<string, number>;
    }
  >();

  for (const e of entries) {
    // Key by productId + unit so incompatible units are never summed.
    const k = `${e.productId}|${e.unit}`;
    const existing = byKey.get(k) ?? {
      productId: e.productId,
      productName: e.productName,
      unit: e.unit,
      totalQuantity: 0,
      packetCount: 0,
      sizes: new Map<string, number>(),
    };
    const packets = e.packetCount ?? 1;
    existing.totalQuantity += e.quantity;
    existing.packetCount += packets;
    existing.sizes.set(e.quantityKey, (existing.sizes.get(e.quantityKey) ?? 0) + packets);
    byKey.set(k, existing);
  }

  return [...byKey.values()]
    .map(({ sizes, ...rest }) => ({
      ...rest,
      bySize: [...sizes.entries()].map(([quantityKey, count]) => ({ quantityKey, count })),
    }))
    .sort((a, b) => a.productName.localeCompare(b.productName));
}
