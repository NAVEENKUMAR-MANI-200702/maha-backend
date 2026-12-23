import { z } from "zod";
import source from "../../config/maha_local.configuration.json";
import { parseCoverage } from "../../src/utils/geoCoverage";

const schema = z.array(z.discriminatedUnion("name", [
  z.object({
    name: z.literal("location"),
    mahaas: z.object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
      name: z.string().min(1).optional(),
      highestPriceKm: z.number().finite().nonnegative().optional(),
    }).passthrough(),
  }),
  z.object({ name: z.literal("coverage"), coverage: z.unknown() }),
])).length(2).refine(rows => new Set(rows.map(row => row.name)).size === 2,
  "Configuration must contain exactly one location and one coverage record");

export function readConfigurationSeed(input: unknown = source) {
  // Parse only application fields. Exported MongoDB _id and timestamps are not imported.
  const rows = schema.parse(input);
  const coverage = rows.find(row => row.name === "coverage")!;
  if (coverage.name !== "coverage") throw new Error("Coverage record is required");
  const parsed = parseCoverage(coverage.coverage);
  if (!parsed.ok) throw new Error(parsed.error);
  return { rows, areas: parsed.coverage.areas };
}

export function assertConfigurationSeedTarget(nodeEnv: string, databaseName: string) {
  if (nodeEnv === "production" || /prod/i.test(databaseName) || !/(stag|dev|local|test)/i.test(databaseName)) {
    throw new Error("Configuration seeding is limited to staging, development, local or test databases");
  }
}
