import {
  DeleteTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalTable } from "../../scripts/local/table";
import { env } from "../../src/config/env";
import { Address, Product } from "../../src/models/domain";
import { productRepository } from "../../src/repositories/productRepository";
import { userRepository } from "../../src/repositories/userRepository";
import { productService } from "../../src/services/productService";
import { userService } from "../../src/services/userService";

const client = new DynamoDBClient({
  region: env.AWS_REGION,
  endpoint: process.env.DYNAMODB_ENDPOINT,
});

async function dropTable() {
  try {
    await client.send(new DeleteTableCommand({ TableName: (process.env.DYNAMODB_TABLE_NAME ?? "") }));
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
}

const profile = (uid: string) => ({
  uid,
  email: `${uid}@example.com`,
  name: "Test",
  phoneNumber: "",
  photoURL: "",
});

const address: Address = {
  id: "addr-1",
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9999999999",
  houseNumber: "1",
  locality: "",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  addressType: "Home",
  isDefault: true,
};

describe("slice 1 on a real DynamoDB engine", () => {
  beforeAll(async () => {
    expect((process.env.DYNAMODB_TABLE_NAME ?? "")).toBe("maha-localTestDb");
    await dropTable();
    await createLocalTable(client, (process.env.DYNAMODB_TABLE_NAME ?? ""));
  });

  afterAll(dropTable);

  it("first bootstrap creates a user; a second returns it and updates Version", async () => {
    const first = await userService.bootstrapOrGetMe(profile("boot-1"));
    expect(first.role).toBe("user");
    expect(first.addresses).toEqual([]);

    const second = await userService.bootstrapOrGetMe({ ...profile("boot-1"), version: "1.2.7" });
    expect(second.uid).toBe(first.uid);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.Version).toBe("1.2.7");
    expect((await userService.getMe("boot-1")).Version).toBe("1.2.7");
  });

  it("two bootstraps at once for a new user both succeed and leave one profile", async () => {
    const [a, b] = await Promise.all([
      userService.bootstrapOrGetMe(profile("race-1")),
      userService.bootstrapOrGetMe(profile("race-1")),
    ]);
    expect(a.uid).toBe("race-1");
    expect(b.uid).toBe("race-1");
    const all = await userRepository.listAllUsers();
    expect(all.filter((u) => u.uid === "race-1")).toHaveLength(1);
  });

  it("an address saved through the repository comes back from getMe", async () => {
    await userService.bootstrapOrGetMe(profile("addr-user"));
    await userRepository.saveAddress("addr-user", address);
    const me = await userService.getMe("addr-user");
    expect(me.addresses?.map((a) => a.id)).toEqual(["addr-1"]);
  });

  it("changing the role to admin shows in getMe and in listAdmins", async () => {
    await userService.bootstrapOrGetMe(profile("role-1"));
    expect((await userRepository.listAdmins()).some((u) => u.uid === "role-1")).toBe(false);

    await userRepository.updateUserFields("role-1", { role: "admin" });

    expect((await userService.getMe("role-1")).role).toBe("admin");
    expect((await userRepository.listAdmins()).some((u) => u.uid === "role-1")).toBe(true);
  });

  it("product create, list, update, delete round trip", async () => {
    const created = await productService.createProduct({
      name: "Round Trip",
      mainImage: "https://example.com/rt.png",
      quantities: { "1 litre": { distancePricing: [{ minKm: 0, maxKm: null, price: 50 }] } },
      price: 50,
      originalPrice: 55,
      description: "LOCAL-ONLY test",
      isRecurringOrder: false,
    });

    expect((await productService.listProducts()).map((p) => p.id)).toContain(created.id);

    const updated = await productService.updateProduct(created.id, { price: 60 });
    expect(updated.price).toBe(60);
    expect((await productService.getProductById(created.id)).price).toBe(60);

    await productService.deleteProduct(created.id);
    expect((await productService.listProducts()).map((p) => p.id)).not.toContain(created.id);
    await expect(productService.getProductById(created.id)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("updating an unknown product is rejected (known: surfaces as 500, not 404)", async () => {
    // Recorded, not fixed: DynamoDB's conditional-check error is thrown before the
    // service's "not found" check, so the API answers 500 instead of 404.
    const error: any = await productService
      .updateProduct("does-not-exist", { price: 1 })
      .then(() => null, (e) => e);
    expect(error).not.toBeNull();
    expect(error.name).toBe("ConditionalCheckFailedException");
    expect(error.statusCode).toBeUndefined();
    expect(await productRepository.getById("does-not-exist")).toBeNull();
  });

  it("hidden products stay out of the list", async () => {
    const hidden: Product = {
      id: "hidden-1",
      name: "Hidden",
      mainImage: "https://example.com/h.png",
      quantities: {},
      price: 1,
      originalPrice: 1,
      description: "x",
      isRecurringOrder: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      deletedAt: "2020-01-01T00:00:00.000Z",
    };
    await productRepository.create(hidden);
    expect((await productService.listProducts()).map((p) => p.id)).not.toContain("hidden-1");
  });
});
