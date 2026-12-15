/**
 * Local-only safety for the scripts in this folder.
 *
 * applyLocalEnv() must run before anything in src/ is loaded. dotenv never
 * overwrites a variable that is already set (even to an empty string), so the
 * values written here win over any file on disk.
 */

const LOCAL_ENDPOINT = "http://127.0.0.1:8000";
const DEFAULT_TABLE = "maha-localDb";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

const BLANKED = [
  "AWS_PROFILE",
  "AWS_SESSION_TOKEN",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_CLIENT_EMAIL",
  "FIREBASE_PRIVATE_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "FIREBASE_AUTH_EMULATOR_HOST",
] as const;

export function applyLocalEnv(options: { tableName?: string } = {}): void {
  process.env.NODE_ENV = "development";
  process.env.AWS_REGION = "ap-south-1";
  process.env.DYNAMODB_ENDPOINT = LOCAL_ENDPOINT;
  process.env.DYNAMODB_TABLE_NAME = options.tableName ?? DEFAULT_TABLE;
  process.env.AWS_ACCESS_KEY_ID = "local";
  process.env.AWS_SECRET_ACCESS_KEY = "local";
  process.env.GOOGLE_CLOUD_PROJECT = "mahaas-development";
  for (const key of BLANKED) {
    process.env[key] = "";
  }
}

export function assertLocalTarget(endpoint: string | undefined, tableName: string): void {
  if (!endpoint) {
    throw new Error("Refusing to run: DYNAMODB_ENDPOINT is not set, so AWS would be used.");
  }
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    throw new Error(`Refusing to run: DYNAMODB_ENDPOINT "${endpoint}" is not a valid URL.`);
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing to run: endpoint host "${host}" is not 127.0.0.1 or localhost.`);
  }
  if (!tableName.startsWith("maha-local")) {
    throw new Error(`Refusing to run: table "${tableName}" does not start with "maha-local".`);
  }
}
