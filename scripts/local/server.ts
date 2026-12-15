import { applyLocalEnv, assertLocalTarget } from "./localEnv";

applyLocalEnv();

async function main() {
  const { env } = await import("../../src/config/env");
  assertLocalTarget(env.DYNAMODB_ENDPOINT, env.DYNAMODB_TABLE_NAME);
  await import("../../src/server");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
