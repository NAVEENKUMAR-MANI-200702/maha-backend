import { deleteFirebaseAuthUser } from "../config/firebaseAdmin";
import { AppError } from "../middleware/errorHandler";
import {
  AuthProvider,
  PublicUser,
  User,
  UserAddressProfile,
  UserRole,
} from "../models/domain";
import { userRepository } from "../repositories/userRepository";
import { tryNormalizePhoneToE164 } from "../utils/phone";

export const userService = {
  async bootstrapOrGetMe(params: {
    uid: string;
    email: string;
    name: string;
    phoneNumber: string;
    photoURL: string;
    version?: string;
    notificationToken?: string;
    provider?: AuthProvider;
  }): Promise<PublicUser> {
    const existing = await userRepository.getUserWithAddresses(params.uid);
    if (existing) {
      // Preserve existing customer fields cleanly during login (do not overwrite
      // user-entered name, verified phone, profile image, or address).
      const updates: Partial<User> = {};
      if (params.version && params.version !== existing.Version) {
        updates.Version = params.version;
      }
      if (
        params.notificationToken !== undefined &&
        params.notificationToken !== "" &&
        params.notificationToken !== existing.notificationToken
      ) {
        updates.notificationToken = params.notificationToken;
      }
      if (
        params.provider &&
        !(existing.authProviders ?? []).includes(params.provider)
      ) {
        updates.authProviders = [
          ...(existing.authProviders ?? []),
          params.provider,
        ];
      }
      if (Object.keys(updates).length > 0) {
        const updated = await userRepository.updateUserFields(params.uid, updates);
        return {
          ...(updated ?? existing),
          addresses: existing.addresses ?? [],
        };
      }
      return existing;
    }

    const provider: AuthProvider = params.provider ?? "google";
    // Google/Apple phone hints are never treated as verified until OTP-confirmed.
    const hintPhone =
      provider === "phone"
        ? tryNormalizePhoneToE164(params.phoneNumber) ?? ""
        : "";

    const newUser: User = {
      id: params.uid,
      uid: params.uid,
      name: params.name || "",
      fullName: params.name || "",
      email: params.email || "",
      phoneNumber: hintPhone,
      phoneVerified: false,
      phoneVerifiedAt: null,
      authProviders: [provider],
      passwordHash: null,
      photoURL: params.photoURL || "",
      profileImage: params.photoURL || "",
      address: null,
      profileCompleted: false,
      notificationToken: params.notificationToken || "",
      role: "user",
      isBlocked: false,
      notificationsEnabled: true,
      Version: params.version,
      createdAt: new Date().toISOString(),
    };

    try {
      const created = await userRepository.createUser(newUser);
      return { ...created, addresses: [] };
    } catch {
      const retry = await userRepository.getUserWithAddresses(params.uid);
      if (retry) return retry;
      throw new AppError(
        "Failed to create user profile",
        500,
        "USER_CREATE_FAILED",
      );
    }
  },

  async getMe(uid: string): Promise<PublicUser> {
    const user = await userRepository.getUserWithAddresses(uid);
    if (!user) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return user;
  },

  async getUserById(uid: string): Promise<PublicUser> {
    const user = await userRepository.getUserWithAddresses(uid);
    if (!user) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return user;
  },

  async listAllUsers(includeAddresses = false): Promise<PublicUser[]> {
    const users = await userRepository.listAllUsers();
    if (!includeAddresses) return users;

    return Promise.all(
      users.map(async (u) => {
        const addresses = await userRepository.getAddresses(u.uid);
        return { ...u, addresses };
      }),
    );
  },

  async updateMe(
    uid: string,
    updates: Partial<
      Pick<
        User,
        | "name"
        | "fullName"
        | "photoURL"
        | "profileImage"
        | "notificationToken"
        | "notificationsEnabled"
        | "Version"
      >
    >,
  ): Promise<PublicUser> {
    const normalizedUpdates: Partial<User> = { ...updates };
    if (updates.fullName !== undefined && updates.name === undefined) {
      normalizedUpdates.name = updates.fullName;
    } else if (updates.name !== undefined && updates.fullName === undefined) {
      normalizedUpdates.fullName = updates.name;
    }
    if (updates.profileImage !== undefined && updates.photoURL === undefined) {
      normalizedUpdates.photoURL = updates.profileImage;
    } else if (updates.photoURL !== undefined && updates.profileImage === undefined) {
      normalizedUpdates.profileImage = updates.photoURL;
    }

    const updated = await userRepository.updateUserFields(uid, normalizedUpdates);
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    const addresses = await userRepository.getAddresses(uid);
    return { ...updated, addresses };
  },

  async completeOrUpdateProfile(
    uid: string,
    input: {
      fullName: string;
      profileImage?: string;
      address: UserAddressProfile;
    },
  ): Promise<PublicUser> {
    const existing = await userRepository.getUserWithAddresses(uid);
    if (!existing) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    if (!existing.phoneVerified) {
      throw new AppError(
        "Please verify your mobile number with OTP before completing your profile.",
        403,
        "PHONE_VERIFICATION_REQUIRED",
      );
    }

    const cleanName = input.fullName.trim();
    const nextPhoto =
      input.profileImage !== undefined
        ? input.profileImage.trim()
        : existing.profileImage || existing.photoURL || "";

    const normalizedAddress: UserAddressProfile = {
      houseNumber: input.address.houseNumber.trim(),
      street: input.address.street.trim(),
      locality: input.address.locality.trim(),
      city: input.address.city.trim(),
      district: input.address.district.trim(),
      state: input.address.state.trim(),
      postalCode: input.address.postalCode.trim(),
      country: input.address.country.trim() || "India",
    };

    const updated = await userRepository.updateUserFields(uid, {
      name: cleanName,
      fullName: cleanName,
      photoURL: nextPhoto,
      profileImage: nextPhoto,
      address: normalizedAddress,
      profileCompleted: true,
    });

    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    return { ...updated, addresses: existing.addresses ?? [] };
  },

  async updateUserRole(uid: string, role: UserRole): Promise<PublicUser> {
    const updated = await userRepository.updateUserFields(uid, { role });
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return updated;
  },

  async blockUser(uid: string, block: boolean): Promise<PublicUser> {
    const updated = await userRepository.updateUserFields(uid, {
      isBlocked: block,
    });
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return updated;
  },

  async deleteAccount(uid: string): Promise<void> {
    await userRepository.deleteUserAndRelatedItems(uid);
    try {
      await deleteFirebaseAuthUser(uid);
    } catch (error) {
      console.warn(`Could not delete Firebase Auth user ${uid}:`, error);
    }
  },
};
