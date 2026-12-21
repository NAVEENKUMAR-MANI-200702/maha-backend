import { collection, withTransaction } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { User } from "../models/domain";
import { one } from "./mongoRepository";

const conflict = () => new AppError("These accounts cannot be linked automatically. Sign in to the existing account.", 409, "ACCOUNT_LINK_CONFLICT");

export const accountLinkRepository = {
  async link(params: {
    googleUid: string;
    targetUid: string;
    phoneNumber: string;
    passwordHash: string;
    googleEmail: string;
    challengeId: string;
    nowMs: number;
  }) {
    await withTransaction(async session => {
      const source = await one<User>("users", { uid: params.googleUid }, session);
      const target = await one<User>("users", { uid: params.targetUid }, session);
      if (!source || !target || source.role !== "user" || target.role !== "user" ||
          source.isBlocked || target.isBlocked || source.linkedToUid || target.linkedToUid ||
          !source.authProviders?.includes("google") || source.profileCompleted || source.phoneVerified ||
          source.passwordHash || source.address || target.passwordHash !== params.passwordHash ||
          target.phoneNumber !== params.phoneNumber || !target.phoneVerified) throw conflict();

      // The original phone customer owns all history. Preserve it without moving records.
      // A second established customer record requires an explicit data-reconciliation flow.
      for (const name of ["orders", "payments", "addresses"]) {
        if (await (await collection(name)).findOne({ userId: params.googleUid }, { session, projection: { _id: 1 } })) throw conflict();
      }
      if (!await (await collection("phoneOwners")).findOne({ phoneNumber: params.phoneNumber, uid: params.targetUid, verified: true }, { session })) throw conflict();

      const consumed = await (await collection("otpChallenges")).updateOne({
        purpose: "link_phone", phoneNumber: params.phoneNumber,
        uid: params.googleUid, targetUid: params.targetUid, challengeId: params.challengeId,
        consumedAt: null, expiresAt: { $gt: params.nowMs }, attempts: { $lt: 5 },
      }, { $set: { consumedAt: new Date(params.nowMs).toISOString() } }, { session });
      if (!consumed.matchedCount) throw new AppError("This linking code is expired or has already been used. Request another OTP.", 400, "OTP_ALREADY_USED");

      const now = new Date(params.nowMs).toISOString();
      const linked = await (await collection("users")).updateOne({ uid: params.googleUid, linkedToUid: { $exists: false } }, {
        $set: { linkedToUid: params.targetUid, updatedAt: now },
      }, { session });
      if (!linked.matchedCount) throw conflict();
      await (await collection("users")).updateOne({ uid: params.targetUid, passwordHash: params.passwordHash }, {
        $addToSet: { authProviders: "google" },
        $set: {
          updatedAt: now,
          ...(!target.email ? { email: params.googleEmail } : {}),
          ...(source.notificationToken ? { notificationToken: source.notificationToken } : {}),
        },
      }, { session });
      await (await collection("refreshSessions")).deleteMany({ uid: params.googleUid }, { session });
    });
  },
};
