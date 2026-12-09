import { NotificationItem } from "../models/domain";
import { notificationKeys, stripDynamoKeys } from "../models/dynamoKeys";
import { batchWriteAll, putItem, queryAll, updateItem } from "./baseRepository";

export const notificationRepository = {
  async create(notification: NotificationItem): Promise<NotificationItem> {
    await putItem({
      ...notification,
      ...notificationKeys(
        notification.userId,
        notification.createdAt,
        notification.id,
      ),
    });
    return notification;
  },

  async createMany(notifications: NotificationItem[]): Promise<void> {
    await batchWriteAll(
      notifications.map((notification) => ({
        PutRequest: {
          Item: {
            ...notification,
            ...notificationKeys(
              notification.userId,
              notification.createdAt,
              notification.id,
            ),
          },
        },
      })),
    );
  },

  async listByUser(uid: string): Promise<NotificationItem[]> {
    return queryAll<NotificationItem>({
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `USER#${uid}`,
        ":prefix": "NOTIF#",
      },
      ScanIndexForward: false,
    });
  },

  async countUnread(uid: string): Promise<number> {
    const unread = await queryAll<{ id: string }>(
      {
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "#read = :false",
        ExpressionAttributeNames: { "#read": "read" },
        ExpressionAttributeValues: {
          ":pk": `USER#${uid}`,
          ":prefix": "NOTIF#",
          ":false": false,
        },
        ProjectionExpression: "id",
      },
      false,
    );
    return unread.length;
  },

  async markAllRead(uid: string): Promise<number> {
    const unreadRaw = await queryAll<{ PK: string; SK: string }>(
      {
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "#read = :false",
        ExpressionAttributeNames: { "#read": "read" },
        ExpressionAttributeValues: {
          ":pk": `USER#${uid}`,
          ":prefix": "NOTIF#",
          ":false": false,
        },
        ProjectionExpression: "PK, SK",
      },
      false,
    );

    await Promise.all(
      unreadRaw.map((item) =>
        updateItem({
          Key: { PK: item.PK, SK: item.SK },
          UpdateExpression: "SET #read = :true",
          ExpressionAttributeNames: { "#read": "read" },
          ExpressionAttributeValues: { ":true": true },
        }),
      ),
    );

    return unreadRaw.length;
  },
};
