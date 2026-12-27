/**
 * Non-destructive synthetic scale benchmark for clustering, 2-opt optimization,
 * and workload calculation at 1,000 / 5,000 / 10,000 households.
 * Usage: npx tsx scripts/routes/benchmark.ts
 */
import { performance } from "node:perf_hooks";
import {
  ClusterAddressPoint,
  clusterAddressesBalanced,
  computeRouteWorkload,
  HaversineRoutingProvider,
} from "../../src/utils/routeLogistics";

// Deterministic PRNG (mulberry32) so results are reproducible.
function makeRng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generate(n: number): ClusterAddressPoint[] {
  const rng = makeRng(42);
  const localities = ["Anna Nagar", "Velachery", "Adyar", "T Nagar", "Tambaram", "Porur", "Ambattur", "OMR"];
  const points: ClusterAddressPoint[] = [];
  for (let i = 0; i < n; i++) {
    const grpIdx = i < n * 0.2 ? `grp-${Math.floor(i / 5)}` : null;
    points.push({
      userId: `u-${i}`,
      addressId: `a-${i}`,
      locality: localities[i % localities.length],
      postalCode: String(600001 + (i % 25)),
      lat: 12.92 + rng() * 0.22,
      lng: 80.14 + rng() * 0.16,
      deliveryGroupId: grpIdx,
      estimatedMilkLitres: 0.5 + Math.floor(rng() * 3) * 0.5,
    });
  }
  return points;
}

async function runSize(n: number) {
  const pts = generate(n);
  const k = Math.min(25, Math.ceil(n / 100));
  const memBefore = process.memoryUsage().heapUsed;

  const t0 = performance.now();
  const preview = clusterAddressesBalanced({
    addresses: pts,
    routeCount: k,
    targetCapacity: 100,
  });
  const clusterMs = performance.now() - t0;

  const provider = new HaversineRoutingProvider();
  const firstCluster = preview.clusters[0];
  const sampleStops = firstCluster.members.slice(0, 100).map((m, idx) => {
    const p = pts.find((x) => x.addressId === m.addressId)!;
    return { id: m.addressId, lat: p.lat!, lng: p.lng!, memberKeys: [`${m.userId}:${m.addressId}`], locked: idx === 0 };
  });

  const t1 = performance.now();
  const opt = await provider.optimize({
    hub: { latitude: 13.0827, longitude: 80.2707 },
    stops: sampleStops,
  });
  const optMs = performance.now() - t1;

  const t2 = performance.now();
  for (const c of preview.clusters) {
    computeRouteWorkload({
      route: { targetCapacity: c.targetCapacity, maxMilkLitres: 150, maxDurationMin: 240, maxDistanceKm: 40 },
      customerCount: c.addressCount,
      addressCount: c.addressCount,
      physicalStopCount: c.physicalStopCount,
      milkLitres: c.estimatedMilkLitres,
      weightKg: 0,
      estimatedDistanceKm: opt.optimizedDistanceKm,
      estimatedDurationMin: 140,
    });
  }
  const workloadMs = performance.now() - t2;
  const heapDeltaMb = Math.round(((process.memoryUsage().heapUsed - memBefore) / (1024 * 1024)) * 100) / 100;

  return {
    homes: n,
    routes: preview.clusters.length,
    clusterMs: Math.round(clusterMs * 10) / 10,
    twoOpt100StopsMs: Math.round(optMs * 10) / 10,
    twoOptSavedKm: opt.savedKm,
    workloadMs: Math.round(workloadMs * 10) / 10,
    heapDeltaMb,
  };
}

async function main() {
  const results = [];
  for (const n of [1000, 5000, 10000]) {
    results.push(await runSize(n));
  }
  console.table(results);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
