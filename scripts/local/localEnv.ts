/**
 * Local-only safety for the scripts in this folder.
 *
 * applyLocalEnv() must run before anything in src/ is loaded. dotenv never
 * overwrites a variable that is already set (even to an empty string), so the
 * values written here win over any dotenv file, even one that points to Atlas.
 */

export const LOCAL_MONGODB_URI = "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true";
const DEFAULT_DB = "maha_local";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

const BLANKED = [
  "AWS_PROFILE",
  "AWS_SESSION_TOKEN",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_CLIENT_EMAIL",
  "FIREBASE_PRIVATE_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "FIREBASE_AUTH_EMULATOR_HOST",
  "MEDIA_S3_BUCKET",
  "WHATSAPP_SSM_PARAM_NAME",
] as const;

/** Hosts of a MongoDB URI (a mongodb:// URI may list several). Empty when it cannot be read. */
function hostsOf(uri: string): string[] {
  const match = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri.trim());
  if (!match) return [];
  return match[1].split(",").map((hostPort) => hostPort.replace(/:\d+$/, "").toLowerCase());
}

export function applyLocalEnv(options: { dbName?: string } = {}): void {
  process.env.NODE_ENV = "development";
  process.env.AWS_REGION = "ap-south-1";
  // LOCAL_MONGODB_URI is used if it is set; assertLocalTarget refuses it unless the host is local.
  process.env.MONGODB_URI = process.env.LOCAL_MONGODB_URI?.trim() || LOCAL_MONGODB_URI;
  process.env.MONGODB_DB_NAME = options.dbName ?? DEFAULT_DB;
  process.env.GOOGLE_CLOUD_PROJECT = "mahaas-development";
  process.env.SMS_PROVIDER = "test-fixed";
  for (const key of BLANKED) {
    process.env[key] = "";
  }
}

export function assertLocalTarget(uri: string | undefined, dbName: string): void {
  if (!uri) {
    throw new Error("Refusing to run: MONGODB_URI is not set.");
  }
  const hosts = hostsOf(uri);
  if (hosts.length === 0) {
    throw new Error("Refusing to run: MONGODB_URI is not a plain mongodb:// URI.");
  }
  for (const host of hosts) {
    if (!LOCAL_HOSTS.has(host)) {
      throw new Error(`Refusing to run: MongoDB host "${host}" is not 127.0.0.1 or localhost.`);
    }
  }
  if (!dbName.startsWith("maha_local")) {
    throw new Error(`Refusing to run: database "${dbName}" does not start with "maha_local".`);
  }
}

/** Lets a one-shot script exit: closes the MongoDB connection if one was opened. */
export async function closeLocalDatabase(): Promise<void> {
  const { closeDatabase } = await import("../../src/config/mongodb");
  await closeDatabase();
}
