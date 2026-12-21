import { DeliveryScheduleEntry, DeliverySlot, Order, SlotDeliveryStatus } from "../models/domain";
import { collection } from "../config/mongodb";
import { many, page } from "./mongoRepository";
export function buildScheduleEntriesForOrder(order: Order): DeliveryScheduleEntry[] {
    const entries: DeliveryScheduleEntry[] = [];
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
export const deliveryRepository = {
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
        if (entries.length)
            await (await collection("deliverySlots")).bulkWrite(entries.map(entry => ({ replaceOne: { filter: { date: entry.date, slot: entry.slot, orderId: entry.orderId }, replacement: { ...entry }, upsert: true } })));
    },
    async syncOrderSchedule(order: Order): Promise<void> {
        await this.upsertScheduleEntries(buildScheduleEntriesForOrder(order));
    }
};
