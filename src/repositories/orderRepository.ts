import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TABLE_NAME } from "../config/dynamodb";
import { AppError } from "../middleware/errorHandler";
import { ChangeRecord, Order, OrderStatus, Payment } from "../models/domain";
import {
  CHANGE_SK_PREFIX,
  changeKey,
  changeKeys,
  orderKeys,
  paymentKeys,
} from "../models/dynamoKeys";
import {
  batchGetAll,
  getItem,
  queryAll,
  queryPage,
  TransactItem,
  transactWrite,
} from "./baseRepository";
import { deliveryRepository } from "./deliveryRepository";

/** Another request saved the order after this one read it. Read it again and retry. */
export class OrderConflictError extends AppError {
  constructor() {
    super(
      "This order was just changed. Please check it and try again.",
      409,
      "ORDER_CHANGED",
    );
    this.name = "OrderConflictError";
  }
}

/** The table is throttling. Retried like a clash; after the last try the caller sees 503. */
export class OrderBusyError extends AppError {
  constructor() {
    super("The server is busy. Please try again.", 503, "BUSY");
    this.name = "OrderBusyError";
  }
}

/**
 * The history record of this request already exists, and nothing else in the save failed.
 * It means the same request was saved a moment ago (double tap): the caller answers it as
 * a replay. Not an order clash, and not a missing payment.
 */
export class ChangeAlreadyRecordedError extends AppError {
  constructor() {
    super("This change was already saved.", 409, "CHANGE_ALREADY_SAVED");
    this.name = "ChangeAlreadyRecordedError";
  }
}

/** What an extra condition on the order item may carry (approval: the order must still be pending). */
export interface OrderCondition {
  expression: string;
  names?: Record<string, string>;
  values?: Record<string, unknown>;
}

/**
 * The order's item of a save. It raises `revision` by one and only succeeds if the
 * stored revision is still the one this order was read with (`order.revision`, missing
 * means 0). Callers build the new order with `...order` so the old revision comes along,
 * and always put this item first in the transaction.
 */
export function orderPut(order: Order, extra?: OrderCondition): TransactItem {
  const expected = order.revision ?? 0;
  const revisionCheck =
    expected > 0 ? "revision = :expectedRevision" : "attribute_not_exists(revision)";
  return {
    Put: {
      TableName: TABLE_NAME,
      Item: {
        ...order,
        revision: expected + 1,
        ...orderKeys(order.id, order.userId, order.status, order.orderDate),
      },
      ConditionExpression: `attribute_exists(PK) AND ${revisionCheck}${
        extra ? ` AND (${extra.expression})` : ""
      }`,
      ...(extra?.names ? { ExpressionAttributeNames: extra.names } : {}),
      ...(expected > 0 || extra?.values
        ? {
            ExpressionAttributeValues: {
              ...(expected > 0 ? { ":expectedRevision": expected } : {}),
              ...(extra?.values ?? {}),
            },
          }
        : {}),
    },
  };
}

function cancellationCodes(error: unknown): string[] | null {
  if (
    !(error instanceof TransactionCanceledException) &&
    (error as { name?: string } | null)?.name !== "TransactionCanceledException"
  ) {
    return null;
  }
  const reasons = (error as TransactionCanceledException).CancellationReasons ?? [];
  return reasons.map((reason) => reason.Code ?? "None");
}

/**
 * Saves a transaction that holds order items (at `orderIndexes`). A failed order
 * condition or a transaction conflict is an OrderConflictError, throttling is an
 * OrderBusyError. Any other failure (for example a missing payment) stays what it is.
 * With `markerIndex` (the history record): when only that item's condition failed, it is
 * a ChangeAlreadyRecordedError. If anything else failed too, the other failure wins.
 */
export async function orderTransact(
  items: TransactItem[],
  orderIndexes: number[] = [0],
  markerIndex?: number,
): Promise<void> {
  try {
    await transactWrite(items);
  } catch (error) {
    const codes = cancellationCodes(error);
    if (codes) {
      if (
        orderIndexes.some((index) => codes[index] === "ConditionalCheckFailed") ||
        codes.includes("TransactionConflict")
      ) {
        throw new OrderConflictError();
      }
      if (
        markerIndex !== undefined &&
        codes[markerIndex] === "ConditionalCheckFailed" &&
        codes.every((code, index) => index === markerIndex || code === "None")
      ) {
        throw new ChangeAlreadyRecordedError();
      }
      if (
        codes.includes("ProvisionedThroughputExceeded") ||
        codes.includes("ThrottlingError")
      ) {
        throw new OrderBusyError();
      }
    }
    throw error;
  }
}

