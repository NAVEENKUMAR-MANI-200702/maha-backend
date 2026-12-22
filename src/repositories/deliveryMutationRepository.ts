import { collection, withTransaction } from "../config/mongodb";
import { DeliveryScheduleEntry, Order } from "../models/domain";
import { required, save } from "./mongoRepository";
export async function saveDeliveryChange(order: Order, entry: DeliveryScheduleEntry, payment?: {
    id: string;
    amount: number;
}) {
    await withTransaction(async (session) => {
        await save("orders", { id: order.id }, { ...order }, session);
        await save("deliverySlots", { date: entry.date, slot: entry.slot, orderId: entry.orderId }, { ...entry }, session);
        if (payment)
            required(await (await collection("payments")).updateOne({ id: payment.id }, { $set: { amount: payment.amount } }, { session }));
    });
}
