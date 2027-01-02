import { randomUUID } from "node:crypto";
import { NotificationItem } from "../models/domain";
import { notificationRepository } from "../repositories/notificationRepository";
import { userRepository } from "../repositories/userRepository";

/** Retry settings of the messages after a subscription change (plan v6 S6). Tests replace `sleep`. */
export const pushRuntime = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  /** Waits before the second and the third try. */
  retryDelaysMs: [300, 900],
  /** Limit of one try. */
  timeoutMs: 5000,
};

const retryable = (status: number) => status === 429 || status >= 500;

/**
 * Sends one push. With `retry` it tries up to two more times (after 300 and 900 ms), only on a
 * network error, 429 or 5xx, each try limited to 5 seconds. Without it: one try, as before.
 */
export async function sendExpoNotification(
  expoPushToken: string | undefined | null,
  /** `data` goes to the app with the push, so that it can load what changed. */
  data: { title?: string; body?: string; data?: Record<string, unknown> },
  options: { retry?: boolean } = {},
): Promise<boolean> {
  if (!expoPushToken) return false;

  const message = {
    to: expoPushToken,
    sound: "default",
    priority: "high",
    channelId: "default",
    title: data.title ?? "From Mahaas",
    body: data.body ?? "Checkout the new deals!",
    data: data.data ?? { customData: "optional" },
  };

  const tries = options.retry ? 1 + pushRuntime.retryDelaysMs.length : 1;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) await pushRuntime.sleep(pushRuntime.retryDelaysMs[attempt - 1]);
    const lastTry = attempt === tries - 1;
    try {
      const response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Accept-encoding": "gzip, deflate",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(message),
        ...(options.retry ? { signal: AbortSignal.timeout(pushRuntime.timeoutMs) } : {}),
      });

      if (response.ok) return true;
      console.warn(`Expo push failed with HTTP ${response.status}`);
      if (lastTry || !retryable(response.status)) return false;
    } catch (error) {
      console.warn("Expo push error:", error);
      if (lastTry) return false;
    }
  }
  return false;
}

export const notificationService = {
  async listForUser(uid: string): Promise<NotificationItem[]> {
    return notificationRepository.listByUser(uid);
  },

  async getUnreadCount(uid: string): Promise<number> {
    return notificationRepository.countUnread(uid);
  },

  async markRead(uid: string, notificationId: string): Promise<{ updated: boolean }> {
    const res = await notificationRepository.markRead(uid, notificationId);
    return { updated: res.matchedCount > 0 };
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
    /** Try the push again after a network error, 429 or 5xx (plan v6 S6). */
    retry?: boolean;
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

    const pushSent = await sendExpoNotification(
      params.userToken,
      {
        title: params.title,
        body: params.body,
        data: {
          type: params.type,
          ...(params.orderId ? { orderId: params.orderId } : {}),
          ...(params.addressId ? { addressId: params.addressId } : {}),
          ...(params.orderIds ? { orderIds: params.orderIds } : {}),
        },
      },
      { retry: params.retry },
    );

    return { pushSent };
  },

  async notifyAdmins(params: {
    title: string;
    body: string;
    type: string;
    orderId?: string;
    /** Try each push again after a network error, 429 or 5xx (plan v6 S6). */
    retry?: boolean;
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
        sendExpoNotification(
          token,
          { title: params.title, body: params.body },
          { retry: params.retry },
        ),
      ),
    );
  },
};
