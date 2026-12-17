import { TABLE_NAME } from "../config/dynamodb";
import {
  Address,
  PublicUser,
  sanitizeUser,
  User,
  UserRole,
} from "../models/domain";
import {
  addressKey,
  addressKeys,
  stripDynamoKeys,
  userKeys,
} from "../models/dynamoKeys";
import {
  batchWriteAll,
  getItem,
  putItem,
  queryAll,
  transactWrite,
  updateItem,
} from "./baseRepository";

export const userRepository = {
  async getProfileById(uid: string): Promise<PublicUser | null> {
    const user = await getItem<User>({ PK: `USER#${uid}`, SK: "PROFILE" });
    return user ? sanitizeUser(user) : null;
  },

  async getUserWithAddresses(uid: string): Promise<PublicUser | null> {
    const [profile, addresses] = await Promise.all([
      this.getProfileById(uid),
      this.getAddresses(uid),
    ]);
    if (!profile) return null;

    return {
      ...profile,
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

  async getAddressById(
    uid: string,
    addressId: string,
  ): Promise<Address | null> {
    return getItem<Address>(addressKey(uid, addressId));
  },

  async listAllUsers(): Promise<PublicUser[]> {
    const users = await queryAll<User>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ENTITY#USER",
      },
    });
    return users.map(sanitizeUser);
  },

  async listAdmins(): Promise<PublicUser[]> {
    const admins = await queryAll<User>({
      IndexName: "GSI2",
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ROLE#admin",
      },
    });
    return admins.map(sanitizeUser);
  },

  async createUser(user: User): Promise<PublicUser> {
    const createdAt = user.createdAt ?? new Date().toISOString();
    const record: User = {
      ...user,
      id: user.uid,
      fullName: user.fullName ?? user.name ?? "",
      name: user.name || user.fullName || "",
      profileImage: user.profileImage ?? user.photoURL ?? "",
      photoURL: user.photoURL || user.profileImage || "",
      phoneVerified: user.phoneVerified === true,
      profileCompleted: user.profileCompleted === true,
      createdAt,
    };
    const verifiedPhone =
      record.phoneVerified && record.phoneNumber ? record.phoneNumber : undefined;
    await putItem(
      {
        ...record,
        ...userKeys(user.uid, user.role, createdAt, verifiedPhone),
      },
      "attribute_not_exists(PK)",
    );
    return sanitizeUser(record);
  },

  async updateUserFields(
    uid: string,
    updates: Partial<
      Pick<
        User,
        | "name"
        | "fullName"
        | "email"
        | "phoneNumber"
        | "phoneVerified"
        | "phoneVerifiedAt"
        | "authProviders"
        | "photoURL"
        | "profileImage"
        | "address"
        | "profileCompleted"
        | "notificationToken"
        | "notificationsEnabled"
        | "Version"
        | "isBlocked"
        | "role"
      >
    >,
  ): Promise<PublicUser | null> {
    const expressionParts: string[] = [];
    const removeParts: string[] = [];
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

    if (updates.phoneNumber !== undefined && updates.phoneVerified === true) {
      if (updates.phoneNumber) {
        names["#gsi3pk"] = "GSI3PK";
        names["#gsi3sk"] = "GSI3SK";
        values[":gsi3pk"] = `PHONE#${updates.phoneNumber}`;
        values[":gsi3sk"] = `USER#${uid}`;
        expressionParts.push("#gsi3pk = :gsi3pk", "#gsi3sk = :gsi3sk");
      } else {
        names["#gsi3pk"] = "GSI3PK";
        names["#gsi3sk"] = "GSI3SK";
        removeParts.push("#gsi3pk", "#gsi3sk");
      }
    }

    names["#updatedAt"] = "updatedAt";
    expressionParts.push("#updatedAt = :updatedAt");

    const updateExpression =
      `SET ${expressionParts.join(", ")}` +
      (removeParts.length > 0 ? ` REMOVE ${removeParts.join(", ")}` : "");

    const updated = await updateItem({
      Key: { PK: `USER#${uid}`, SK: "PROFILE" },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    });

    return updated ? sanitizeUser(stripDynamoKeys<User>(updated)) : null;
  },

  async deleteUserAndRelatedItems(uid: string): Promise<void> {
    const profile = await this.getProfileById(uid);
    const allUserItems = await queryAll<{ PK: string; SK: string }>(
      {
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `USER#${uid}` },
        ProjectionExpression: "PK, SK",
      },
      false,
    );

    const deleteRequests: { DeleteRequest: { Key: { PK: string; SK: string } } }[] =
      allUserItems.map((item) => ({
        DeleteRequest: { Key: { PK: item.PK, SK: item.SK } },
      }));

    if (profile?.phoneVerified && profile.phoneNumber) {
      deleteRequests.push({
        DeleteRequest: {
          Key: { PK: `PHONE#${profile.phoneNumber}`, SK: "OWNER" },
        },
      });
    }

    await batchWriteAll(deleteRequests);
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
            Key: addressKey(uid, other.id),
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
          Key: addressKey(uid, addressId),
        },
      },
    ];

    for (const addr of remainingAddresses) {
      const shouldBeDefault =
        nextDefaultId !== null && addr.id === nextDefaultId;
      if (Boolean(addr.isDefault) !== shouldBeDefault) {
        transactItems.push({
          Update: {
            TableName: TABLE_NAME,
            Key: addressKey(uid, addr.id),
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
        Key: addressKey(uid, addr.id),
        UpdateExpression: "SET isDefault = :val",
        ExpressionAttributeValues: { ":val": addr.id === addressId },
      },
    }));

    if (transactItems.length > 0) {
      await transactWrite(transactItems);
    }
  },
};
