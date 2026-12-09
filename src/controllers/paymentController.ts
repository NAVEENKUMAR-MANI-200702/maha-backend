import { NextFunction, Request, Response } from "express";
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
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
