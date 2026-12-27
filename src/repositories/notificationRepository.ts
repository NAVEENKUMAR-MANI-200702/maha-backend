import { NotificationItem } from "../models/domain";
import { collection } from "../config/mongodb";
import { many } from "./mongoRepository";

export const notificationRepository = {
  async create(notification: NotificationItem) {
    await (await collection("notifications")).insertOne({ ...notification });
    return notification;
  },
  async createMany(notifications: NotificationItem[]) {
    if (notifications.length) {
      await (await collection("notifications")).insertMany(notifications.map((row) => ({ ...row })));
    }
  },
  listByUser: (userId: string) =>
    many<NotificationItem>("notifications", { userId }, { createdAt: -1, id: -1 }),
  async countUnread(userId: string) {
    return (await collection("notifications")).countDocuments({ userId, read: false });
  },
  async markRead(userId: string, id: string) {
    return (await collection("notifications")).updateOne({ userId, id }, { $set: { read: true } });
  },
  async markAllRead(userId: string) {
    const res = await (await collection("notifications")).updateMany(
      { userId, read: false },
      { $set: { read: true } },
    );
    return res.modifiedCount;
  },
};
