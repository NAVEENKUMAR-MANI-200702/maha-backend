import { Address, ChangeRecord, Order, PublicUser, sanitizeUser, User } from "../models/domain";
import { collection, withTransaction } from "../config/mongodb";
import { clean, one, many, required } from "./mongoRepository";
import { AppError } from "../middleware/errorHandler";
import { deliveryRepository } from "./deliveryRepository";
import { replaceOrder } from "./orderRepository";
import { mediaService } from "../services/mediaService";
async function toPublicUser(raw: User): Promise<PublicUser> {
    const { addressVersion, ...profile } = raw as User & {
        addressVersion?: number;
    };
    const pub = sanitizeUser(profile);
    if (raw.profileImageKey && mediaService.isEnabled()) {
        const url = await mediaService.signAvatarUrl(raw.profileImageKey);
        if (url) {
            pub.photoURL = url;
            pub.profileImage = url;
        }
    }
    return pub;
}
export const userRepository = {
    async resolveAccountUid(uid: string): Promise<string> {
        const identity = await one<User>("users", { uid });
        if (!identity?.linkedToUid) return uid;
        const target = await one<User>("users", { uid: identity.linkedToUid });
        if (!target || target.linkedToUid) throw new Error("Linked customer record is unavailable");
        return target.uid;
    },
    async getRawProfileById(uid: string): Promise<User | null> {
        return one<User>("users", { uid });
    },
    async getProfileById(uid: string): Promise<PublicUser | null> {
        const raw = await this.getRawProfileById(uid);
        return raw ? toPublicUser(raw) : null;
    },
    async getUserWithAddresses(uid: string): Promise<PublicUser | null> {
        const [profile, addresses] = await Promise.all([this.getProfileById(uid), this.getAddresses(uid)]);
        return profile ? { ...profile, addresses } : null;
    },
    async getAddresses(uid: string): Promise<Address[]> {
        return many<Address>("addresses", { userId: uid }, { id: 1 });
    },
    async getAddressesByUserIds(uids: string[]): Promise<(Address & { userId: string })[]> {
        const unique = [...new Set(uids.filter(Boolean))];
        if (!unique.length) return [];
        return many("addresses", { userId: { $in: unique } }, { userId: 1, id: 1 });
    },
    async getAddressById(uid: string, addressId: string): Promise<Address | null> {
        return one<Address>("addresses", { userId: uid, id: addressId });
    },
    async listPendingAddresses(): Promise<(Address & { userId: string })[]> {
        return many("addresses", { $or: [{ isApproved: "pending" }, { isApproved: { $exists: false } }] }, { createdAt: 1, id: 1 });
    },
    async listAllUsers(): Promise<PublicUser[]> {
        return Promise.all((await many<User>("users", { linkedToUid: { $exists: false } }, { createdAt: 1, uid: 1 })).map(toPublicUser));
    },
    async listAdmins(): Promise<PublicUser[]> {
        return Promise.all((await many<User>("users", { role: "admin" }, { uid: 1 })).map(toPublicUser));
    },
    async listDeliveryAgents(): Promise<PublicUser[]> {
        return Promise.all((await many<User>("users", { role: "delivery-agent" }, { uid: 1 })).map(toPublicUser));
    },
    async createUser(user: User): Promise<PublicUser> {
        const record = { ...user, id: user.uid, fullName: user.fullName ?? user.name ?? "", name: user.name || user.fullName || "", profileImage: user.profileImage ?? user.photoURL ?? "", photoURL: user.photoURL || user.profileImage || "", phoneVerified: user.phoneVerified === true, profileCompleted: user.profileCompleted === true, createdAt: user.createdAt ?? new Date().toISOString() };
        await (await collection("users")).insertOne(record);
        return toPublicUser(record);
    },
    async updateUserFields(uid: string, updates: Partial<Pick<User, "name" | "fullName" | "email" | "phoneNumber" | "phoneVerified" | "phoneVerifiedAt" | "authProviders" | "photoURL" | "profileImage" | "profileImageKey" | "address" | "profileCompleted" | "notificationToken" | "notificationsEnabled" | "Version" | "isBlocked" | "role">>): Promise<PublicUser | null> {
        const patch = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
        const updated = clean<User>(await (await collection("users")).findOneAndUpdate({ uid }, { $set: { ...patch, updatedAt: new Date().toISOString() } }, { returnDocument: "after" }));
        return updated ? toPublicUser(updated) : null;
    },
    async deleteUserAndRelatedItems(uid: string): Promise<void> {
        const profile = await this.getRawProfileById(uid);
        await withTransaction(async (session) => {
            await (await collection("users")).deleteMany({ $or: [{ uid }, { linkedToUid: uid }] }, { session });
            for (const name of ["addresses", "notifications"])
                await (await collection(name)).deleteMany({ userId: uid }, { session });
            await (await collection("refreshSessions")).deleteMany({ uid }, { session });
            await (await collection("phoneOwners")).deleteMany({ uid }, { session });
        });
        if (profile?.profileImageKey)
            await mediaService.deleteAvatarImage(profile.profileImageKey);
    },
    async saveAddress(uid: string, address: Address, unsetOtherDefaults: Address[] = [], edit?: { previous: Address; orders: { before: Order; after: Order; change?: ChangeRecord; paymentAmount?: number }[] }): Promise<Address> {
        await withTransaction(async (session) => {
            required(await (await collection("users")).updateOne({ uid }, { $inc: { addressVersion: 1 } }, { session }));
            const addresses = await collection("addresses");
            if (!edit && address.locationKey) {
                const duplicate = await addresses.findOne({ userId: uid, locationKey: address.locationKey }, { session });
                if (duplicate) {
                    if (address.isDefault) {
                        await addresses.updateMany({ userId: uid, id: { $ne: duplicate.id } }, { $set: { isDefault: false } }, { session });
                        await addresses.updateOne({ userId: uid, id: duplicate.id }, { $set: { isDefault: true } }, { session });
                    }
                    return;
                }
            }
            if (unsetOtherDefaults.length || address.isDefault)
                await addresses.updateMany({ userId: uid }, { $set: { isDefault: false } }, { session });
            const result = await addresses.replaceOne({
                userId: uid, id: address.id,
                ...(edit ? {
                    updatedAt: edit.previous.updatedAt ?? null,
                    subscriptionUseVersion: edit.previous.subscriptionUseVersion ?? { $exists: false },
                } : {}),
            }, { ...address, userId: uid }, { session, upsert: !edit });
            if (edit && !result.matchedCount)
                throw new AppError("The delivery address changed. Refresh and try again.", 409, "ADDRESS_CHANGED");
            for (const { before, after, change, paymentAmount } of edit?.orders ?? []) {
                await replaceOrder(after, session);
                if (paymentAmount !== undefined && after.paymentId && !after.billingFromDeliveries && !after.paymentDetails?.success) {
                    await (await collection("payments")).updateOne(
                        { id: after.paymentId, success: { $ne: true } },
                        { $set: { amount: paymentAmount } },
                        { session },
                    );
                }
                await deliveryRepository.writeScheduleRows(deliveryRepository.buildScheduleRowWrites(before, after), session);
                if (change) await (await collection("orderChanges")).insertOne({ ...change }, { session });
            }
        });
        return address;
    },
    async deleteAddress(uid: string, addressId: string, nextDefaultId: string | null, remainingAddresses: Address[]): Promise<void> {
        await withTransaction(async (session) => {
            required(await (await collection("users")).updateOne({ uid }, { $inc: { addressVersion: 1 } }, { session }));
            await (await collection("addresses")).deleteOne({ userId: uid, id: addressId }, { session });
            await (await collection("addresses")).updateMany({ userId: uid }, { $set: { isDefault: false } }, { session });
            if (nextDefaultId)
                await (await collection("addresses")).updateOne({ userId: uid, id: nextDefaultId }, { $set: { isDefault: true } }, { session });
        });
    },
    async setDefaultAddress(uid: string, addressId: string, addresses: Address[]): Promise<void> {
        await withTransaction(async (session) => {
            required(await (await collection("users")).updateOne({ uid }, { $inc: { addressVersion: 1 } }, { session }));
            required(await (await collection("addresses")).updateOne({ userId: uid, id: addressId }, { $set: { isDefault: true } }, { session }));
            await (await collection("addresses")).updateMany({ userId: uid, id: { $ne: addressId } }, { $set: { isDefault: false } }, { session });
        });
    }
};
