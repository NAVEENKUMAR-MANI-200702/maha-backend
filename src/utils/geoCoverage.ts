// Keep this file byte-identical in both repos:
//   Mahaa/src/util/geoCoverage.ts  <->  maha-backend/src/utils/geoCoverage.ts
// Pure functions, no dependencies. GeoJSON order is [longitude, latitude].

export type LngLat = [number, number];

export interface CoverageArea {
  id: string;
  name: string;
  city: string;
  state: string;
  country: string;
  // polygons[p][r][v]: polygon p, ring r (0 = outer, rest = holes), vertex v
  polygons: LngLat[][][];
}

export interface CoverageBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface Coverage {
  areas: CoverageArea[];
  bounds: CoverageBounds;
}

export type ParseCoverageResult =
  | { ok: true; coverage: Coverage }
  | { ok: false; error: string };

const MAX_VERTICES = 5000;
const LAT_RANGE: [number, number] = [6, 38];
const LNG_RANGE: [number, number] = [68, 98];
const EPSILON = 1e-12;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function parseRing(ring: unknown, where: string): LngLat[] | string {
  if (!Array.isArray(ring) || ring.length < 4) {
    return `${where}: a ring needs at least 4 positions`;
  }
  const points: LngLat[] = [];
  for (const position of ring) {
    if (
      !Array.isArray(position) ||
      position.length < 2 ||
      typeof position[0] !== "number" ||
      typeof position[1] !== "number" ||
      !Number.isFinite(position[0]) ||
      !Number.isFinite(position[1])
    ) {
      return `${where}: every position must be [longitude, latitude] numbers`;
    }
    const [lng, lat] = position as number[];
    if (
      lat < LAT_RANGE[0] ||
      lat > LAT_RANGE[1] ||
      lng < LNG_RANGE[0] ||
      lng > LNG_RANGE[1]
    ) {
      return `${where}: position [${lng}, ${lat}] is outside India (is it [latitude, longitude] by mistake?)`;
    }
    points.push([lng, lat]);
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    return `${where}: ring is not closed`;
  }
  return points;
}

function parsePolygon(coordinates: unknown, where: string): LngLat[][] | string {
  if (!Array.isArray(coordinates) || coordinates.length === 0) {
    return `${where}: polygon has no rings`;
  }
  const rings: LngLat[][] = [];
  for (let r = 0; r < coordinates.length; r += 1) {
    const ring = parseRing(coordinates[r], `${where} ring ${r}`);
    if (typeof ring === "string") return ring;
    rings.push(ring);
  }
  return rings;
}

export function parseCoverage(input: unknown): ParseCoverageResult {
  if (!isRecord(input) || input.type !== "FeatureCollection") {
    return { ok: false, error: "Coverage must be a GeoJSON FeatureCollection" };
  }
  if (!Array.isArray(input.features) || input.features.length === 0) {
    return { ok: false, error: "Coverage needs at least one feature" };
  }

  const areas: CoverageArea[] = [];
  let vertexCount = 0;
  const bounds: CoverageBounds = {
    minLat: Infinity,
    maxLat: -Infinity,
    minLng: Infinity,
    maxLng: -Infinity,
  };

  for (let f = 0; f < input.features.length; f += 1) {
    const where = `feature ${f}`;
    const feature = input.features[f];
    if (!isRecord(feature) || feature.type !== "Feature") {
      return { ok: false, error: `${where}: not a Feature` };
    }
    const props = feature.properties;
    if (
      !isRecord(props) ||
      !isText(props.id) ||
      !isText(props.name) ||
      !isText(props.city) ||
      !isText(props.state) ||
      !isText(props.country)
    ) {
      return {
        ok: false,
        error: `${where}: properties id, name, city, state and country are required`,
      };
    }
    const geometry = feature.geometry;
    if (!isRecord(geometry)) {
      return { ok: false, error: `${where}: geometry is missing` };
    }

    let rawPolygons: unknown[];
    if (geometry.type === "Polygon") {
      rawPolygons = [geometry.coordinates];
    } else if (geometry.type === "MultiPolygon" && Array.isArray(geometry.coordinates)) {
      rawPolygons = geometry.coordinates;
    } else {
      return { ok: false, error: `${where}: only Polygon and MultiPolygon are allowed` };
    }
    if (rawPolygons.length === 0) {
      return { ok: false, error: `${where}: geometry has no polygons` };
    }

    const polygons: LngLat[][][] = [];
    for (let p = 0; p < rawPolygons.length; p += 1) {
      const polygon = parsePolygon(rawPolygons[p], `${where} polygon ${p}`);
      if (typeof polygon === "string") return { ok: false, error: polygon };
      for (const ring of polygon) {
        vertexCount += ring.length;
        for (const [lng, lat] of ring) {
          bounds.minLat = Math.min(bounds.minLat, lat);
          bounds.maxLat = Math.max(bounds.maxLat, lat);
          bounds.minLng = Math.min(bounds.minLng, lng);
          bounds.maxLng = Math.max(bounds.maxLng, lng);
        }
      }
      polygons.push(polygon);
    }
    if (vertexCount > MAX_VERTICES) {
      return { ok: false, error: `Coverage has more than ${MAX_VERTICES} vertices` };
    }

    areas.push({
      id: props.id.trim(),
      name: props.name.trim(),
      city: props.city.trim(),
      state: props.state.trim(),
      country: props.country.trim(),
      polygons,
    });
  }

  return { ok: true, coverage: { areas, bounds } };
}

function onSegment(
  lng: number,
  lat: number,
  [x1, y1]: LngLat,
  [x2, y2]: LngLat,
): boolean {
  const cross = (lng - x1) * (y2 - y1) - (lat - y1) * (x2 - x1);
  if (Math.abs(cross) > EPSILON) return false;
  return (
    lng >= Math.min(x1, x2) - EPSILON &&
    lng <= Math.max(x1, x2) + EPSILON &&
    lat >= Math.min(y1, y2) - EPSILON &&
    lat <= Math.max(y1, y2) + EPSILON
  );
}

// 1 = strictly inside the ring, 0 = on its edge or vertex, -1 = outside.
function ringPosition(ring: LngLat[], lng: number, lat: number): 1 | 0 | -1 {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    if (onSegment(lng, lat, ring[j], ring[i])) return 0;
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside ? 1 : -1;
}

function inPolygon(polygon: LngLat[][], lng: number, lat: number): boolean {
  const outer = ringPosition(polygon[0], lng, lat);
  if (outer === -1) return false;
  if (outer === 0) return true;
  for (let r = 1; r < polygon.length; r += 1) {
    const hole = ringPosition(polygon[r], lng, lat);
    if (hole === 1) return false; // strictly inside a hole
    // On a hole edge counts as inside the coverage.
  }
  return true;
}

export function findCoverageArea(
  coverage: Coverage,
  latitude: number,
  longitude: number,
): CoverageArea | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const { bounds } = coverage;
  if (
    latitude < bounds.minLat ||
    latitude > bounds.maxLat ||
    longitude < bounds.minLng ||
    longitude > bounds.maxLng
  ) {
    return null;
  }
  for (const area of coverage.areas) {
    for (const polygon of area.polygons) {
      if (inPolygon(polygon, longitude, latitude)) return area;
    }
  }
  return null;
}
