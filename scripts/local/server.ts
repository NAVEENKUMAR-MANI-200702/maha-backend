import { applyLocalEnv, assertLocalTarget } from "./localEnv";

applyLocalEnv();

async function main() {
  const { env } = await import("../../src/config/env");
  assertLocalTarget(process.env.DYNAMODB_ENDPOINT, process.env.DYNAMODB_TABLE_NAME ?? "");
  await import("../../src/server");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
