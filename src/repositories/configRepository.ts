import { HubLocation } from "../models/domain";
import { collection } from "../config/mongodb";
import { one, save } from "./mongoRepository";
export const configRepository = {
    async getHubLocation() { return (await one<{
        mahaas: HubLocation;
    }>("configuration", { name: "location" }))?.mahaas ?? null; },
    async setHubLocation(mahaas: HubLocation) { await save("configuration", { name: "location" }, { name: "location", mahaas, updatedAt: new Date().toISOString() }); return mahaas; },
    async getCoverage() { return (await one<{
        coverage: unknown;
    }>("configuration", { name: "coverage" }))?.coverage ?? null; },
    async setCoverage(coverage: unknown) { await save("configuration", { name: "coverage" }, { name: "coverage", coverage, updatedAt: new Date().toISOString() }); return coverage; },
    async deleteCoverage() { await (await collection("configuration")).deleteOne({ name: "coverage" }); },
};
