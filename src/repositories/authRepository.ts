import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { TABLE_NAME } from "../config/dynamodb";
import { AppError } from "../middleware/errorHandler";
import {
  AuthProvider,
  OtpChallengeRecord,
  OtpProofRecord,
  OtpPurpose,
  PhoneIndexRecord,
  RefreshSessionRecord,
  User,
} from "../models/domain";
import {
  otpChallengeKey,
  otpChallengeKeys,
  otpProofKey,
  otpProofKeys,
  phoneIndexKey,
  phoneIndexKeys,
  rateLimitKey,
  rateLimitKeys,
  refreshSessionKey,
  refreshSessionKeys,
  userKeys,
} from "../models/dynamoKeys";
import {
  batchWriteAll,
  getItem,
  getRawItem,
  putItem,
  queryAll,
  transactWrite,
  updateItem,
} from "./baseRepository";

interface RateLimitRaw {
  count: number;
  windowStart: number;
  resetAt: number;
  ttl: number;
}

function isConditionalFailure(error: unknown): boolean {
  return (
    error instanceof ConditionalCheckFailedException ||
    (error as { name?: string })?.name === "ConditionalCheckFailedException" ||
    (error as { name?: string })?.name === "TransactionCanceledException"
  );
}

export const authRepository = {
  async getInternalUserById(uid: string): Promise<User | null> {
    return getItem<User>({ PK: `USER#${uid}`, SK: "PROFILE" }, true);
  },

  async getPhoneOwner(phoneNumber: string): Promise<PhoneIndexRecord | null> {
    return getItem<PhoneIndexRecord>(phoneIndexKey(phoneNumber), true);
  },

  async getOtpChallenge(
    purpose: OtpPurpose,
    phoneNumber: string,
  ): Promise<OtpChallengeRecord | null> {
    return getItem<OtpChallengeRecord>(
      otpChallengeKey(purpose, phoneNumber),
      true,
    );
  },

  async saveOtpChallenge(record: OtpChallengeRecord): Promise<void> {
    await putItem({
      ...record,
      ...otpChallengeKeys(record.purpose, record.phoneNumber),
    });
  },

  async incrementOtpAttempts(
    purpose: OtpPurpose,
    phoneNumber: string,
    attempts: number,
  ): Promise<void> {
    await updateItem({
      Key: otpChallengeKey(purpose, phoneNumber),
      UpdateExpression: "SET attempts = :attempts",
      ExpressionAttributeValues: { ":attempts": attempts },
    });
  },

  async consumeOtpAndCreateProof(params: {
    purpose: OtpPurpose;
    phoneNumber: string;
    uid?: string | null;
    proofTokenHash: string;
    proofExpiresAt: number;
    proofTtl: number;
    nowIso: string;
  }): Promise<void> {
    try {
      await transactWrite([
        {
          Update: {
            TableName: TABLE_NAME,
            Key: otpChallengeKey(params.purpose, params.phoneNumber),
            UpdateExpression: "SET consumedAt = :consumedAt",
            ConditionExpression:
              "attribute_exists(PK) AND (attribute_not_exists(consumedAt) OR consumedAt = :nullVal)",
            ExpressionAttributeValues: {
              ":consumedAt": params.nowIso,
              ":nullVal": null,
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...otpProofKeys(params.proofTokenHash),
              purpose: params.purpose,
              phoneNumber: params.phoneNumber,
              uid: params.uid ?? null,
              expiresAt: params.proofExpiresAt,
              ttl: params.proofTtl,
              consumedAt: null,
            } satisfies OtpProofRecord & Record<string, unknown>,
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ]);
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new AppError(
          "This verification code has already been used. Please request a new code.",
          400,
          "OTP_ALREADY_USED",
        );
      }
      throw error;
    }
  },

  async consumeOtpOnly(params: {
    purpose: OtpPurpose;
    phoneNumber: string;
    nowIso: string;
  }): Promise<void> {
    try {
      await updateItem({
        Key: otpChallengeKey(params.purpose, params.phoneNumber),
        UpdateExpression: "SET consumedAt = :consumedAt",
        ConditionExpression:
          "attribute_exists(PK) AND (attribute_not_exists(consumedAt) OR consumedAt = :nullVal)",
        ExpressionAttributeValues: {
          ":consumedAt": params.nowIso,
          ":nullVal": null,
        },
      });
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new AppError(
          "This verification code has already been used. Please request a new code.",
          400,
          "OTP_ALREADY_USED",
        );
      }
      throw error;
    }
  },

  async createPhoneUserTransaction(params: {
    user: User;
    proofTokenHash: string;
    nowMs: number;
    nowIso: string;
  }): Promise<void> {
    try {
      await transactWrite([
        {
          Update: {
            TableName: TABLE_NAME,
            Key: otpProofKey(params.proofTokenHash),
            UpdateExpression: "SET consumedAt = :consumedAt",
            ConditionExpression:
              "attribute_exists(PK) AND (attribute_not_exists(consumedAt) OR consumedAt = :nullVal) AND purpose = :purpose AND phoneNumber = :phone AND expiresAt > :nowMs",
            ExpressionAttributeValues: {
              ":consumedAt": params.nowIso,
              ":nullVal": null,
              ":purpose": "signup",
              ":phone": params.user.phoneNumber,
              ":nowMs": params.nowMs,
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...params.user,
              ...userKeys(
                params.user.uid,
                params.user.role,
                params.user.createdAt ?? params.nowIso,
                params.user.phoneNumber,
              ),
            },
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...phoneIndexKeys(params.user.phoneNumber),
              phoneNumber: params.user.phoneNumber,
              uid: params.user.uid,
              verified: true,
              createdAt: params.nowIso,
              updatedAt: params.nowIso,
            } satisfies PhoneIndexRecord & Record<string, unknown>,
            ConditionExpression:
              "attribute_not_exists(PK) OR verified = :falseVal",
            ExpressionAttributeValues: {
              ":falseVal": false,
            },
          },
        },
      ]);
    } catch (error) {
      if (isConditionalFailure(error)) {
        const owner = await this.getPhoneOwner(params.user.phoneNumber);
        if (owner?.verified) {
          throw new AppError(
            "This mobile number is already registered. Please log in instead.",
            409,
            "PHONE_ALREADY_REGISTERED",
          );
        }
        throw new AppError(
          "Your verification session has expired. Please verify your mobile number again.",
          400,
          "INVALID_OR_EXPIRED_VERIFICATION",
        );
      }
      throw error;
    }
  },

  async claimVerifiedPhoneTransaction(params: {
    uid: string;
    phoneNumber: string;
    previousPhoneNumber?: string;
    authProviders: AuthProvider[];
    passwordHash?: string;
    nowIso: string;
  }): Promise<void> {
    const updateExprParts = [
      "phoneNumber = :phone",
      "phoneVerified = :trueVal",
      "phoneVerifiedAt = :nowIso",
      "authProviders = :providers",
      "GSI3PK = :gsi3pk",
      "GSI3SK = :gsi3sk",
      "updatedAt = :nowIso",
    ];
    const exprValues: Record<string, unknown> = {
      ":phone": params.phoneNumber,
      ":trueVal": true,
      ":nowIso": params.nowIso,
      ":providers": params.authProviders,
      ":gsi3pk": `PHONE#${params.phoneNumber}`,
      ":gsi3sk": `USER#${params.uid}`,
    };

    if (params.passwordHash) {
      updateExprParts.push("passwordHash = :pwHash");
      exprValues[":pwHash"] = params.passwordHash;
    }

    const transactItems: any[] = [
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `USER#${params.uid}`, SK: "PROFILE" },
          UpdateExpression: `SET ${updateExprParts.join(", ")}`,
          ConditionExpression: "attribute_exists(PK)",
          ExpressionAttributeValues: exprValues,
        },
      },
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...phoneIndexKeys(params.phoneNumber),
            phoneNumber: params.phoneNumber,
            uid: params.uid,
            verified: true,
            createdAt: params.nowIso,
            updatedAt: params.nowIso,
          } satisfies PhoneIndexRecord & Record<string, unknown>,
          ConditionExpression:
            "attribute_not_exists(PK) OR #ownerUid = :uid OR verified = :falseVal",
          ExpressionAttributeNames: { "#ownerUid": "uid" },
          ExpressionAttributeValues: {
            ":uid": params.uid,
            ":falseVal": false,
          },
        },
      },
    ];

    if (
      params.previousPhoneNumber &&
      params.previousPhoneNumber !== params.phoneNumber
    ) {
      transactItems.push({
        Delete: {
          TableName: TABLE_NAME,
          Key: phoneIndexKey(params.previousPhoneNumber),
          ConditionExpression: "attribute_not_exists(PK) OR #ownerUid = :uid",
          ExpressionAttributeNames: { "#ownerUid": "uid" },
          ExpressionAttributeValues: { ":uid": params.uid },
        },
      });
    }

    try {
      await transactWrite(transactItems);
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new AppError(
          "This mobile number is already linked to another account.",
          409,
          "PHONE_ALREADY_IN_USE",
        );
      }
      throw error;
    }
  },

  async resetPasswordTransaction(params: {
    uid: string;
    phoneNumber: string;
    passwordHash: string;
    authProviders: AuthProvider[];
    proofTokenHash: string;
    nowMs: number;
    nowIso: string;
  }): Promise<void> {
    try {
      await transactWrite([
        {
          Update: {
            TableName: TABLE_NAME,
            Key: otpProofKey(params.proofTokenHash),
            UpdateExpression: "SET consumedAt = :consumedAt",
            ConditionExpression:
              "attribute_exists(PK) AND (attribute_not_exists(consumedAt) OR consumedAt = :nullVal) AND purpose = :purpose AND phoneNumber = :phone AND expiresAt > :nowMs",
            ExpressionAttributeValues: {
              ":consumedAt": params.nowIso,
              ":nullVal": null,
              ":purpose": "forgot_password",
              ":phone": params.phoneNumber,
              ":nowMs": params.nowMs,
            },
          },
        },
        {
          Update: {
            TableName: TABLE_NAME,
            Key: { PK: `USER#${params.uid}`, SK: "PROFILE" },
            UpdateExpression:
              "SET passwordHash = :pwHash, authProviders = :providers, updatedAt = :nowIso",
            ConditionExpression:
              "attribute_exists(PK) AND phoneNumber = :phone AND phoneVerified = :trueVal",
            ExpressionAttributeValues: {
              ":pwHash": params.passwordHash,
              ":providers": params.authProviders,
              ":nowIso": params.nowIso,
              ":phone": params.phoneNumber,
              ":trueVal": true,
            },
          },
        },
      ]);
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new AppError(
          "Password reset token is invalid or expired. Please request a new OTP.",
          400,
          "INVALID_OR_EXPIRED_VERIFICATION",
        );
      }
      throw error;
    }
  },

  async setUserPassword(params: {
    uid: string;
    passwordHash: string;
    authProviders: AuthProvider[];
    nowIso: string;
  }): Promise<void> {
    await updateItem({
      Key: { PK: `USER#${params.uid}`, SK: "PROFILE" },
      UpdateExpression:
        "SET passwordHash = :pwHash, authProviders = :providers, updatedAt = :nowIso",
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeValues: {
        ":pwHash": params.passwordHash,
        ":providers": params.authProviders,
        ":nowIso": params.nowIso,
      },
    });
  },

  async saveRefreshSession(record: RefreshSessionRecord): Promise<void> {
    await putItem({
      ...record,
      ...refreshSessionKeys(record.uid, record.tokenHash),
    });
  },

  async getRefreshSession(
    uid: string,
    tokenHash: string,
  ): Promise<RefreshSessionRecord | null> {
    return getItem<RefreshSessionRecord>(
      refreshSessionKey(uid, tokenHash),
      true,
    );
  },

  async revokeRefreshSession(uid: string, tokenHash: string): Promise<void> {
    try {
      await updateItem({
        Key: refreshSessionKey(uid, tokenHash),
        UpdateExpression: "SET revokedAt = :nowIso",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: { ":nowIso": new Date().toISOString() },
      });
    } catch {
      // Ignore already missing session
    }
  },

  async revokeAllRefreshSessions(uid: string): Promise<void> {
    const items = await queryAll<{ PK: string; SK: string }>(
      {
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${uid}`,
          ":prefix": "SESSION#",
        },
        ProjectionExpression: "PK, SK",
      },
      false,
    );
    if (items.length > 0) {
      await batchWriteAll(
        items.map((item) => ({
          DeleteRequest: { Key: { PK: item.PK, SK: item.SK } },
        })),
      );
    }
  },

  async consumeRateLimit(params: {
    scope: string;
    identifier: string;
    limit: number;
    windowMs: number;
  }): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const key = rateLimitKey(params.scope, params.identifier);
    const now = Date.now();
    const existing = (await getRawItem(key, true)) as RateLimitRaw | null;

    if (!existing || existing.resetAt <= now) {
      const resetAt = now + params.windowMs;
      await putItem({
        ...rateLimitKeys(params.scope, params.identifier),
        count: 1,
        windowStart: now,
        resetAt,
        ttl: Math.ceil(resetAt / 1000) + 60,
      });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= params.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }

    try {
      await updateItem({
        Key: key,
        UpdateExpression: "SET #c = #c + :one",
        ConditionExpression: "#c < :limit",
        ExpressionAttributeNames: { "#c": "count" },
        ExpressionAttributeValues: { ":one": 1, ":limit": params.limit },
      });
      return { allowed: true, retryAfterSeconds: 0 };
    } catch (error) {
      if (isConditionalFailure(error)) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }
      throw error;
    }
  },

  async clearRateLimit(scope: string, identifier: string): Promise<void> {
    try {
      await batchWriteAll([
        { DeleteRequest: { Key: rateLimitKey(scope, identifier) } },
      ]);
    } catch {
      // Non-critical cleanup
    }
  },
};
