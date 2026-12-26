import { ClientSession, MongoError } from "mongodb";
import { Address, ChangeRecord, Order, OrderStatus, Payment } from "../models/domain";
import { collection, withTransaction } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import { deliveryRepository } from "./deliveryRepository";
import { isDuplicate, many, one, page, required } from "./mongoRepository";

/** Another request saved the order after this one read it. Read it again and retry. */
export class OrderConflictError extends AppError {
    constructor() {
        super("This order was just changed. Please check it and try again.", 409, "ORDER_CHANGED");
        this.name = "OrderConflictError";
    }
}

/** The database could not solve a write conflict. Retried like a clash; after the last try the caller sees 503. */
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

const WRITE_CONFLICT = 112;

/** A transaction that saves orders. The driver may run `work` again, so it must only write through `session`. */
export async function orderTransaction(work: (session: ClientSession) => Promise<void>): Promise<void> {
    try {
        await withTransaction(work);
    }
    catch (error) {
        if (error instanceof MongoError && error.code === WRITE_CONFLICT)
            throw new OrderBusyError();
        throw error;
    }
}

/**
 * Saves an order that exists. It raises `revision` by one and only succeeds if the stored
 * revision is still the one this order was read with (`order.revision`, missing means 0).
 * Callers build the new order with `...order` so the old revision comes along. Never an
 * upsert: an order that changed or is gone is an OrderConflictError.
 */
export async function replaceOrder(order: Order, session: ClientSession, condition: { userId?: string; status?: OrderStatus } = {}) {
    const expected = order.revision ?? 0;
    const result = await (await collection("orders")).replaceOne(
        { ...condition, id: order.id, revision: expected > 0 ? expected : { $exists: false } },
        { ...order, revision: expected + 1 },
        { session },
    );
    if (!result.matchedCount)
        throw new OrderConflictError();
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
        }
        catch (error) {
            const retryable = error instanceof OrderConflictError || error instanceof OrderBusyError;
            if (!retryable || attempt >= RETRY_DELAYS_MS.length)
                throw error;
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt] + Math.random() * 25));
        }
    }
}

export interface SaveOptions {
    requireCurrentAddresses?: boolean;
    /** The order as it was read. Its changed rows are saved, and removed rows deleted, in the same transaction. */
    previous?: Order;
    /** The history record of the change. Written last; the same record twice is a ChangeAlreadyRecordedError. */
    change?: ChangeRecord;
}

async function assertSavedAddresses(order: Order, session: ClientSession) {
    const addresses = [order.address, order.eveningAddress].filter((value): value is Address => Boolean(value));
    for (const address of addresses) {
        const result = await (await collection("addresses")).updateOne({
            userId: order.userId, id: address.id,
            isApproved: address.isApproved ?? { $exists: false },
            updatedAt: address.updatedAt ?? null,
            latitude: address.latitude ?? null, longitude: address.longitude ?? null,
        }, { $inc: { subscriptionUseVersion: 1 } }, { session });
        if (!result.matchedCount)
            throw new AppError("The delivery address changed. Review the subscription again.", 409, "ADDRESS_CHANGED");
    }
}

/** Order, payment amount, agent-list rows and history, in that order, in one transaction. */
async function saveChanged(order: Order, options: SaveOptions, payment?: { id: string; amount: number; cancelledAt?: string }) {
    const rows = options.previous ? deliveryRepository.buildScheduleRowWrites(options.previous, order) : [];
    const actualBilling = order.billingFromDeliveries && order.billingClosedAt && !order.paymentDetails?.success;
    let bill: Payment | undefined;
    if (actualBilling) {
        const amount = Math.round((order.deliveredPrice ?? 0) * 100) / 100;
        if ((order.status === "delivered" || order.status === "cancelled") && amount > 0) {
            bill = {
                id: order.paymentId, userId: order.userId, method: order.billingMethod ?? "cod",
                amount, success: false, paidAt: null,
                createdAt: order.completedAt ?? order.cancelledAt ?? order.orderDate,
            };
        }
        order.paymentDetails = bill;
    } else if (order.billingFromDeliveries && !order.billingClosedAt) {
        delete order.paymentDetails;
    }
    await orderTransaction(async (session) => {
        if (options.requireCurrentAddresses) await assertSavedAddresses(options.previous ?? order, session);
        await replaceOrder(order, session);
        if (actualBilling) {
            const payments = await collection("payments");
            if (bill) await payments.replaceOne({ id: bill.id, success: { $ne: true } }, { ...bill }, { session, upsert: true });
            else await payments.deleteOne({ id: order.paymentId, success: { $ne: true } }, { session });
        } else if (payment && !order.billingFromDeliveries) {
            const { id, amount, cancelledAt } = payment;
            required(await (await collection("payments")).updateOne({ id }, { $set: { amount, ...(cancelledAt ? { cancelledAt } : {}) } }, { session }));
        }
        await deliveryRepository.writeScheduleRows(rows, session);
        if (options.change) {
            try {
                // A copy: insertOne adds _id to what it is given.
                await (await collection("orderChanges")).insertOne({ ...options.change }, { session });
            }
            catch (error) {
                if (isDuplicate(error))
                    throw new ChangeAlreadyRecordedError();
                throw error;
            }
        }
    });
}

