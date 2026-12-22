// Loads, replaces or clears the delivery coverage in DynamoDB LOCAL only.
//   npm run local:coverage -- <path to GeoJSON file>
//   npm run local:coverage -- --fake     (FAKE test shapes, never real)
//   npm run local:coverage -- --off      (feature off: today's behaviour)
//
// Self-contained on purpose: it sets the local environment itself and refuses
// to run against anything that is not 127.0.0.1/localhost and a "maha-local*"
// table. Never use it for staging or production (PUT /api/config/coverage).
import { readFileSync } from "node:fs";
import path from "node:path";

const LOCAL_ENDPOINT = "http://127.0.0.1:8000";
const DEFAULT_TABLE = "maha-localDb";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

process.env.NODE_ENV = "development";
process.env.AWS_REGION = "ap-south-1";
process.env.DYNAMODB_ENDPOINT = LOCAL_ENDPOINT;
process.env.DYNAMODB_TABLE_NAME = DEFAULT_TABLE;
process.env.AWS_ACCESS_KEY_ID = "local";
process.env.AWS_SECRET_ACCESS_KEY = "local";
process.env.AWS_PROFILE = "";
process.env.AWS_SESSION_TOKEN = "";

export function assertLocalTarget(endpoint: string | undefined, tableName: string): void {
  if (!endpoint) {
    throw new Error("Refusing to run: DYNAMODB_ENDPOINT is not set, so AWS would be used.");
  }
  const host = new URL(endpoint).hostname;
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing to run: endpoint host "${host}" is not 127.0.0.1 or localhost.`);
  }
  if (!tableName.startsWith("maha-local")) {
    throw new Error(`Refusing to run: table "${tableName}" does not start with "maha-local".`);
  }
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: npm run local:coverage -- <file.geojson> | --fake | --off");
    process.exit(1);
  }

  const { env } = await import("../../src/config/env");
  assertLocalTarget(process.env.DYNAMODB_ENDPOINT, (process.env.DYNAMODB_TABLE_NAME ?? ""));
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
