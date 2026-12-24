// Loads, replaces or clears the delivery coverage in the LOCAL MongoDB only.
//   npm run local:coverage -- <path to GeoJSON file>
//   npm run local:coverage -- --fake     (FAKE test shapes, never real)
//   npm run local:coverage -- --off      (feature off: today's behaviour)
//
// Sets the local environment itself and refuses to run against anything that
// is not 127.0.0.1/localhost and a "maha_local*" database. Never use it for
// staging or production (PUT /api/config/coverage).
import { readFileSync } from "node:fs";
import path from "node:path";
import { applyLocalEnv, assertLocalTarget, closeLocalDatabase } from "./localEnv";

applyLocalEnv();

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: npm run local:coverage -- <file.geojson> | --fake | --off");
    process.exit(1);
  }

  assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");
  const { configService } = await import("../../src/services/configService");

  if (arg === "--off") {
    await configService.deleteCoverage();
    console.log("Coverage removed: the app behaves as before (no area check).");
    return;
  }

  const file =
    arg === "--fake"
      ? path.join(__dirname, "../../tests/fixtures/fake-coverage.json")
      : path.resolve(arg);
  const data = JSON.parse(readFileSync(file, "utf8"));
  await configService.setCoverage(data); // validates with parseCoverage
  const { parseCoverage } = await import("../../src/utils/geoCoverage");
  const parsed = parseCoverage(data);
  const areas = parsed.ok ? parsed.coverage.areas.map((a) => a.id).join(", ") : "?";
  console.log(`Coverage loaded from ${file}`);
  console.log(`Areas: ${areas}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(closeLocalDatabase);
