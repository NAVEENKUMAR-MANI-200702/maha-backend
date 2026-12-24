import { randomBytes } from "node:crypto";
import { applyLocalEnv, assertLocalTarget } from "../../scripts/local/localEnv";

// Runs before each test file loads src/, so the tests can only reach a separate,
// fresh local test database on 127.0.0.1 (never maha_local, never Atlas).
// One database per test file (vitest runs the files in parallel); each file drops it at the end.
const dbName = `maha_local_test_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
applyLocalEnv({ dbName });
assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");
