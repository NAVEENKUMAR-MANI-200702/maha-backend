import { DeliveryScheduleEntry, DeliverySlot, Order, SlotDeliveryStatus } from "../models/domain";
import { AnyBulkWriteOperation, ClientSession } from "mongodb";
import { collection } from "../config/mongodb";
import { oneTimeSlotOf } from "../utils/pricing";
import { many, page } from "./mongoRepository";
export function buildScheduleEntriesForOrder(order: Order): DeliveryScheduleEntry[] {
    const entries: DeliveryScheduleEntry[] = [];
    if (order.pricingAcceptanceRequired && order.status === "pending") return entries;
    const now = new Date().toISOString();
    const addressIsApproved = order.address?.isApproved ?? "pending";
    for (const [date, slots] of Object.entries(order.deliveryDates ?? {})) {
        for (const slot of ["morning", "evening"] as const) {
            const scheduledQty = slots?.[slot];
            const statusEntry = order.deliveryStatus?.[date]?.[slot];
            if (scheduledQty === undefined && statusEntry === undefined)
                continue;
            const slotStatus: SlotDeliveryStatus = statusEntry?.status ??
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
const rowKey = ({ date, slot, orderId }: DeliveryScheduleEntry) => ({ date, slot, orderId });
const putRow = (entry: DeliveryScheduleEntry): AnyBulkWriteOperation => ({ replaceOne: { filter: rowKey(entry), replacement: { ...entry }, upsert: true } });

/**
 * The row writes that bring the agent's list in line with a changed order, to be
 * saved in the same transaction as the order. A row is put only when something the
 * list shows differs (status, quantity, approval, order status) and deleted when its
 * date or slot is gone. `before` missing means every row is new.
 */
function buildScheduleRowWrites(before: Order | null | undefined, after: Order): AnyBulkWriteOperation[] {
    // Older one-time orders have no time of day, so they are on no agent's list.
    const isOnList = (order?: Order | null) => Boolean(order && (order.isRecurring || oneTimeSlotOf(order)));
    if (!isOnList(after))
        return [];
    const previous = new Map((before && isOnList(before) ? buildScheduleEntriesForOrder(before) : []).map((entry) => [rowId(entry), entry]));
    const writes: AnyBulkWriteOperation[] = [];
    for (const entry of buildScheduleEntriesForOrder(after)) {
        const old = previous.get(rowId(entry));
        previous.delete(rowId(entry));
        if (old &&
            old.slotStatus === entry.slotStatus &&
            old.quantity === entry.quantity &&
            old.addressIsApproved === entry.addressIsApproved &&
            old.orderStatus === entry.orderStatus) {
            continue;
        }
        writes.push(putRow(entry));
    }
    for (const gone of previous.values())
        writes.push({ deleteOne: { filter: rowKey(gone) } });
    return writes;
}

export const deliveryRepository = {
    buildScheduleRowWrites,
    async writeScheduleRows(writes: AnyBulkWriteOperation[], session?: ClientSession): Promise<void> {
        if (writes.length)
            await (await collection("deliverySlots")).bulkWrite(writes, { session });
    },
    async listByDateAndSlot(date: string, slot: DeliverySlot): Promise<DeliveryScheduleEntry[]> {
        return many<DeliveryScheduleEntry>("deliverySlots", { date, slot }, { orderId: 1 });
    },
    async listPageByDateAndSlot(date: string, slot: DeliverySlot, status: "all" | "pending" | "delivered" | "skipped", limit = 30, cursor?: string | null) {
        return page<DeliveryScheduleEntry>("deliverySlots", { date, slot, ...(status === "all" ? {} : { slotStatus: status }) }, ["orderId"], limit, 1, "slots:" + date + ":" + slot + ":" + status, cursor);
    },
    async listByOrderId(orderId: string): Promise<DeliveryScheduleEntry[]> {
        return many<DeliveryScheduleEntry>("deliverySlots", { orderId }, { date: 1, slot: 1 });
    },
    async upsertScheduleEntries(entries: DeliveryScheduleEntry[]): Promise<void> {
        await this.writeScheduleRows(entries.map(putRow));
    },
    async syncOrderSchedule(order: Order): Promise<void> {
        await this.upsertScheduleEntries(buildScheduleEntriesForOrder(order));
    }
};