export const orderRepository = {
    getById: (id: string) => one<Order>("orders", { id }),
    getByIds: (ids: string[]) => many<Order>("orders", { id: { $in: [...new Set(ids)] } }, { id: 1 }),
    listByUserPaginated: (userId: string, limit = 20, cursor?: string | null) => page<Order>("orders", { userId }, ["orderDate", "id"], limit, -1, "orders:" + userId, cursor),
    listAllByUser: (userId: string) => many<Order>("orders", { userId }, { orderDate: -1, id: -1 }),
    // An order on hold is due too when milk was delivered before the hold.
    listSubscriptionsDueForBilling: (before: number, limit: number) => page<Order>("orders", {
        billingFromDeliveries: true, billingClosedAt: { $exists: false }, endDate: { $lt: before },
        $or: [
            { status: { $in: ["in-progress", "delivered", "cancelled"] } },
            { status: "pending", deliveredPrice: { $gt: 0 } },
        ],
    }, ["endDate", "id"], limit, 1, "subscriptions-due-for-billing"),
    listByStatus: (status: OrderStatus) => many<Order>("orders", { status }, { orderDate: -1, id: -1 }),
    listAll: () => many<Order>("orders", {}, { orderDate: -1, id: -1 }),
    /** A new order: order, payment, then the agent-list rows, all in one transaction. */
    async saveOrderAndPayment(order: Order, payment: Payment) {
        const rows = deliveryRepository.buildScheduleRowWrites(undefined, order);
        await orderTransaction(async (session) => {
            await (await collection("orders")).insertOne({ ...order }, { session });
            await (await collection("payments")).insertOne({ ...payment, createdAt: payment.createdAt ?? order.orderDate }, { session });
            await deliveryRepository.writeScheduleRows(rows, session);
        });
    },
    async saveSubscription(order: Order) {
        if (order.status === "in-progress" && (order.address.isApproved !== "approved" ||
            (order.eveningAddress && order.eveningAddress.isApproved !== "approved"))) {
            throw new AppError("Every delivery address needs approval.", 409, "SUBSCRIPTION_ON_HOLD");
        }
        await orderTransaction(async (session) => {
            await assertSavedAddresses(order, session);
            await (await collection("orders")).insertOne({ ...order }, { session });
            await deliveryRepository.writeScheduleRows(deliveryRepository.buildScheduleRowWrites(undefined, order), session);
        });
    },
    async saveOrder(order: Order, options: SaveOptions = {}): Promise<Order> {
        await saveChanged(order, options);
        return order;
    },
    async saveOrderWithPaymentAmount(order: Order, paymentId: string, amount: number, cancelledAt?: string, options: SaveOptions = {}): Promise<void> {
        await saveChanged(order, options, { id: paymentId, amount, cancelledAt });
    },
    /** One record of an order's change history, or null. It is also the double-tap marker. */
    getChange: (orderId: string, requestId: string) => one<ChangeRecord>("orderChanges", { orderId, id: requestId }),
    /** The order's change history, newest first. */
    listChanges: (orderId: string) => many<ChangeRecord>("orderChanges", { orderId }, { at: -1 }),
};
