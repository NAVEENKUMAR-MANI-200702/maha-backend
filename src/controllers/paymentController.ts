import { NextFunction, Request, Response } from "express";
import { auditLogService } from "../services/auditLogService";
import { paymentService } from "../services/paymentService";

export const paymentController = {
  async listAll(_req: Request, res: Response, next: NextFunction) {
    try {
      const payments = await paymentService.listAllPayments();
      res.json({ data: payments });
    } catch (error) {
      next(error);
    }
  },

  async listByUser(req: Request, res: Response, next: NextFunction) {
    try {
      const payments = await paymentService.listUserPayments(String(req.params.userId));
      res.json({ data: payments });
    } catch (error) {
      next(error);
    }
  },

  async markAsPaid(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await paymentService.updatePaymentStatus({
        paymentId: String(req.params.paymentId),
        orderId: req.body.orderId,
        userId: req.body.userId,
        undo: false,
        method: req.body.method,
        referenceNote: req.body.referenceNote,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "payment.mark_paid",
        entityType: "payment",
        entityId: String(req.params.paymentId),
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Marked payment ${req.params.paymentId} paid (${(result.payment?.method ?? req.body.method ?? "cod").toUpperCase()} ₹${result.payment?.amount ?? 0})`,
        meta: {
          orderId: req.body.orderId,
          userId: req.body.userId,
          method: result.payment?.method ?? req.body.method ?? "cod",
          amount: result.payment?.amount ?? 0,
          ...(req.body.referenceNote ? { referenceNote: req.body.referenceNote } : {}),
        },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async undoPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await paymentService.updatePaymentStatus({
        paymentId: String(req.params.paymentId),
        orderId: req.body.orderId,
        userId: req.body.userId,
        undo: true,
        actorUid: req.auth!.uid,
      });
      void auditLogService.record({
        action: "payment.undo",
        entityType: "payment",
        entityId: String(req.params.paymentId),
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Reversed payment confirmation for ${req.params.paymentId}`,
        meta: { orderId: req.body.orderId, userId: req.body.userId, amount: result.payment?.amount ?? 0 },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
