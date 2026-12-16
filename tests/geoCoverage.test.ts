import { describe, expect, it } from "vitest";
import { findCoverageArea, parseCoverage } from "../src/utils/geoCoverage";
import fakeCoverage from "./fixtures/fake-coverage.json";

// FAKE shapes only (see fixtures/fake-coverage.json). Keep this file identical
// in spirit with Mahaa/tests/unit/geoCoverage.test.ts (same vectors).

function load() {
  const result = parseCoverage(fakeCoverage);
  if (!result.ok) throw new Error(result.error);
  return result.coverage;
}

const clone = () => JSON.parse(JSON.stringify(fakeCoverage));

describe("findCoverageArea (fake fixture)", () => {
  const coverage = load();
  const vectors: Array<[string, number, number, string | null]> = [
    ["inside the outer ring", 11.07, 76.95, "fake-a"],
    ["inside the hole", 11.02, 77.0, null],
    ["on the outer edge", 11.1, 77.0, "fake-a"],
    ["on the hole edge", 11.0, 77.0, "fake-a"],
    ["on an outer vertex", 10.95, 76.9, "fake-a"],
    ["far outside", 11.5, 77.0, null],
    ["inside the second polygon", 11.22, 77.22, "fake-b"],
    ["just outside the outer ring", 11.0, 76.899999, null],
  ];

  it.each(vectors)("%s", (_label, lat, lng, expected) => {
    expect(findCoverageArea(coverage, lat, lng)?.id ?? null).toBe(expected);
  });

  it("returns the city, state and country of the matched area", () => {
    const area = findCoverageArea(coverage, 11.07, 76.95);
    expect(area).toMatchObject({
      city: "Coimbatore",
      state: "Tamil Nadu",
      country: "India",
    });
  });

  it("rejects non-finite points", () => {
    expect(findCoverageArea(coverage, Number.NaN, 77)).toBeNull();
    expect(findCoverageArea(coverage, 11.07, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("computes the bounding box of all areas", () => {
    expect(coverage.bounds).toEqual({
      minLat: 10.95,
      maxLat: 11.25,
      minLng: 76.9,
      maxLng: 77.25,
    });
  });
});

describe("parseCoverage", () => {
  it("accepts the fake fixture", () => {
    const result = parseCoverage(fakeCoverage);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.coverage.areas).toHaveLength(2);
      expect(result.coverage.areas[0].polygons[0]).toHaveLength(2);
    }
  });

  const rejects: Array<[string, (data: any) => unknown]> = [
    ["null input", () => null],
    ["not a FeatureCollection", (d) => ({ ...d, type: "Feature" })],
    ["empty features", (d) => ({ ...d, features: [] })],
    [
      "swapped lat/lng",
      (d) => {
        d.features[0].geometry.coordinates = d.features[0].geometry.coordinates.map(
          (ring: number[][]) => ring.map(([lng, lat]) => [lat, lng]),
        );
        return d;
      },
    ],
    [
      "unclosed ring",
      (d) => {
        d.features[0].geometry.coordinates[0].pop();
        d.features[0].geometry.coordinates[0].push([76.91, 10.96]);
        return d;
      },
    ],
    [
      "fewer than 4 positions",
      (d) => {
        d.features[0].geometry.coordinates = [
          [
            [76.9, 10.95],
            [77.1, 10.95],
            [76.9, 10.95],
          ],
        ];
        return d;
      },
    ],
    [
      "NaN coordinate",
      (d) => {
        d.features[0].geometry.coordinates[0][1][0] = Number.NaN;
        return d;
      },
    ],
    [
      "string coordinate",
      (d) => {
        d.features[0].geometry.coordinates[0][1][0] = "77.1";
        return d;
      },
    ],
    [
      "more than 5000 vertices",
      (d) => {
        const ring: number[][] = [];
        for (let i = 0; i < 5001; i += 1) {
          ring.push([76.9 + (i % 100) / 1000, 10.95 + Math.floor(i / 100) / 1000]);
        }
        ring.push(ring[0]);
        d.features[0].geometry.coordinates = [ring];
        return d;
      },
    ],
    [
      "missing city",
      (d) => {
        delete d.features[0].properties.city;
        return d;
      },
    ],
    [
      "blank id",
      (d) => {
        d.features[1].properties.id = " ";
        return d;
      },
    ],
    [
      "LineString geometry",
      (d) => {
        d.features[0].geometry = {
          type: "LineString",
          coordinates: [
            [76.9, 10.95],
            [77.1, 10.95],
          ],
        };
        return d;
      },
    ],
  ];

  it.each(rejects)("rejects %s", (_label, mutate) => {
    const result = parseCoverage(mutate(clone()));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});
