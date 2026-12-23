import { deleteFirebaseAuthUser } from "../config/firebaseAdmin";
import { AppError } from "../middleware/errorHandler";
import {
  AuthProvider,
  PublicUser,
  needsPhonePassword,
  User,
  UserAddressProfile,
  UserRole,
} from "../models/domain";
import { userRepository } from "../repositories/userRepository";
import { mediaService } from "./mediaService";

async function resolveProfileImageUpdates(
  uid: string,
  existingRaw: User | null,
  incomingImage: string | undefined,
): Promise<Partial<Pick<User, "photoURL" | "profileImage" | "profileImageKey">>> {
  if (incomingImage === undefined) {
    return {};
  }
  const trimmed = incomingImage.trim();
  const previousKey = existingRaw?.profileImageKey ?? null;

  if (trimmed === "") {
    if (previousKey) {
      await mediaService.deleteAvatarImage(previousKey);
    }
    return { photoURL: "", profileImage: "", profileImageKey: null };
  }

  if (trimmed.startsWith("data:image/")) {
    if (mediaService.isEnabled()) {
      const uploaded = await mediaService.uploadAvatarImage({
        uid,
        imageDataUri: trimmed,
        previousKey,
      });
      return { photoURL: "", profileImage: "", profileImageKey: uploaded.key };
    }
    return { photoURL: trimmed, profileImage: trimmed, profileImageKey: null };
  }

  if (previousKey && mediaService.isSignedUrlForKey(trimmed, previousKey)) {
    return {};
  }

  if (previousKey) {
    await mediaService.deleteAvatarImage(previousKey);
  }
  return { photoURL: trimmed, profileImage: trimmed, profileImageKey: null };
}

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
    if (provider === "phone" || params.uid.startsWith("phone_")) {
      throw new AppError("User account not found", 404, "USER_NOT_FOUND");
    }

    // Google/Apple phone hints are never treated as verified until OTP-confirmed.
    const hintPhone = "";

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

    const incomingImage =
      updates.profileImage !== undefined ? updates.profileImage : updates.photoURL;
    if (incomingImage !== undefined) {
      const existingRaw = await userRepository.getRawProfileById(uid);
      if (!existingRaw) {
        throw new AppError("User not found", 404, "USER_NOT_FOUND");
      }
      const imageUpdates = await resolveProfileImageUpdates(
        uid,
        existingRaw,
        incomingImage,
      );
      delete normalizedUpdates.photoURL;
      delete normalizedUpdates.profileImage;
      Object.assign(normalizedUpdates, imageUpdates);
    }

    const updated = await userRepository.updateUserFields(uid, normalizedUpdates);
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    const addresses = await userRepository.getAddresses(uid);
    return { ...updated, addresses };
  },

  async uploadMyProfileImage(
    uid: string,
    imageDataUri: string,
  ): Promise<PublicUser> {
    const existingRaw = await userRepository.getRawProfileById(uid);
    if (!existingRaw) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const imageUpdates = await resolveProfileImageUpdates(
      uid,
      existingRaw,
      imageDataUri,
    );
    const updated = await userRepository.updateUserFields(uid, imageUpdates);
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
      address?: UserAddressProfile;
    },
  ): Promise<PublicUser> {
    const [existing, existingRaw] = await Promise.all([
      userRepository.getUserWithAddresses(uid),
      userRepository.getRawProfileById(uid),
    ]);
    if (!existing) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    if (!existing.phoneVerified || !existing.phoneNumber) {
      throw new AppError(
        "Please verify your mobile number with OTP before completing your profile.",
        403,
        "PHONE_VERIFICATION_REQUIRED",
      );
    }

    if (needsPhonePassword(existing)) {
      throw new AppError("Create a password before completing your profile.", 403, "PASSWORD_REQUIRED");
    }

    const cleanName = input.fullName.trim();
    const imageUpdates = await resolveProfileImageUpdates(
      uid,
      existingRaw,
      input.profileImage,
    );

    const normalizedAddress: UserAddressProfile | undefined = input.address
      ? {
          houseNumber: input.address.houseNumber.trim(),
          street: input.address.street.trim(),
          locality: input.address.locality.trim(),
          city: input.address.city.trim(),
          district: input.address.district.trim(),
          state: input.address.state.trim(),
          postalCode: input.address.postalCode.trim(),
          country: input.address.country.trim() || "India",
        }
      : undefined;

    const updated = await userRepository.updateUserFields(uid, {
      name: cleanName,
      fullName: cleanName,
      ...imageUpdates,
      ...(normalizedAddress ? { address: normalizedAddress } : {}),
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
