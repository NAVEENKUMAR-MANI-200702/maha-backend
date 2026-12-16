import { HubLocation } from "../models/domain";
import { coverageConfigKeys, locationConfigKeys } from "../models/dynamoKeys";
import { deleteItem, getItem, putItem } from "./baseRepository";

type LocationRecord = {
  mahaas?: HubLocation;
  updatedAt?: string;
};

type CoverageRecord = {
  coverage?: unknown;
  updatedAt?: string;
};

const COVERAGE_KEY = { PK: "CONFIG#COVERAGE", SK: "GLOBAL" };

export const configRepository = {
  async getHubLocation(): Promise<HubLocation | null> {
    const record = await getItem<LocationRecord>({
      PK: "CONFIG#LOCATION",
      SK: "GLOBAL",
    });
    return record?.mahaas ?? null;
  },

  async setHubLocation(location: HubLocation): Promise<HubLocation> {
    await putItem({
      mahaas: location,
      updatedAt: new Date().toISOString(),
      ...locationConfigKeys(),
    });
    return location;
  },

  async getCoverage(): Promise<unknown | null> {
    const record = await getItem<CoverageRecord>(COVERAGE_KEY);
    return record?.coverage ?? null;
  },

  async setCoverage(coverage: unknown): Promise<unknown> {
    await putItem({
      coverage,
      updatedAt: new Date().toISOString(),
      ...coverageConfigKeys(),
    });
    return coverage;
  },

  async deleteCoverage(): Promise<void> {
    await deleteItem(COVERAGE_KEY);
  },
};
