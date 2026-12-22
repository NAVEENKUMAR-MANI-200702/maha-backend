import dotenv from "dotenv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyLocalEnv, assertLocalTarget } from "../scripts/local/localEnv";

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

describe("local-only safety", () => {
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    process.env.NODE_ENV = "production";
    process.env.AWS_REGION = "us-east-1";
    process.env.MONGODB_URI = "mongodb+srv://user:pw@cluster0.example.mongodb.net/?retryWrites=true";
    process.env.MONGODB_DB_NAME = "maha_dairy_staging";
    delete process.env.LOCAL_MONGODB_URI;
    process.env.AWS_PROFILE = "prod";
    process.env.AWS_SESSION_TOKEN = "token";
    process.env.FIREBASE_PROJECT_ID = "live-project";
    process.env.FIREBASE_CLIENT_EMAIL = "svc@live-project.iam.gserviceaccount.com";
    process.env.FIREBASE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "./svc.json";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "somewhere:9099";
    process.env.GOOGLE_CLOUD_PROJECT = "other";
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  });

  it("applyLocalEnv replaces every value", () => {
    applyLocalEnv();
    expect(process.env.NODE_ENV).toBe("development");
    expect(process.env.AWS_REGION).toBe("ap-south-1");
    expect(process.env.MONGODB_URI).toBe("mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true");
    expect(process.env.MONGODB_DB_NAME).toBe("maha_local");
    expect(process.env.GOOGLE_CLOUD_PROJECT).toBe("mahaas-development");
    for (const key of BLANKED) {
      expect(process.env[key], key).toBe("");
    }
  });

  it("applyLocalEnv accepts another local database name", () => {
    applyLocalEnv({ dbName: "maha_local_test_1" });
    expect(process.env.MONGODB_DB_NAME).toBe("maha_local_test_1");
  });

  it("dotenv cannot refill the forced values", () => {
    applyLocalEnv();
    const hostile: Record<string, string> = {
      MONGODB_URI: "mongodb+srv://user:pw@cluster0.example.mongodb.net/",
      MONGODB_DB_NAME: "maha_dairy_production",
      AWS_PROFILE: "prod",
      AWS_SESSION_TOKEN: "hostile",
      FIREBASE_PROJECT_ID: "hostile",
      FIREBASE_CLIENT_EMAIL: "hostile@example.com",
      FIREBASE_PRIVATE_KEY: "hostile",
      GOOGLE_APPLICATION_CREDENTIALS: "./hostile.json",
      FIREBASE_AUTH_EMULATOR_HOST: "hostile:1",
      NODE_ENV: "production",
      AWS_REGION: "us-east-1",
      GOOGLE_CLOUD_PROJECT: "hostile",
    };
    const before = { ...process.env };
    dotenv.populate(process.env as Record<string, string>, hostile);
    for (const key of Object.keys(hostile)) {
      expect(process.env[key], key).toBe(before[key]);
    }
  });

  it("assertLocalTarget rejects non-local hosts and databases", () => {
    const local = "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true";
    expect(() => assertLocalTarget(undefined, "maha_local")).toThrow();
    expect(() =>
      assertLocalTarget("mongodb+srv://user:pw@cluster0.example.mongodb.net/", "maha_local"),
    ).toThrow();
    expect(() => assertLocalTarget("mongodb://localhost.evil.com:27017/", "maha_local")).toThrow();
    expect(() => assertLocalTarget("mongodb://127.0.0.1:27017,evil.com:27017/", "maha_local")).toThrow();
    expect(() => assertLocalTarget(local, "maha_dairy_staging")).toThrow();
    expect(() => assertLocalTarget(local, "maha_dairy_production")).toThrow();
  });

  it("assertLocalTarget accepts the local host and database", () => {
    expect(() =>
      assertLocalTarget("mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true", "maha_local"),
    ).not.toThrow();
    expect(() => assertLocalTarget("mongodb://localhost:27017/", "maha_local_test_1_2")).not.toThrow();
  });
});
