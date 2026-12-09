import { deleteFirebaseAuthUser } from "../config/firebaseAdmin";
import { AppError } from "../middleware/errorHandler";
import { User, UserRole } from "../models/domain";
import { userRepository } from "../repositories/userRepository";

export const userService = {
  async bootstrapOrGetMe(params: {
    uid: string;
    email: string;
    name: string;
    phoneNumber: string;
    photoURL: string;
    version?: string;
    notificationToken?: string;
  }): Promise<User> {
    const existing = await userRepository.getUserWithAddresses(params.uid);
    if (existing) {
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
      if (Object.keys(updates).length > 0) {
        const updated = await userRepository.updateUserFields(params.uid, updates);
        return {
          ...(updated ?? existing),
          addresses: existing.addresses ?? [],
        };
      }
      return existing;
    }

    const newUser: User = {
      id: params.uid,
      uid: params.uid,
      name: params.name || "",
      email: params.email || "",
      phoneNumber: params.phoneNumber || "",
      photoURL: params.photoURL || "",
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
      throw new AppError("Failed to create user profile", 500, "USER_CREATE_FAILED");
    }
  },

  async getMe(uid: string): Promise<User> {
    const user = await userRepository.getUserWithAddresses(uid);
    if (!user) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return user;
  },

  async getUserById(uid: string): Promise<User> {
    const user = await userRepository.getUserWithAddresses(uid);
    if (!user) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return user;
  },

  async listAllUsers(includeAddresses = false): Promise<User[]> {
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
        | "phoneNumber"
        | "notificationToken"
        | "notificationsEnabled"
        | "Version"
      >
    >,
  ): Promise<User> {
    const updated = await userRepository.updateUserFields(uid, updates);
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    const addresses = await userRepository.getAddresses(uid);
    return { ...updated, addresses };
  },

  async updateUserRole(uid: string, role: UserRole): Promise<User> {
    const updated = await userRepository.updateUserFields(uid, { role });
    if (!updated) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    return updated;
  },

  async blockUser(uid: string, block: boolean): Promise<User> {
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
