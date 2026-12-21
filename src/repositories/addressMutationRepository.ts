import { collection, withTransaction } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { Address, Order } from "../models/domain";
export async function reviewAddressTransaction(userId: string, address: Address, orders: Order[]) {
    await withTransaction(async (session) => {
        const result = await (await collection("addresses")).replaceOne({ userId, id: address.id, $or: [{ isApproved: "pending" }, { isApproved: { $exists: false } }] }, { ...address, userId }, { session });
        if (!result.matchedCount)
            throw new AppError("This address request was already reviewed.", 409, "ALREADY_REVIEWED");
        for (const order of orders) {
            const updated = await (await collection("orders")).replaceOne({ id: order.id, userId, status: "pending" }, { ...order }, { session });
            if (!updated.matchedCount)
                throw new AppError("The order changed. Refresh and retry.", 409, "CONFLICT");
        }
    });
}