const RETRY_DELAYS_MS = [40, 120];

/**
 * Runs a read-change-save of one order. After a clash it runs again, so `run` must read
 * the order itself (never reuse an old one). Three tries, then the last error is thrown.
 * Messages to people belong after this call, not inside `run`.
 */
export async function withOrderRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const retryable =
        error instanceof OrderConflictError || error instanceof OrderBusyError;
      if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, RETRY_DELAYS_MS[attempt] + Math.random() * 25),
      );
    }
  }
}

export interface SaveOptions {
  /** The order as it was read. Its changed rows are saved, and removed rows deleted, in the same transaction. */
  previous?: Order;
  extraItems?: TransactItem[];
  /** The history record of the change (see `changeItem`). Always the last item, so a clash on it can be told apart. */
  marker?: TransactItem;
}

function saveItems(order: Order, options: SaveOptions): TransactItem[] {
  return [
    orderPut(order),
    ...(options.previous
      ? deliveryRepository.buildScheduleRowWrites(options.previous, order)
      : []),
    ...(options.extraItems ?? []),
    ...(options.marker ? [options.marker] : []),
  ];
}

export const orderRepository = {
  async getById(orderId: string): Promise<Order | null> {
    return getItem<Order>(
      { PK: `ORDER#${orderId}`, SK: "METADATA" },
      { consistent: true },
    );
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

  /** A new order: order (item 0), payment (item 1), then the agent-list rows, all in one transaction. */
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
          ConditionExpression: "attribute_not_exists(PK)",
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
      ...deliveryRepository.buildScheduleRowWrites(undefined, order),
    ]);
  },

  /**
   * Writes all rows of an order as it is stored now, only if it is still at the revision
   * that was read (a ConditionCheck on the order is item 0). A newer save is read again.
   * Three tries; then the last error is thrown.
   */
  async syncScheduleRows(orderId: string): Promise<void> {
    await withOrderRetry(async () => {
      const order = await this.getById(orderId);
      if (!order || !order.isRecurring) return;
      const rows = deliveryRepository.buildScheduleRowWrites(undefined, order);
      if (rows.length === 0) return;
      const expected = order.revision ?? 0;
      await orderTransact([
        {
          ConditionCheck: {
            TableName: TABLE_NAME,
            Key: { PK: `ORDER#${order.id}`, SK: "METADATA" },
            ConditionExpression:
              expected > 0
                ? "attribute_exists(PK) AND revision = :expectedRevision"
                : "attribute_exists(PK) AND attribute_not_exists(revision)",
            ...(expected > 0
              ? { ExpressionAttributeValues: { ":expectedRevision": expected } }
              : {}),
          },
        },
        ...rows,
      ]);
    });
  },

  async saveOrder(order: Order, options: SaveOptions = {}): Promise<Order> {
    const items = saveItems(order, options);
    await orderTransact(items, [0], options.marker ? items.length - 1 : undefined);
    return order;
  },

  async saveOrderWithPaymentAmount(
    order: Order,
    paymentId: string,
    amount: number,
    cancelledAt?: string,
    options: SaveOptions = {},
  ): Promise<void> {
    const [orderItem, ...rest] = saveItems(order, options);
    // The order stays item 0, so a failed order check can be told from a missing payment.
    const items: TransactItem[] = [
      orderItem,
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
      ...rest,
    ];
    await orderTransact(items, [0], options.marker ? items.length - 1 : undefined);
  },

  /** One record of an order's change history, or null. Read consistently: it is also the double-tap marker. */
  async getChange(orderId: string, requestId: string): Promise<ChangeRecord | null> {
    return getItem<ChangeRecord>(changeKey(orderId, requestId), { consistent: true });
  },

  /** The order's change history, newest first. */
  async listChanges(orderId: string): Promise<ChangeRecord[]> {
    const records = await queryAll<ChangeRecord>({
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `ORDER#${orderId}`,
        ":prefix": CHANGE_SK_PREFIX,
      },
      ScanIndexForward: false,
    });
    return records.sort((a, b) => b.at.localeCompare(a.at));
  },

  /**
   * The transaction item that writes a history record. It only succeeds if no record with
   * this request id exists: the same request cannot be saved twice. It has no index keys,
   * so order lists never see it.
   */
  changeItem(record: ChangeRecord): TransactItem {
    return {
      Put: {
        TableName: TABLE_NAME,
        Item: { ...record, ...changeKeys(record.orderId, record.id) },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    };
  },
};
