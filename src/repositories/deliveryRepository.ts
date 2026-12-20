import { TABLE_NAME } from "../config/dynamodb";
import {
  DeliveryScheduleEntry,
  DeliverySlot,
  Order,
  SlotDeliveryStatus,
} from "../models/domain";
import { scheduleKeys } from "../models/dynamoKeys";
import {
  batchWriteAll,
  BatchWriteRequest,
  queryAll,
  queryPage,
  TransactItem,
} from "./baseRepository";

export function buildScheduleEntriesForOrder(order: Order): DeliveryScheduleEntry[] {
  const entries: DeliveryScheduleEntry[] = [];
  const now = new Date().toISOString();
  const addressIsApproved = order.address?.isApproved ?? "pending";

  for (const [date, slots] of Object.entries(order.deliveryDates ?? {})) {
    for (const slot of ["morning", "evening"] as const) {
      const scheduledQty = slots?.[slot];
      const statusEntry = order.deliveryStatus?.[date]?.[slot];
      if (scheduledQty === undefined && statusEntry === undefined) continue;

      const slotStatus: SlotDeliveryStatus =
        statusEntry?.status ??
        (order.deliveredDates?.[date]?.[slot]
          ? "delivered"
          : order.cancelledDates?.[date]?.[slot]
            ? "skipped"
            : "pending");

      entries.push({
        orderId: order.id,
        userId: order.userId,
        date,
        slot,
        slotStatus,
        quantity: Number(statusEntry?.quantity ?? scheduledQty ?? 0),
        addressIsApproved,
        orderStatus: order.status,
        updatedAt: now,
      });
    }
  }

  return entries;
}

const rowId = (entry: DeliveryScheduleEntry) => `${entry.date}|${entry.slot}`;

/**
 * The row writes that bring the agent's list in line with a changed order, to be
 * saved in the same transaction as the order. A row is put only when something the
 * list shows differs (status, quantity, approval, order status) and deleted when its
 * date or slot is gone. `before` missing means every row is new.
 */
function buildScheduleRowWrites(
  before: Order | null | undefined,
  after: Order,
): TransactItem[] {
  if (!after.isRecurring) return [];
  const previous = new Map(
    (before?.isRecurring ? buildScheduleEntriesForOrder(before) : []).map((entry) => [
      rowId(entry),
      entry,
    ]),
  );
  const next = buildScheduleEntriesForOrder(after);
  const writes: TransactItem[] = [];

  for (const entry of next) {
    const old = previous.get(rowId(entry));
    previous.delete(rowId(entry));
    if (
      old &&
      old.slotStatus === entry.slotStatus &&
      old.quantity === entry.quantity &&
      old.addressIsApproved === entry.addressIsApproved &&
      old.orderStatus === entry.orderStatus
    ) {
      continue;
    }
    writes.push({
      Put: {
        TableName: TABLE_NAME,
        Item: {
          ...entry,
          ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus),
        },
      },
    });
  }

  for (const gone of previous.values()) {
    const { PK, SK } = scheduleKeys(gone.date, gone.slot, gone.orderId, gone.slotStatus);
    writes.push({ Delete: { TableName: TABLE_NAME, Key: { PK, SK } } });
  }

  return writes;
}

export const deliveryRepository = {
  buildScheduleRowWrites,

  async listByDateAndSlot(date: string, slot: DeliverySlot): Promise<DeliveryScheduleEntry[]> {
    return queryAll<DeliveryScheduleEntry>({
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `SCHEDULE#${date}#${slot}`,
      },
    });
  },

  async listPageByDateAndSlot(
    date: string,
    slot: DeliverySlot,
    status: "all" | "pending" | "delivered" | "skipped",
    limit = 30,
    cursor?: string | null,
  ) {
    if (status === "all") {
      return queryPage<DeliveryScheduleEntry>({
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: {
          ":pk": `SCHEDULE#${date}#${slot}`,
        },
        Limit: limit,
        cursor,
      });
    }

    return queryPage<DeliveryScheduleEntry>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `SCHEDULE_STATUS#${date}#${slot}#${status}`,
      },
      Limit: limit,
      cursor,
    });
  },

  async listByOrderId(orderId: string): Promise<DeliveryScheduleEntry[]> {
    return queryAll<DeliveryScheduleEntry>({
      IndexName: "GSI2",
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: {
        ":pk": `ORDER_SCHEDULES#${orderId}`,
      },
    });
  },

  async upsertScheduleEntries(entries: DeliveryScheduleEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const requests: BatchWriteRequest[] = entries.map((entry) => ({
      PutRequest: {
        Item: {
          ...entry,
          ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus),
        },
      },
    }));
    await batchWriteAll(requests);
  },

  async syncOrderSchedule(order: Order): Promise<void> {
    const entries = buildScheduleEntriesForOrder(order);
    await this.upsertScheduleEntries(entries);
  },
};
