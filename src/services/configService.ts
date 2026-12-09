import { HubLocation } from "../models/domain";
import { configRepository } from "../repositories/configRepository";

export const configService = {
  async getHubLocation(): Promise<HubLocation | null> {
    return configRepository.getHubLocation();
  },

  async setHubLocation(location: HubLocation): Promise<HubLocation> {
    return configRepository.setHubLocation(location);
  },
};
