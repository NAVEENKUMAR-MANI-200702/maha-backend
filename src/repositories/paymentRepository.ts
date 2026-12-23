import { Order, Payment } from "../models/domain";
import { one, many, save } from "./mongoRepository";
import { orderTransaction, replaceOrder } from "./orderRepository";
export const paymentRepository = {
    getById: (id: string) => one<Payment>("payments", { id }),
    listByUser: (userId: string) => many<Payment>("payments", { userId }, { createdAt: -1, id: -1 }),
    listAll: () => many<Payment>("payments", {}, { createdAt: -1, id: -1 }),
    async savePayment(payment: Payment) { await save("payments", { id: payment.id }, { ...payment, createdAt: payment.createdAt ?? new Date().toISOString() }); return payment; },
    async updateOrderAndPaymentStatus(order: Order, payment: Payment) {
        // The order first: its revision check guards the paid mark too.
        await orderTransaction(async (session) => {
            await replaceOrder(order, session);
            await save("payments", { id: payment.id }, { ...payment, createdAt: payment.createdAt ?? order.orderDate }, session);
        });
    },
};
