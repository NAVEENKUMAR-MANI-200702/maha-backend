import { applyLocalEnv, assertLocalTarget } from "../../scripts/local/localEnv";

// Runs before the test file loads src/, so the tests can only reach the
// separate local test table on 127.0.0.1.
applyLocalEnv({ tableName: "maha-localTestDb" });
assertLocalTarget(process.env.DYNAMODB_ENDPOINT, process.env.DYNAMODB_TABLE_NAME ?? "");
