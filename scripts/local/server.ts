import { applyLocalEnv, assertLocalTarget } from "./localEnv";

applyLocalEnv();

async function main() {
  assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");
  await import("../../src/server");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
