import { Order, Payment } from "../models/domain";
import { withTransaction } from "../config/mongodb";
import { one, many, save } from "./mongoRepository";
export const paymentRepository = {
    getById: (id: string) => one<Payment>("payments", { id }),
    listByUser: (userId: string) => many<Payment>("payments", { userId }, { createdAt: -1, id: -1 }),
    listAll: () => many<Payment>("payments", {}, { createdAt: -1, id: -1 }),
    async savePayment(payment: Payment) { await save("payments", { id: payment.id }, { ...payment, createdAt: payment.createdAt ?? new Date().toISOString() }); return payment; },
    async updateOrderAndPaymentStatus(order: Order, payment: Payment) {
        await withTransaction(async (session) => {
            await save("payments", { id: payment.id }, { ...payment, createdAt: payment.createdAt ?? order.orderDate }, session);
            await save("orders", { id: order.id }, { ...order }, session);
        });
    },
};
