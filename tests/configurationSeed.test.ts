import { describe, expect, it } from "vitest";
import { assertConfigurationSeedTarget, readConfigurationSeed } from "../scripts/mongodb/configurationSeed";

describe("supplied configuration seed", () => {
  it("validates the supplied hub and coverage and removes MongoDB export metadata", () => {
    const { rows, areas } = readConfigurationSeed();
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.name === "location")).toMatchObject({ mahaas: { latitude: 11.0780472, longitude: 77.0371789, name: "Kalapatti", highestPriceKm: 15 } });
    expect(areas).toHaveLength(1);
    expect(areas[0].city).toBe("Coimbatore");
    for (const row of rows) {
      expect(row).not.toHaveProperty("_id");
      expect(row).not.toHaveProperty("updatedAt");
    }
  });
  it("rejects invalid coordinates and incomplete or duplicate records", () => {
    const { rows } = readConfigurationSeed();
    expect(() => readConfigurationSeed(rows.filter(row => row.name !== "coverage"))).toThrow();
    expect(() => readConfigurationSeed([rows[0], rows[0]])).toThrow();
    expect(() => readConfigurationSeed(rows.map(row => row.name === "location" ? { ...row, mahaas: { latitude: 200, longitude: 77 } } : row))).toThrow();
  });
  it("rejects invalid coverage rather than enabling a malformed delivery boundary", () => {
    const { rows } = readConfigurationSeed();
    expect(() => readConfigurationSeed(rows.map(row => row.name === "coverage" ? { name: "coverage", coverage: {} } : row))).toThrow();
  });
  it("blocks production targets and allows explicit non-production targets", () => {
    expect(() => assertConfigurationSeedTarget("production", "MahaStaging")).toThrow();
    expect(() => assertConfigurationSeedTarget("development", "maha-production")).toThrow();
    expect(() => assertConfigurationSeedTarget("staging", "staging-production")).toThrow();
    expect(() => assertConfigurationSeedTarget("staging", "MahaStaging")).not.toThrow();
    expect(() => assertConfigurationSeedTarget("development", "maha_local")).not.toThrow();
  });
});
