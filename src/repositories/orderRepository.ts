import { TABLE_NAME } from "../config/dynamodb";
import { Order, OrderStatus, Payment } from "../models/domain";
import { orderKeys, paymentKeys } from "../models/dynamoKeys";
import {
  batchGetAll,
  getItem,
  putItem,
  queryAll,
  queryPage,
  transactWrite,
} from "./baseRepository";

export const orderRepository = {
  async getById(orderId: string): Promise<Order | null> {
    return getItem<Order>({ PK: `ORDER#${orderId}`, SK: "METADATA" });
  },

  async getByIds(orderIds: string[]): Promise<Order[]> {
    return batchGetAll<Order>(
      orderIds.map((id) => ({ PK: `ORDER#${id}`, SK: "METADATA" })),
    );
  },

  async listByUserPaginated(
    userId: string,
    limit = 20,
    cursor?: string | null,
  ) {
    return queryPage<Order>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `USER_ORDERS#${userId}`,
      },
      ScanIndexForward: false,
      Limit: limit,
      cursor,
    });
  },

  async listAllByUser(userId: string): Promise<Order[]> {
    return queryAll<Order>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `USER_ORDERS#${userId}`,
      },
      ScanIndexForward: false,
    });
  },

  async listByStatus(status: OrderStatus): Promise<Order[]> {
    return queryAll<Order>({
      IndexName: "GSI2",
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `ORDER_STATUS#${status}`,
      },
      ScanIndexForward: false,
    });
  },

  async listAll(): Promise<Order[]> {
    return queryAll<Order>({
      IndexName: "GSI3",
      KeyConditionExpression: "GSI3PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ENTITY#ORDER",
      },
      ScanIndexForward: false,
    });
  },

  async saveOrderAndPayment(order: Order, payment: Payment): Promise<void> {
    const paymentCreatedAt = payment.createdAt ?? order.orderDate;
    await transactWrite([
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...order,
            ...orderKeys(order.id, order.userId, order.status, order.orderDate),
          },
        },
      },
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...payment,
            ...paymentKeys(payment.id, payment.userId, paymentCreatedAt),
          },
        },
      },
    ]);
  },

  async saveOrder(order: Order): Promise<Order> {
    await putItem({
      ...order,
      ...orderKeys(order.id, order.userId, order.status, order.orderDate),
    });
    return order;
  },

  async saveOrderWithPaymentAmount(
    order: Order,
    paymentId: string,
    amount: number,
    cancelledAt?: string,
  ): Promise<void> {
    await transactWrite([
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...order,
            ...orderKeys(order.id, order.userId, order.status, order.orderDate),
          },
        },
      },
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `PAYMENT#${paymentId}`, SK: "METADATA" },
          UpdateExpression: cancelledAt
            ? "SET amount = :amount, cancelledAt = :cancelledAt"
            : "SET amount = :amount",
          ExpressionAttributeValues: cancelledAt
            ? { ":amount": amount, ":cancelledAt": cancelledAt }
            : { ":amount": amount },
          ConditionExpression: "attribute_exists(PK)",
        },
      },
    ]);
  },
};
