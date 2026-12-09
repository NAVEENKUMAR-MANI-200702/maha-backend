import { TABLE_NAME } from "../config/dynamodb";
import { Address, User, UserRole } from "../models/domain";
import { addressKeys, stripDynamoKeys, userKeys } from "../models/dynamoKeys";
import {
  batchWriteAll,
  deleteItem,
  getItem,
  putItem,
  queryAll,
  transactWrite,
  updateItem,
} from "./baseRepository";

export const userRepository = {
  async getProfileById(uid: string): Promise<User | null> {
    return getItem<User>({ PK: `USER#${uid}`, SK: "PROFILE" });
  },

  async getUserWithAddresses(uid: string): Promise<User | null> {
    const items = await queryAll<Record<string, unknown>>(
      {
        KeyConditionExpression: "PK = :pk AND (SK = :profile OR begins_with(SK, :addr))",
        ExpressionAttributeValues: {
          ":pk": `USER#${uid}`,
          ":profile": "PROFILE",
          ":addr": "ADDRESS#",
        },
      },
      false,
    );

    const profileRaw = items.find((item) => item.SK === "PROFILE");
    if (!profileRaw) return null;

    const user = stripDynamoKeys<User>(profileRaw);
    const addresses = items
      .filter((item) => typeof item.SK === "string" && item.SK.startsWith("ADDRESS#"))
      .map((item) => stripDynamoKeys<Address>(item));

    return {
      ...user,
      addresses,
    };
  },

  async getAddresses(uid: string): Promise<Address[]> {
    return queryAll<Address>({
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :addr)",
      ExpressionAttributeValues: {
        ":pk": `USER#${uid}`,
        ":addr": "ADDRESS#",
      },
    });
  },

  async getAddressById(uid: string, addressId: string): Promise<Address | null> {
    return getItem<Address>(addressKeys(uid, addressId));
  },

  async listAllUsers(): Promise<User[]> {
    return queryAll<User>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ENTITY#USER",
      },
    });
  },

  async listAdmins(): Promise<User[]> {
    return queryAll<User>({
      IndexName: "GSI2",
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ROLE#admin",
      },
    });
  },

  async createUser(user: User): Promise<User> {
    const createdAt = user.createdAt ?? new Date().toISOString();
    const record: User = {
      ...user,
      id: user.uid,
      createdAt,
    };
    await putItem(
      {
        ...record,
        ...userKeys(user.uid, user.role, createdAt),
      },
      "attribute_not_exists(PK)",
    );
    return record;
  },

  async updateUserFields(
    uid: string,
    updates: Partial<
      Pick<
        User,
        | "name"
        | "email"
        | "phoneNumber"
        | "photoURL"
        | "notificationToken"
        | "notificationsEnabled"
        | "Version"
        | "isBlocked"
        | "role"
      >
    >,
  ): Promise<User | null> {
    const expressionParts: string[] = [];
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {
      ":updatedAt": new Date().toISOString(),
    };

    const entries = Object.entries(updates).filter(([, v]) => v !== undefined);
    entries.forEach(([key, value], index) => {
      const attrName = `#f${index}`;
      const attrVal = `:v${index}`;
      names[attrName] = key;
      values[attrVal] = value;
      expressionParts.push(`${attrName} = ${attrVal}`);
    });

    if (updates.role) {
      names["#gsi2pk"] = "GSI2PK";
      values[":gsi2pk"] = `ROLE#${updates.role}`;
      expressionParts.push("#gsi2pk = :gsi2pk");
    }

    names["#updatedAt"] = "updatedAt";
    expressionParts.push("#updatedAt = :updatedAt");

    const updated = await updateItem({
      Key: { PK: `USER#${uid}`, SK: "PROFILE" },
      UpdateExpression: `SET ${expressionParts.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    });

    return updated ? stripDynamoKeys<User>(updated) : null;
  },

  async deleteUserAndRelatedItems(uid: string): Promise<void> {
    const allUserItems = await queryAll<{ PK: string; SK: string }>(
      {
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `USER#${uid}` },
        ProjectionExpression: "PK, SK",
      },
      false,
    );

    await batchWriteAll(
      allUserItems.map((item) => ({
        DeleteRequest: { Key: { PK: item.PK, SK: item.SK } },
      })),
    );
  },

  async saveAddress(
    uid: string,
    address: Address,
    unsetOtherDefaults: Address[] = [],
  ): Promise<Address> {
    const transactItems = [
      ...unsetOtherDefaults
        .filter((other) => other.id !== address.id)
        .map((other) => ({
          Update: {
            TableName: TABLE_NAME,
            Key: addressKeys(uid, other.id),
            UpdateExpression: "SET isDefault = :false",
            ExpressionAttributeValues: { ":false": false },
          },
        })),
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...address,
            ...addressKeys(uid, address.id),
          },
        },
      },
    ];

    await transactWrite(transactItems);
    return address;
  },

  async deleteAddress(
    uid: string,
    addressId: string,
    nextDefaultId: string | null,
    remainingAddresses: Address[],
  ): Promise<void> {
    const transactItems: any[] = [
      {
        Delete: {
          TableName: TABLE_NAME,
          Key: addressKeys(uid, addressId),
        },
      },
    ];

    for (const addr of remainingAddresses) {
      const shouldBeDefault = nextDefaultId !== null && addr.id === nextDefaultId;
      if (Boolean(addr.isDefault) !== shouldBeDefault) {
        transactItems.push({
          Update: {
            TableName: TABLE_NAME,
            Key: addressKeys(uid, addr.id),
            UpdateExpression: "SET isDefault = :val",
            ExpressionAttributeValues: { ":val": shouldBeDefault },
          },
        });
      }
    }

    await transactWrite(transactItems);
  },

  async setDefaultAddress(
    uid: string,
    addressId: string,
    addresses: Address[],
  ): Promise<void> {
    const transactItems = addresses.map((addr) => ({
      Update: {
        TableName: TABLE_NAME,
        Key: addressKeys(uid, addr.id),
        UpdateExpression: "SET isDefault = :val",
        ExpressionAttributeValues: { ":val": addr.id === addressId },
      },
    }));

    if (transactItems.length > 0) {
      await transactWrite(transactItems);
    }
  },
};
