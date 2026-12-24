import { collection } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { Address, Order } from "../models/domain";
import { deliveryRepository } from "./deliveryRepository";
import { orderTransaction, replaceOrder } from "./orderRepository";
export async function reviewAddressTransaction(userId: string, address: Address, orders: Order[], previous?: Address) {
    const rows = orders.flatMap((order) => deliveryRepository.buildScheduleRowWrites(undefined, order));
    await orderTransaction(async (session) => {
        const result = await (await collection("addresses")).replaceOne({ userId, id: address.id, ...(previous ? { updatedAt: previous.updatedAt ?? null, subscriptionUseVersion: previous.subscriptionUseVersion ?? { $exists: false } } : {}), $or: [{ isApproved: "pending" }, { isApproved: { $exists: false } }] }, { ...address, userId }, { session });
        if (!result.matchedCount)
            throw new AppError("This address request was already reviewed.", 409, "ALREADY_REVIEWED");
        // Each order must still be pending and unchanged since it was read.
        for (const order of orders)
            await replaceOrder(order, session, { userId, status: "pending" });
        await deliveryRepository.writeScheduleRows(rows, session);
    });
}
