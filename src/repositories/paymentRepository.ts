import { TABLE_NAME } from "../config/dynamodb";
import { Order, Payment } from "../models/domain";
import { orderKeys, paymentKeys } from "../models/dynamoKeys";
import { getItem, putItem, queryAll, transactWrite } from "./baseRepository";

export const paymentRepository = {
  async getById(paymentId: string): Promise<Payment | null> {
    return getItem<Payment>({ PK: `PAYMENT#${paymentId}`, SK: "METADATA" });
  },

  async listByUser(userId: string): Promise<Payment[]> {
    return queryAll<Payment>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `USER_PAYMENTS#${userId}`,
      },
      ScanIndexForward: false,
    });
  },

  async listAll(): Promise<Payment[]> {
    return queryAll<Payment>({
      IndexName: "GSI3",
      KeyConditionExpression: "GSI3PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ENTITY#PAYMENT",
      },
      ScanIndexForward: false,
    });
  },

  async savePayment(payment: Payment): Promise<Payment> {
    const createdAt = payment.createdAt ?? new Date().toISOString();
    await putItem({
      ...payment,
      createdAt,
      ...paymentKeys(payment.id, payment.userId, createdAt),
    });
    return payment;
  },

  async updateOrderAndPaymentStatus(
    order: Order,
    payment: Payment,
  ): Promise<void> {
    const createdAt = payment.createdAt ?? order.orderDate;
    await transactWrite([
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...payment,
            createdAt,
            ...paymentKeys(payment.id, payment.userId, createdAt),
          },
        },
      },
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...order,
            ...orderKeys(order.id, order.userId, order.status, order.orderDate),
          },
        },
      },
    ]);
  },
};
