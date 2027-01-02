import { collection } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { Address, Order } from "../models/domain";
import { deliveryRepository } from "./deliveryRepository";
import { OrderConflictError, orderTransaction, replaceOrder } from "./orderRepository";
/**
 * Saves the decision about an address together with the orders it starts or cancels.
 * `others`: the second address of orders with two. Whether such an order starts was decided
 * with them as they were read, so they must still be the same. They are also written to:
 * when both addresses are approved at the same moment, one approval is refused and the admin
 * repeats it. Otherwise neither of the two would start the order.
 */
export async function reviewAddressTransaction(userId: string, address: Address, orders: Order[], previous?: Address, others: Address[] = []) {
    const rows = orders.flatMap((order) => deliveryRepository.buildScheduleRowWrites(undefined, order));
    await orderTransaction(async (session) => {
        const result = await (await collection("addresses")).replaceOne({ userId, id: address.id, ...(previous ? { updatedAt: previous.updatedAt ?? null, subscriptionUseVersion: previous.subscriptionUseVersion ?? { $exists: false } } : {}), $or: [{ isApproved: "pending" }, { isApproved: { $exists: false } }] }, { ...address, userId }, { session });
        if (!result.matchedCount) {
            // Still pending: it only changed meanwhile, for example because the order's other
            // address was approved at the same moment. Then the admin can simply repeat it.
            const current = await (await collection("addresses")).findOne({ userId, id: address.id }, { session });
            if (current && (current.isApproved ?? "pending") === "pending")
                throw new OrderConflictError();
            throw new AppError("This address request was already reviewed.", 409, "ALREADY_REVIEWED");
        }
        for (const other of others) {
            const same = await (await collection("addresses")).updateOne({
                userId, id: other.id, isApproved: other.isApproved ?? { $exists: false }, updatedAt: other.updatedAt ?? null,
            }, { $inc: { subscriptionUseVersion: 1 } }, { session });
            if (!same.matchedCount)
                throw new OrderConflictError();
        }
        // Each order must still be pending and unchanged since it was read.
        for (const order of orders) {
            await replaceOrder(order, session, { userId, status: "pending" });
            // The payment is closed with its order. A missing record does not stop the decision.
            const cancelledAt = order.status === "cancelled" ? order.paymentDetails?.cancelledAt : undefined;
            if (cancelledAt && order.paymentId)
                await (await collection("payments")).updateOne({ id: order.paymentId, success: { $ne: true } }, { $set: { cancelledAt } }, { session });
        }
        await deliveryRepository.writeScheduleRows(rows, session);
    });
}
