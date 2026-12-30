import { mockMongoFromLegacyFixtures } from "./helpers/mongoStore";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as firebaseAdmin from "../src/config/firebaseAdmin";
import * as baseRepo from "../scripts/dynamodb/legacy/baseRepository";
import { mediaService } from "../src/services/mediaService";
import { User } from "../src/models/domain";
import { signAccessToken } from "../src/utils/tokens";

const VALID_JPEG_DATA_URI = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]).toString("base64")}`;

const VALID_PNG_DATA_URI = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]).toString("base64")}`;

describe("S3 Profile Image Storage & Presigned Hydration", () => {
  const app = createApp();
  const prevBucket = process.env.MEDIA_S3_BUCKET;

  let storedUser: Record<string, unknown> | null;
  let storedObjects: Map<string, string>;

  beforeEach(() => {
    process.env.MEDIA_S3_BUCKET = "mahaas-staging-media-145023110271-ap-south-1";
    storedObjects = new Map();
    storedUser = {
      PK: "USER#phone_s3user",
      SK: "PROFILE",
      id: "phone_s3user",
      uid: "phone_s3user",
      name: "",
      fullName: "",
      email: "",
      notificationToken: "",
      role: "user",
      phoneNumber: "+919345579707",
      phoneVerified: true,
      authProviders: ["phone"],
      passwordHash: "test-password-hash",
      photoURL: "",
      profileImage: "",
      profileImageKey: null,
      address: null,
      profileCompleted: false,
      isBlocked: false,
      createdAt: "2026-12-20T00:00:00.000Z",
    };

    const table = new Map<string, any>();
    table.set("USER#phone_s3user|PROFILE", storedUser);
    const originalSet = table.set.bind(table), originalDelete = table.delete.bind(table);
    table.set = (key, value) => {
      if(key === "USER#phone_s3user|PROFILE") storedUser = value;
      return originalSet(key, value);
    };
    table.delete = key => {
      if(key === "USER#phone_s3user|PROFILE") storedUser = null;
      return originalDelete(key);
    };
    mockMongoFromLegacyFixtures(table);
    vi.spyOn(firebaseAdmin, "deleteFirebaseAuthUser").mockResolvedValue(
      undefined as never,
    );

    vi.spyOn(baseRepo, "getItem").mockImplementation(async (key: any) => {
      if (key.PK === "USER#phone_s3user" && key.SK === "PROFILE") {
        if (!storedUser) return null;
        const { PK, SK, ...rest } = storedUser;
        void PK;
        void SK;
        return JSON.parse(JSON.stringify(rest));
      }
      return null;
    });

    vi.spyOn(baseRepo, "queryAll").mockImplementation(async (params: any) => {
      if (params.ExpressionAttributeValues?.[":addr"] === "ADDRESS#") {
        return [];
      }
      if (params.ExpressionAttributeValues?.[":pk"] === "USER#phone_s3user") {
        return storedUser ? [JSON.parse(JSON.stringify(storedUser))] : [];
      }
      return [];
    });

    vi.spyOn(baseRepo, "updateItem").mockImplementation(async (params: any) => {
      if (!storedUser || params.Key.PK !== "USER#phone_s3user") return null;
      const expr = String(params.UpdateExpression ?? "");
      const [setPart] = expr.split(" REMOVE ");
      const names = params.ExpressionAttributeNames ?? {};
      const values = params.ExpressionAttributeValues ?? {};
      for (const clause of setPart.replace(/^SET\s+/i, "").split(",")) {
        const m = clause.trim().match(/^([#\w]+)\s*=\s*(:\w+)$/);
        if (m) {
          const attr = names[m[1]] ?? m[1];
          storedUser[attr] = JSON.parse(JSON.stringify(values[m[2]]));
        }
      }
      return JSON.parse(JSON.stringify(storedUser));
    });

    vi.spyOn(baseRepo, "batchWriteAll").mockImplementation(async (reqs: any[]) => {
      for (const req of reqs) {
        if (req.DeleteRequest?.Key?.PK === "USER#phone_s3user") {
          storedUser = null;
        }
      }
    });

    let seq = 0;
    vi.spyOn(mediaService, "uploadAvatarImage").mockImplementation(async (params) => {
      seq += 1;
      const ext = params.imageDataUri.includes("image/png") ? "png" : "jpg";
      const key = `avatars/${params.uid}/avatar-${seq}.${ext}`;
      storedObjects.set(key, params.imageDataUri);
      if (params.previousKey && params.previousKey !== key) {
        storedObjects.delete(params.previousKey);
      }
      return {
        key,
        url: await mediaService.signAvatarUrl(key),
      };
    });

    vi.spyOn(mediaService, "signAvatarUrl").mockImplementation(async (key) => {
      return `https://${process.env.MEDIA_S3_BUCKET}.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=mock`;
    });

    vi.spyOn(mediaService, "deleteAvatarImage").mockImplementation(async (key) => {
      if (key) storedObjects.delete(key);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevBucket === undefined) {
      delete process.env.MEDIA_S3_BUCKET;
    } else {
      process.env.MEDIA_S3_BUCKET = prevBucket;
    }
  });

  it("stores uploaded avatar in S3 instead of raw base64 in DynamoDB, refreshes signed URL, replaces, and deletes on account removal", async () => {
    const { token } = signAccessToken({
      uid: "phone_s3user",
      role: "user",
      phoneVerified: true,
    });

    // 1. Complete profile with uploaded JPEG -> stored in S3, NOT raw base64 in DynamoDB
    const saveRes = await request(app)
      .put("/api/users/me/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Dairy Customer",
        profileImage: VALID_JPEG_DATA_URI,
        address: {
          houseNumber: "42",
          street: "Milk Colony",
          locality: "RS Puram",
          city: "Coimbatore",
          district: "Coimbatore",
          state: "Tamil Nadu",
          postalCode: "641002",
          country: "India",
        },
      });

    expect(saveRes.status).toBe(200);
    expect(storedUser?.profileImage).toBe("");
    expect(storedUser?.profileImageKey).toBe("avatars/phone_s3user/avatar-1.jpg");
    expect(storedObjects.has("avatars/phone_s3user/avatar-1.jpg")).toBe(true);
    expect(saveRes.body.data.photoURL).toContain(
      "https://mahaas-staging-media-145023110271-ap-south-1.s3.ap-south-1.amazonaws.com/avatars/phone_s3user/avatar-1.jpg?",
    );
    expect((saveRes.body.data as User).profileImageKey).toBeUndefined();

    // 2. Re-saving profile with the returned signed URL keeps existing S3 key intact
    const signedUrl = saveRes.body.data.profileImage;
    const resaveRes = await request(app)
      .put("/api/users/me/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Dairy Customer Updated",
        profileImage: signedUrl,
        address: {
          houseNumber: "42",
          street: "Milk Colony",
          locality: "RS Puram",
          city: "Coimbatore",
          district: "Coimbatore",
          state: "Tamil Nadu",
          postalCode: "641002",
          country: "India",
        },
      });
    expect(resaveRes.status).toBe(200);
    expect(storedUser?.profileImageKey).toBe("avatars/phone_s3user/avatar-1.jpg");
    expect(mediaService.uploadAvatarImage).toHaveBeenCalledTimes(1);

    // 3. Direct upload replaces S3 object and deletes the old S3 key
    const replaceRes = await request(app)
      .post("/api/users/me/profile-image")
      .set("Authorization", `Bearer ${token}`)
      .send({ imageDataUri: VALID_PNG_DATA_URI });
    expect(replaceRes.status).toBe(200);
    expect(storedUser?.profileImageKey).toBe("avatars/phone_s3user/avatar-2.png");
    expect(storedObjects.has("avatars/phone_s3user/avatar-1.jpg")).toBe(false);
    expect(storedObjects.has("avatars/phone_s3user/avatar-2.png")).toBe(true);

    // 4. Deleting account deletes S3 object cleanly too
    const delRes = await request(app)
      .delete("/api/users/me")
      .set("Authorization", `Bearer ${token}`);
    expect(delRes.status).toBe(200);
    expect(storedObjects.size).toBe(0);
  });

  describe("built-in avatars of the app", () => {
    const send = (method: "put" | "patch", path: string, body: object) => {
      const { token } = signAccessToken({ uid: "phone_s3user", role: "user", phoneVerified: true });
      return request(app)[method](path).set("Authorization", `Bearer ${token}`).send(body);
    };
    // As the app sends it: the name and the avatar, no address.
    const saveProfile = (profileImage: string) =>
      send("put", "/api/users/me/profile", { fullName: "Dairy Customer", profileImage });

    it.each(["avatar-1", "avatar-3", "avatar-8"])("saves %s with the profile and returns it", async (avatar) => {
      const res = await saveProfile(avatar);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ fullName: "Dairy Customer", profileImage: avatar });
      expect(storedUser?.profileImage).toBe(avatar);
      expect(mediaService.uploadAvatarImage).not.toHaveBeenCalled();
    });

    it("accepts an avatar in a single update too", async () => {
      const res = await send("patch", "/api/users/me", { profileImage: "avatar-3" });
      expect(res.status).toBe(200);
      expect(res.body.data.profileImage).toBe("avatar-3");
      expect(storedUser?.profileImage).toBe("avatar-3");
    });

    it.each(["avatar-0", "avatar-9", "avatar-3x", "xavatar-3"])("refuses the unknown name %s", async (name) => {
      const res = await saveProfile(name);
      expect(res.status).toBe(400);
      expect(storedUser?.profileImage).toBe("");
    });
  });

  it("rejects spoofed non-image base64 payloads", async () => {
    const fakeDataUri = `data:image/jpeg;base64,${Buffer.from("not-a-jpeg").toString("base64")}`;
    const bucket = process.env.MEDIA_S3_BUCKET;
    process.env.MEDIA_S3_BUCKET = bucket;

    const { parseImageDataUri } = await import("../src/services/mediaService");
    expect(() => parseImageDataUri(fakeDataUri)).toThrow(
      "Uploaded image content does not match the image format.",
    );
  });
});
