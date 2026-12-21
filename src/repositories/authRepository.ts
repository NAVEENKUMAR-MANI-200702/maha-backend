import { ClientSession } from "mongodb";
import { collection, withTransaction } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { AuthProvider, User, PhoneIndexRecord, OtpPurpose, OtpChallengeRecord, OtpProofRecord, OtpDeliveryStatus, RefreshSessionRecord, WhatsappMessageStatusRecord } from "../models/domain";
import { one, clean, save, expiring, isDuplicate } from "./mongoRepository";
async function consume(purpose: OtpPurpose, phoneNumber: string, nowIso: string, session: ClientSession, extra: Record<string, unknown> = {}) {
    const result = await (await collection("otpChallenges")).updateOne({ purpose, phoneNumber, consumedAt: null, ...extra }, { $set: { consumedAt: nowIso } }, { session });
    if (!result.matchedCount)
        throw new AppError("This verification code is expired or has already been used.", 400, "OTP_ALREADY_USED");
}
async function consumeProof(tokenHash: string, purpose: OtpPurpose, phoneNumber: string, now: number, nowIso: string, session: ClientSession) {
    const result = await (await collection("otpProofs")).updateOne({ tokenHash, purpose, phoneNumber, consumedAt: null, expiresAt: { $gt: now } }, { $set: { consumedAt: nowIso } }, { session });
    if (!result.matchedCount)
        throw new AppError("Your verification session has expired. Please verify again.", 400, "INVALID_OR_EXPIRED_VERIFICATION");
}
async function claim(uid: string, phoneNumber: string, staleUid: string | null | undefined, nowIso: string, session: ClientSession) {
    const owners = await collection("phoneOwners");
    const current = await owners.findOne({ phoneNumber }, { session });
    if (current && current.verified && current.uid !== uid && current.uid !== staleUid)
        throw new AppError("This mobile number is already registered.", 409, "PHONE_ALREADY_IN_USE");
    const value = { uid, phoneNumber, verified: true, createdAt: current?.createdAt ?? nowIso, updatedAt: nowIso };
    if (current)
        await owners.replaceOne({ phoneNumber, uid: current.uid }, value, { session });
    else
        await owners.insertOne(value, { session });
}
export const authRepository = {
    async getInternalUserById(uid: string): Promise<User | null> {
        return one<User>("users", { uid });
    },
    async getPhoneOwner(phoneNumber: string): Promise<PhoneIndexRecord | null> {
        return one<PhoneIndexRecord>("phoneOwners", { phoneNumber });
    },
    async getOtpChallenge(purpose: OtpPurpose, phoneNumber: string): Promise<OtpChallengeRecord | null> {
        return one<OtpChallengeRecord>("otpChallenges", { purpose, phoneNumber });
    },
    async saveOtpChallenge(record: OtpChallengeRecord): Promise<void> {
        await withTransaction(async (session) => {
            await save("otpChallenges", { purpose: record.purpose, phoneNumber: record.phoneNumber }, expiring(record), session);
            if (record.channel === "whatsapp" && record.messageId && record.challengeId) {
                await save("whatsappMessages", { messageId: record.messageId }, expiring({
                    messageId: record.messageId, purpose: record.purpose, phoneNumber: record.phoneNumber, challengeId: record.challengeId,
                    status: record.deliveryStatus ?? "accepted", errorCode: record.deliveryErrorCode ?? null, ttl: record.ttl,
                    updatedAt: record.createdAt ?? new Date().toISOString()
                }), session);
            }
        });
    },
    async incrementOtpAttempts(params: {
        purpose: OtpPurpose;
        phoneNumber: string;
        challengeId?: string | null;
        maxAttempts: number;
        nowMs: number;
    }): Promise<number> {
        const updated = await (await collection("otpChallenges")).findOneAndUpdate({
            purpose: params.purpose, phoneNumber: params.phoneNumber, consumedAt: null, expiresAt: { $gt: params.nowMs }, attempts: { $lt: params.maxAttempts },
            ...(params.challengeId ? { challengeId: params.challengeId } : {}),
        }, { $inc: { attempts: 1 } }, { returnDocument: "after" });
        if (!updated)
            throw new AppError("Maximum OTP verification attempts exceeded. Please request a new code.", 429, "OTP_MAX_ATTEMPTS", { remainingAttempts: 0 });
        return Number(updated.attempts);
    },
    async updateDeliveryStatusByMessageId(params: {
        messageId: string;
        status: OtpDeliveryStatus;
        errorCode?: string | null;
        updatedAt: string;
    }): Promise<{
        updated: boolean;
    }> {
        return withTransaction(async (session) => {
            const record = await one<WhatsappMessageStatusRecord>("whatsappMessages", { messageId: params.messageId }, session);
            if (!record)
                return { updated: false };
            await (await collection("whatsappMessages")).updateOne({ messageId: params.messageId }, { $set: { status: params.status, errorCode: params.errorCode ?? null, updatedAt: params.updatedAt } }, { session });
            await (await collection("otpChallenges")).updateOne({ purpose: record.purpose, phoneNumber: record.phoneNumber, challengeId: record.challengeId }, { $set: { deliveryStatus: params.status, deliveryErrorCode: params.errorCode ?? null, deliveryUpdatedAt: params.updatedAt } }, { session });
            return { updated: true };
        });
    },
    async consumeOtpAndCreateProof(params: {
        challengeId?: string;
        maxAttempts: number;
        nowMs: number;
        purpose: OtpPurpose;
        phoneNumber: string;
        uid?: string | null;
        proofTokenHash: string;
        proofExpiresAt: number;
        proofTtl: number;
        nowIso: string;
    }): Promise<void> {
        await withTransaction(async (session) => {
            await consume(params.purpose, params.phoneNumber, params.nowIso, session, { expiresAt: { $gt: params.nowMs }, attempts: { $lt: params.maxAttempts }, challengeId: params.challengeId ?? { $exists: false } });
            await (await collection("otpProofs")).insertOne(expiring({ tokenHash: params.proofTokenHash, purpose: params.purpose, phoneNumber: params.phoneNumber, uid: params.uid ?? null, expiresAt: params.proofExpiresAt, ttl: params.proofTtl, consumedAt: null }), { session });
        });
    },
    async consumeOtpOnly(params: {
        challengeId?: string;
        purpose: OtpPurpose;
        phoneNumber: string;
        nowIso: string;
    }): Promise<void> {
        await withTransaction(session => consume(params.purpose, params.phoneNumber, params.nowIso, session, { expiresAt: { $gt: Date.now() }, ...(params.challengeId ? { challengeId: params.challengeId } : {}) }));
    },
    async createPhoneUserTransaction(params: {
        user: User;
        proofTokenHash: string;
        staleOwnerUid?: string | null;
        nowMs: number;
        nowIso: string;
    }): Promise<void> {
        try {
            await withTransaction(async (session) => {
                await consumeProof(params.proofTokenHash, "signup", params.user.phoneNumber, params.nowMs, params.nowIso, session);
                await claim(params.user.uid, params.user.phoneNumber, params.staleOwnerUid, params.nowIso, session);
                await (await collection("users")).insertOne({ ...params.user }, { session });
            });
        }
        catch (error) {
            if (isDuplicate(error))
                throw new AppError("This mobile number is already registered. Please log in instead.", 409, "PHONE_ALREADY_REGISTERED");
            throw error;
        }
    },
    async verifySignupOtpAndCreateUserTransaction(params: {
        user: User;
        challengeId?: string | null;
        staleOwnerUid?: string | null;
        maxAttempts: number;
        nowMs: number;
        nowIso: string;
    }): Promise<void> {
        try {
            await withTransaction(async (session) => {
                await consume("signup", params.user.phoneNumber, params.nowIso, session, { expiresAt: { $gt: params.nowMs }, attempts: { $lt: params.maxAttempts }, ...(params.challengeId ? { challengeId: params.challengeId } : {}) });
                await claim(params.user.uid, params.user.phoneNumber, params.staleOwnerUid, params.nowIso, session);
                await (await collection("users")).insertOne({ ...params.user }, { session });
            });
        }
        catch (error) {
            if (isDuplicate(error))
                throw new AppError("This mobile number is already registered. Please log in instead.", 409, "PHONE_ALREADY_REGISTERED");
            throw error;
        }
    },
    async claimVerifiedPhoneTransaction(params: {
        uid: string;
        phoneNumber: string;
        previousPhoneNumber?: string;
        staleOwnerUid?: string | null;
        authProviders: AuthProvider[];
        passwordHash?: string;
        nowIso: string;
    }): Promise<void> {
        await withTransaction(async (session) => {
            await claim(params.uid, params.phoneNumber, params.staleOwnerUid, params.nowIso, session);
            const result = await (await collection("users")).updateOne({ uid: params.uid }, { $set: { phoneNumber: params.phoneNumber, phoneVerified: true, phoneVerifiedAt: params.nowIso, authProviders: params.authProviders, updatedAt: params.nowIso, ...(params.passwordHash ? { passwordHash: params.passwordHash } : {}) } }, { session });
            if (!result.matchedCount)
                throw new AppError("User not found", 404, "USER_NOT_FOUND");
            if (params.previousPhoneNumber && params.previousPhoneNumber !== params.phoneNumber)
                await (await collection("phoneOwners")).deleteOne({ phoneNumber: params.previousPhoneNumber, uid: params.uid }, { session });
        });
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
        await withTransaction(async (session) => {
            await consumeProof(params.proofTokenHash, "forgot_password", params.phoneNumber, params.nowMs, params.nowIso, session);
            const result = await (await collection("users")).updateOne({ uid: params.uid, phoneNumber: params.phoneNumber, phoneVerified: true }, { $set: { passwordHash: params.passwordHash, authProviders: params.authProviders, updatedAt: params.nowIso } }, { session });
            if (!result.matchedCount)
                throw new AppError("No verified account found for this mobile number.", 404, "ACCOUNT_NOT_FOUND");
        });
    },
    async setUserPassword(params: {
        uid: string;
        passwordHash: string;
        authProviders: AuthProvider[];
        nowIso: string;
    }): Promise<void> {
        const result = await (await collection("users")).updateOne({ uid: params.uid, phoneVerified: true }, { $set: { passwordHash: params.passwordHash, authProviders: params.authProviders, updatedAt: params.nowIso } });
        if (!result.matchedCount)
            throw new AppError("Verify your mobile number before setting a password.", 403, "PHONE_VERIFICATION_REQUIRED");
    },
    async saveRefreshSession(record: RefreshSessionRecord): Promise<void> {
        await (await collection("refreshSessions")).insertOne(expiring(record));
    },
    async getRefreshSession(uid: string, tokenHash: string): Promise<RefreshSessionRecord | null> {
        return one<RefreshSessionRecord>("refreshSessions", { uid, tokenHash });
    },
    async revokeRefreshSession(uid: string, tokenHash: string): Promise<void> {
        await (await collection("refreshSessions")).updateOne({ uid, tokenHash }, { $set: { revokedAt: new Date().toISOString() } });
    },
    async revokeAllRefreshSessions(uid: string): Promise<void> {
        await (await collection("refreshSessions")).deleteMany({ uid });
    },
    async consumeRateLimit(params: {
        scope: string;
        identifier: string;
        limit: number;
        windowMs: number;
    }): Promise<{
        allowed: boolean;
        retryAfterSeconds: number;
    }> {
        const key = { scope: params.scope, identifier: params.identifier };
        const limits = await collection("rateLimits");
        for (let attempt = 0; attempt < 6; attempt++) {
            const now = Date.now();
            const current = await limits.findOne(key);
            if (!current || current.resetAt <= now) {
                const value = { ...key, count: 1, windowStart: now, resetAt: now + params.windowMs, ttl: Math.ceil((now + params.windowMs) / 1000) + 60 };
                try {
                    if (!current)
                        await limits.insertOne(expiring(value));
                    else if (!(await limits.replaceOne({ ...key, resetAt: current.resetAt }, expiring(value))).matchedCount)
                        continue;
                    return { allowed: true, retryAfterSeconds: 0 };
                }
                catch (error) {
                    if (isDuplicate(error))
                        continue;
                    throw error;
                }
            }
            const result = await limits.updateOne({ ...key, resetAt: current.resetAt, count: { $lt: params.limit } }, { $inc: { count: 1 } });
            if (result.matchedCount)
                return { allowed: true, retryAfterSeconds: 0 };
            return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
        }
        return { allowed: false, retryAfterSeconds: 1 };
    },
    async clearRateLimit(scope: string, identifier: string): Promise<void> {
        await (await collection("rateLimits")).deleteOne({ scope, identifier });
    }
};
