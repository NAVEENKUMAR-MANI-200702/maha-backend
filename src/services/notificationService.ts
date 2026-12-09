import { randomUUID } from "node:crypto";
import { NotificationItem } from "../models/domain";
import { notificationRepository } from "../repositories/notificationRepository";
import { userRepository } from "../repositories/userRepository";

export async function sendExpoNotification(
  expoPushToken: string | undefined | null,
  data: { title?: string; body?: string },
): Promise<boolean> {
  if (!expoPushToken) return false;

  try {
    const message = {
      to: expoPushToken,
      sound: "default",
      priority: "high",
      channelId: "default",
      title: data.title ?? "From Mahaas",
      body: data.body ?? "Checkout the new deals!",
      data: { customData: "optional" },
    };

    const response = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Accept-encoding": "gzip, deflate",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(message),
    });

    if (!response.ok) {
      console.warn(`Expo push failed with HTTP ${response.status}`);
      return false;
    }

    return true;
  } catch (error) {
    console.warn("Expo push error:", error);
    return false;
  }
}

export const notificationService = {
  async listForUser(uid: string): Promise<NotificationItem[]> {
    return notificationRepository.listByUser(uid);
  },

  async getUnreadCount(uid: string): Promise<number> {
    return notificationRepository.countUnread(uid);
  },

  async markAllRead(uid: string): Promise<{ updatedCount: number }> {
    const updatedCount = await notificationRepository.markAllRead(uid);
    return { updatedCount };
  },

  async notifyUser(params: {
    userId: string;
    userToken?: string | null;
    title: string;
    body: string;
    type: string;
    orderId?: string;
    addressId?: string;
    orderIds?: string[];
    persistInApp?: boolean;
  }): Promise<{ pushSent: boolean }> {
    if (params.persistInApp !== false) {
      const notification: NotificationItem = {
        id: randomUUID(),
        userId: params.userId,
        title: params.title,
        body: params.body,
        type: params.type,
        ...(params.orderId ? { orderId: params.orderId } : {}),
        ...(params.addressId ? { addressId: params.addressId } : {}),
        ...(params.orderIds ? { orderIds: params.orderIds } : {}),
        read: false,
        createdAt: new Date().toISOString(),
      };
      await notificationRepository.create(notification);
    }

    const pushSent = await sendExpoNotification(params.userToken, {
      title: params.title,
      body: params.body,
    });

    return { pushSent };
  },

  async notifyAdmins(params: {
    title: string;
    body: string;
    type: string;
    orderId?: string;
  }): Promise<void> {
    const admins = await userRepository.listAdmins();
    if (admins.length === 0) return;

    const now = new Date().toISOString();
    const notifications: NotificationItem[] = admins.map((admin) => ({
      id: randomUUID(),
      userId: admin.uid,
      title: params.title,
      body: params.body,
      type: params.type,
      ...(params.orderId ? { orderId: params.orderId } : {}),
      read: false,
      createdAt: now,
    }));

    await notificationRepository.createMany(notifications);

    const enabledTokens = admins
      .filter((admin) => admin.notificationsEnabled !== false && admin.notificationToken)
      .map((admin) => admin.notificationToken);

    await Promise.allSettled(
      enabledTokens.map((token) =>
        sendExpoNotification(token, {
          title: params.title,
          body: params.body,
        }),
      ),
    );
  },
};
