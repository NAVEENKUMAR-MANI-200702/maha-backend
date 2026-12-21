import { Order, OrderStatus, Payment } from "../models/domain";
import { collection, withTransaction } from "../config/mongodb";
import { one, many, page, save, required } from "./mongoRepository";
export const orderRepository = {
    getById: (id: string) => one<Order>("orders", { id }),
    getByIds: (ids: string[]) => many<Order>("orders", { id: { $in: [...new Set(ids)] } }, { id: 1 }),
    listByUserPaginated: (userId: string, limit = 20, cursor?: string | null) => page<Order>("orders", { userId }, ["orderDate", "id"], limit, -1, "orders:" + userId, cursor),
    listAllByUser: (userId: string) => many<Order>("orders", { userId }, { orderDate: -1, id: -1 }),
    listByStatus: (status: OrderStatus) => many<Order>("orders", { status }, { orderDate: -1, id: -1 }),
    listAll: () => many<Order>("orders", {}, { orderDate: -1, id: -1 }),
    async saveOrderAndPayment(order: Order, payment: Payment) {
        await withTransaction(async (session) => {
            await save("orders", { id: order.id }, { ...order }, session);
            await save("payments", { id: payment.id }, { ...payment, createdAt: payment.createdAt ?? order.orderDate }, session);
        });
    },
    async saveOrder(order: Order) { await save("orders", { id: order.id }, { ...order }); return order; },
    async saveOrderWithPaymentAmount(order: Order, paymentId: string, amount: number, cancelledAt?: string) {
        await withTransaction(async (session) => {
            await save("orders", { id: order.id }, { ...order }, session);
            required(await (await collection("payments")).updateOne({ id: paymentId }, { $set: { amount, ...(cancelledAt ? { cancelledAt } : {}) } }, { session }));
        });
    },
};
