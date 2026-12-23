import { AppError } from "../middleware/errorHandler";
import { HubLocation } from "../models/domain";
import { configRepository } from "../repositories/configRepository";
import { Coverage, CoverageArea, findCoverageArea, parseCoverage } from "../utils/geoCoverage";

const OUTSIDE_COVERAGE_MESSAGE =
  "Sorry! We currently deliver only within selected areas of Coimbatore. Please select a location inside the highlighted area.";

export type HubLocationInput = Pick<HubLocation, "latitude" | "longitude"> & {
  name?: string | null;
  address?: string | null;
  highestPriceKm?: number | null;
};

export const configService = {
  async getHubLocation(): Promise<HubLocation | null> {
    return configRepository.getHubLocation();
  },

  // The point is always replaced. name, address and highestPriceKm: not sent
  // (undefined) keeps the stored value, null removes it.
  async setHubLocation(input: HubLocationInput): Promise<HubLocation> {
    const stored = await configRepository.getHubLocation();
    const { latitude, longitude, ...optional } = input;
    const merged: HubLocation = { latitude, longitude };
    for (const key of ["name", "address", "highestPriceKm"] as const) {
      const value = optional[key] === undefined ? stored?.[key] : optional[key];
      if (value !== undefined && value !== null) {
        (merged as unknown as Record<string, unknown>)[key] = value;
      }
    }
    return configRepository.setHubLocation(merged);
  },

  // Raw GeoJSON as stored (what the app downloads), or null when not set.
  async getCoverage(): Promise<unknown | null> {
    return configRepository.getCoverage();
  },

  // Parsed coverage for server-side checks. null = feature off.
  // A stored item that no longer parses fails closed (500), never "off".
  async getParsedCoverage(): Promise<Coverage | null> {
    const stored = await configRepository.getCoverage();
    if (stored === null) return null;
    const parsed = parseCoverage(stored);
    if (!parsed.ok) {
      throw new AppError(
        "Delivery area configuration is invalid",
        500,
        "COVERAGE_CONFIG_INVALID",
      );
    }
    return parsed.coverage;
  },

  // Coverage off (nothing configured) returns null and nothing changes.
  // Coverage on: the point must exist and fall inside an area; the matched area
  // then decides city, state and country.
  async matchCoverageArea(point: {
    latitude?: string;
    longitude?: string;
  }): Promise<CoverageArea | null> {
    const coverage = await configService.getParsedCoverage();
    if (!coverage) return null;

    const hasPoint =
      Boolean(point.latitude?.trim()) && Boolean(point.longitude?.trim());
    const latitude = hasPoint ? Number(point.latitude) : Number.NaN;
    const longitude = hasPoint ? Number(point.longitude) : Number.NaN;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new AppError(
        "Select your delivery location on the map.",
        400,
        "ADDRESS_LOCATION_REQUIRED",
      );
    }

    const area = findCoverageArea(coverage, latitude, longitude);
    if (!area) {
      throw new AppError(OUTSIDE_COVERAGE_MESSAGE, 422, "ADDRESS_OUTSIDE_COVERAGE");
    }
    return area;
  },

  async setCoverage(input: unknown): Promise<unknown> {
    const parsed = parseCoverage(input);
    if (!parsed.ok) {
      throw new AppError(parsed.error, 400, "INVALID_COVERAGE");
    }
    return configRepository.setCoverage(input);
  },

  async deleteCoverage(): Promise<void> {
    await configRepository.deleteCoverage();
  },
};
