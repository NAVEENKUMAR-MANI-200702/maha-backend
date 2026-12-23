import { AppError } from "../middleware/errorHandler";
import { Order, Payment } from "../models/domain";
import { orderRepository, withOrderRetry } from "../repositories/orderRepository";
import { paymentRepository } from "../repositories/paymentRepository";
import { userRepository } from "../repositories/userRepository";
import { paymentConfirmationBody } from "../utils/pricing";
import { notificationService } from "./notificationService";

export const paymentService = {
  async listAllPayments(): Promise<Payment[]> {
    return paymentRepository.listAll();
  },

  async listUserPayments(uid: string): Promise<Payment[]> {
    return paymentRepository.listByUser(uid);
  },

  async updatePaymentStatus(params: {
    orderId: string;
    userId: string;
    paymentId: string;
    undo: boolean;
  }): Promise<{ order: Order; payment: Payment; notificationSent: boolean }> {
    const { order, updatedOrder, updatedPayment } = await withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) {
        throw new AppError(
          `Order ${params.orderId} does not exist`,
          404,
          "ORDER_NOT_FOUND",
        );
      }

      if (
        params.undo &&
        (order.userId !== params.userId ||
          order.paymentId !== params.paymentId ||
          order.paymentDetails?.success !== true)
      ) {
        throw new AppError(
          "Payment details changed. Refresh and try again.",
          409,
          "PAYMENT_CONFLICT",
        );
      }

      const existingPayment = await paymentRepository.getById(params.paymentId);
      if (!params.undo && (existingPayment?.cancelledAt || order.paymentDetails?.cancelledAt)) {
        throw new AppError(
          "This payment was cancelled with the order. Nothing is due.",
          409,
          "PAYMENT_CANCELLED",
        );
      }
      const paidAt = params.undo ? null : new Date().toISOString();
      const nextAmount =
        !params.undo &&
        typeof order.deliveredPrice === "number" &&
        Number.isFinite(order.deliveredPrice) &&
        order.deliveredPrice > 0
          ? order.deliveredPrice
          : (existingPayment?.amount ?? order.paymentDetails?.amount ?? order.totalPrice);

      const updatedPayment: Payment = {
        id: params.paymentId,
        userId: params.userId,
        method: existingPayment?.method ?? order.paymentDetails?.method ?? "cod",
        createdAt: existingPayment?.createdAt ?? order.orderDate,
        amount: nextAmount,
        paidAt,
        success: !params.undo,
      };

      const updatedOrder: Order = {
        ...order,
        paymentDetails: {
          ...order.paymentDetails,
          ...updatedPayment,
        },
        updatedAt: new Date().toISOString(),
      };

      await paymentRepository.updateOrderAndPaymentStatus(
        updatedOrder,
        updatedPayment,
      );

      return { order, updatedOrder, updatedPayment };
    });

    const customer = await userRepository.getProfileById(params.userId);
    let notificationSent = true;
    if (customer?.notificationToken) {
      const productNames = [
        ...new Set(
          (order.orderItems ?? [])
            .map((item) => item.productName)
            .filter(Boolean),
        ),
      ].join(", ");

      const { pushSent } = await notificationService.notifyUser({
        userId: params.userId,
        userToken: customer.notificationToken,
        title: params.undo ? "Payment Confirmation Reversed" : "Payment Confirmed",
        body: params.undo
          ? `The payment confirmation for ${productNames || "your order"} was reversed by the admin. It is now marked unpaid. Please contact us if you have already paid.`
          : paymentConfirmationBody(order.orderItems),
        type: params.undo ? "payment_reversed" : "payment_confirmed",
        orderId: order.id,
        persistInApp: false,
      });
      notificationSent = pushSent;
    }

    return {
      order: updatedOrder,
      payment: updatedPayment,
      notificationSent,
    };
  },
};
