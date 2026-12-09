import { HubLocation } from "../models/domain";
import { locationConfigKeys } from "../models/dynamoKeys";
import { getItem, putItem } from "./baseRepository";

type LocationRecord = {
  mahaas?: HubLocation;
  updatedAt?: string;
};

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
};
