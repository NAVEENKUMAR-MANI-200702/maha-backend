import { AppError } from "../middleware/errorHandler";
import { Order, Payment, PaymentType } from "../models/domain";
import { orderRepository, withOrderRetry } from "../repositories/orderRepository";
import { paymentRepository } from "../repositories/paymentRepository";
import { userRepository } from "../repositories/userRepository";
import { businessToday, istDayStartMs } from "../utils/schedule";
import { calculateDeliveredMetrics, paymentConfirmationBody } from "../utils/pricing";
import { notificationService } from "./notificationService";

export const paymentService = {
  async finalizeMonthlySubscriptions(limit = 100, now = new Date()) {
    const monthStart = istDayStartMs(`${businessToday(now).slice(0, 7)}-01`);
    const due = await orderRepository.listSubscriptionsDueForBilling(monthStart, limit);
    const close = (candidate: Order) => withOrderRetry(async () => {
      const order = await orderRepository.getById(candidate.id);
      if (!order?.billingFromDeliveries || order.billingClosedAt ||
          order.endDate == null || order.endDate >= monthStart) return false;
      const deliveryStatus = structuredClone(order.deliveryStatus ?? {});
      for (const day of Object.values(deliveryStatus)) {
        for (const slot of [day.morning, day.evening]) {
          if (slot?.status === "pending") slot.status = "not_activated";
        }
      }
      const metrics = calculateDeliveredMetrics(order, deliveryStatus);
      // On hold and nothing delivered: there is nothing to bill.
      if (order.status === "pending" && !(metrics.price > 0)) return false;
      await orderRepository.saveOrder({
        ...order, deliveryStatus,
        ...(order.pricingAcceptanceRequired ? { pricingAcceptanceRequired: false } : {}),
        status: order.status === "cancelled" ? "cancelled" : "delivered",
        completedAt: order.completedAt ?? now.toISOString(),
        billingClosedAt: now.toISOString(),
        deliveredQuantity: metrics.quantity,
        deliveredPrice: Math.round(metrics.price * 100) / 100,
        updatedAt: now.toISOString(),
      }, { previous: order });
      return true;
    });
    const results: PromiseSettledResult<boolean>[] = [];
    for (let index = 0; index < due.items.length; index += 4) {
      results.push(...await Promise.allSettled(due.items.slice(index, index + 4).map(close)));
    }
    const failed = results.filter((result) => result.status === "rejected").length;
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") console.error("Monthly subscription billing failed", {
        orderId: due.items[index].id,
        code: (result.reason as { code?: string } | undefined)?.code,
      });
    }
    return {
      closed: results.filter((result) => result.status === "fulfilled" && result.value).length,
      failed, hasMore: due.hasMore,
    };
  },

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
    method?: PaymentType;
    referenceNote?: string;
    actorUid?: string;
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

      if (order.userId !== params.userId || order.paymentId !== params.paymentId) {
        throw new AppError("Payment details changed. Refresh and try again.", 409, "PAYMENT_CONFLICT");
      }
      if (order.status === "pending" || (order.billingFromDeliveries && !order.paymentDetails)) {
        throw new AppError("There is no bill due for this subscription.", 409, "PAYMENT_NOT_DUE");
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
      const paidAt = params.undo ? null : (existingPayment?.paidAt ?? new Date().toISOString());
      const nextAmount =
        !order.billingFromDeliveries && !params.undo && !existingPayment?.success &&
        typeof order.deliveredPrice === "number" &&
        Number.isFinite(order.deliveredPrice) &&
        order.deliveredPrice > 0
          ? order.deliveredPrice
          : (existingPayment?.amount ?? order.paymentDetails?.amount ?? order.totalPrice);

      const updatedPayment: Payment = {
        id: params.paymentId,
        userId: params.userId,
        method: params.undo
          ? (existingPayment?.method ?? order.paymentDetails?.method ?? "cod")
          : (params.method ?? existingPayment?.method ?? order.paymentDetails?.method ?? "cod"),
        createdAt: existingPayment?.createdAt ?? order.orderDate,
        amount: nextAmount,
        paidAt,
        success: !params.undo,
        referenceNote: params.undo
          ? null
          : (params.referenceNote?.trim() || existingPayment?.referenceNote || null),
        markedPaidBy: params.undo ? null : (params.actorUid ?? existingPayment?.markedPaidBy ?? null),
        markedPaidAt: params.undo ? null : paidAt,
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
