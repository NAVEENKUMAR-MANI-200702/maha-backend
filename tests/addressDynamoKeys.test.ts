import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docClient } from "../src/config/dynamodb";
import { Address } from "../src/models/domain";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";

// Bug 2026-12-15-address-dynamo-keys.
// The table key is PK + SK only. Every Key sent to DynamoDB for an address
// (GetItem, TransactWrite Update/Delete) must have exactly those two attributes,
// otherwise DynamoDB answers "ValidationException: The number of conditions on
// the keys is invalid". All docClient.send calls are mocked: nothing leaves the process.

const UID = "user-1";

function address(id: string, extra: Partial<Address> = {}): Address {
  return {
    id,
    customName: "Home",
    contactName: "Test",
    phoneNumber: "9000000000",
    houseNumber: "1",
    locality: "Street",
    city: "City",
    country: "India",
    state: "TN",
    postalCode: "600001",
    addressType: "Home",
    isDefault: false,
    isApproved: "pending",
    ...extra,
  } as Address;
}

type Sent = { name: string; input: Record<string, any> };
let sent: Sent[] = [];

function storedAddresses(): Record<string, unknown>[] {
  return [
    { ...address("a1", { isDefault: true }), PK: `USER#${UID}`, SK: "ADDRESS#a1", entityType: "ADDRESS" },
    { ...address("a2"), PK: `USER#${UID}`, SK: "ADDRESS#a2", entityType: "ADDRESS" },
  ];
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  vi.spyOn(docClient, "send").mockImplementation((async (command: any) => {
    const name = command.constructor.name as string;
    const input = command.input as Record<string, any>;
    sent.push({ name, input });
    if (name === "GetCommand") {
      const sk = input.Key?.SK as string;
      if (sk === "PROFILE") return { Item: { PK: `USER#${UID}`, SK: "PROFILE", uid: UID } };
      const id = sk.replace("ADDRESS#", "");
      return { Item: { ...address(id), PK: input.Key.PK, SK: sk, entityType: "ADDRESS" } };
    }
    if (name === "QueryCommand") return { Items: storedAddresses() };
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Every Key passed to DynamoDB in the recorded calls (Get, Update, Delete, TransactWrite Update/Delete/ConditionCheck). */
function sentKeys(): Record<string, unknown>[] {
  const keys: Record<string, unknown>[] = [];
  for (const { input } of sent) {
    if (input.Key) keys.push(input.Key);
    for (const item of input.TransactItems ?? []) {
      for (const op of ["Update", "Delete", "ConditionCheck"]) {
        if (item[op]?.Key) keys.push(item[op].Key);
      }
    }
  }
  return keys;
}

function expectOnlyTableKeys() {
  const keys = sentKeys();
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    expect(Object.keys(key).sort()).toEqual(["PK", "SK"]);
  }
}

describe("address operations send only PK and SK as the DynamoDB Key", () => {
  it("getAddressById", async () => {
    await userRepository.getAddressById(UID, "a1");
    expectOnlyTableKeys();
  });

  it("saveAddress clearing other defaults", async () => {
    await userRepository.saveAddress(UID, address("a3", { isDefault: true }), [address("a1", { isDefault: true })]);
    expectOnlyTableKeys();
  });

  it("deleteAddress", async () => {
    await userRepository.deleteAddress(UID, "a1", "a2", [address("a2")]);
    expectOnlyTableKeys();
  });

  it("setDefaultAddress", async () => {
    await userRepository.setDefaultAddress(UID, "a2", [address("a1", { isDefault: true }), address("a2")]);
    expectOnlyTableKeys();
  });

  it("addressService.addAddress as default when addresses exist", async () => {
    const { id, isApproved, createdAt, updatedAt, ...input } = address("new");
    await addressService.addAddress(UID, input, true);
    expectOnlyTableKeys();
  });

  it("addressService.editAddress", async () => {
    await addressService.editAddress(UID, "a1", { customName: "New" }, true);
    expectOnlyTableKeys();
  });

  it("addressService.reviewAddressApproval", async () => {
    await addressService.reviewAddressApproval({ userId: UID, addressId: "a2", isApproved: "approved", orderIds: [] });
    expectOnlyTableKeys();
  });

  it("Put items keep entityType (address Put is correct)", async () => {
    await userRepository.saveAddress(UID, address("a3"), []);
    const put = sent.find((s) => s.name === "TransactWriteCommand")?.input.TransactItems[0].Put;
    expect(put.Item).toMatchObject({ PK: `USER#${UID}`, SK: "ADDRESS#a3", entityType: "ADDRESS" });
  });
});
