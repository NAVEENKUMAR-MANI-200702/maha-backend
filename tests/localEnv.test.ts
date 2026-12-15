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
] as const;

describe("local-only safety", () => {
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    process.env.NODE_ENV = "production";
    process.env.AWS_REGION = "us-east-1";
    process.env.DYNAMODB_ENDPOINT = "https://dynamodb.ap-south-1.amazonaws.com";
    process.env.DYNAMODB_TABLE_NAME = "maha-stagingDb";
    process.env.AWS_ACCESS_KEY_ID = "AKIAREALLOOKINGKEY";
    process.env.AWS_SECRET_ACCESS_KEY = "realLookingSecret";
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
    expect(process.env.DYNAMODB_ENDPOINT).toBe("http://127.0.0.1:8000");
    expect(process.env.DYNAMODB_TABLE_NAME).toBe("maha-localDb");
    expect(process.env.AWS_ACCESS_KEY_ID).toBe("local");
    expect(process.env.AWS_SECRET_ACCESS_KEY).toBe("local");
    expect(process.env.GOOGLE_CLOUD_PROJECT).toBe("mahaas-development");
    for (const key of BLANKED) {
      expect(process.env[key], key).toBe("");
    }
  });

  it("applyLocalEnv accepts another local table name", () => {
    applyLocalEnv({ tableName: "maha-localTestDb" });
    expect(process.env.DYNAMODB_TABLE_NAME).toBe("maha-localTestDb");
  });

  it("dotenv cannot refill the forced values", () => {
    applyLocalEnv();
    const hostile: Record<string, string> = {
      DYNAMODB_ENDPOINT: "https://dynamodb.ap-south-1.amazonaws.com",
      DYNAMODB_TABLE_NAME: "maha-productionDb",
      AWS_ACCESS_KEY_ID: "AKIAHOSTILE",
      AWS_SECRET_ACCESS_KEY: "hostile",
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

  it("assertLocalTarget rejects non-local endpoints and tables", () => {
    expect(() => assertLocalTarget(undefined, "maha-localDb")).toThrow();
    expect(() =>
      assertLocalTarget("https://dynamodb.ap-south-1.amazonaws.com", "maha-localDb"),
    ).toThrow();
    expect(() =>
      assertLocalTarget("http://localhost.evil.com:8000", "maha-localDb"),
    ).toThrow();
    expect(() => assertLocalTarget("http://127.0.0.1:8000", "maha-stagingDb")).toThrow();
    expect(() => assertLocalTarget("http://127.0.0.1:8000", "maha-productionDb")).toThrow();
  });

  it("assertLocalTarget accepts the local endpoint and table", () => {
    expect(() => assertLocalTarget("http://127.0.0.1:8000", "maha-localDb")).not.toThrow();
    expect(() => assertLocalTarget("http://localhost:8000", "maha-localTestDb")).not.toThrow();
  });
});
