import { env } from "../../src/config/env";
import { closeDatabase, collection, withTransaction } from "../../src/config/mongodb";
import { assertConfigurationSeedTarget, readConfigurationSeed } from "./configurationSeed";

async function main() {
  const { rows, areas } = readConfigurationSeed();
  console.log("Configuration preview", {
    database: env.MONGODB_DB_NAME,
    records: rows.map(row => row.name),
    coverageAreas: areas.length,
  });
  if (!process.argv.includes("--apply")) {
    console.log("Dry run: no database changes. Add --apply to upsert the hub and coverage by name.");
    return;
  }
  assertConfigurationSeedTarget(env.NODE_ENV, env.MONGODB_DB_NAME);
  try {
    await withTransaction(async session => {
      const configuration = await collection("configuration");
      const updatedAt = new Date().toISOString();
      await configuration.bulkWrite(rows.map(row => ({
        updateOne: { filter: { name: row.name }, update: { $set: { ...row, updatedAt } }, upsert: true },
      })), { session });
    });
    console.log("Configuration saved: location and coverage. Other records are unchanged.");
  } finally {
    await closeDatabase();
  }
}

void main().catch(() => {
  console.error("Configuration seeding failed. Check the file, non-production target and database permissions.");
  process.exitCode = 1;
});
