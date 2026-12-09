import { NextFunction, Request, Response } from "express";
import { DeliverySlot } from "../models/domain";
import { deliveryService } from "../services/deliveryService";

export const deliveryController = {
  async getStats(req: Request, res: Response, next: NextFunction) {
    try {
      const date = String(req.query.date);
      const slot = String(req.query.slot) as DeliverySlot;
      const stats = await deliveryService.getDeliveryStats(date, slot);
      res.json({ data: stats });
    } catch (error) {
      next(error);
    }
  },

  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const date = String(req.query.date);
      const slot = String(req.query.slot) as DeliverySlot;
      const status = (req.query.status as "all" | "pending" | "delivered" | "skipped") ?? "all";
      const limit = Number(req.query.limit ?? 30);
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;

      const result = await deliveryService.listDeliveries({
        date,
        slot,
        status,
        limit,
        cursor,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async batchUpdate(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await deliveryService.updateDeliveryBatch({
        orderIds: req.body.orderIds,
        date: req.body.date,
        slot: req.body.slot,
        outcome: req.body.outcome,
        agentId: req.auth!.uid,
        agentName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        skipReason: req.body.skipReason,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async batchRestore(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await deliveryService.restoreDeliveryBatch({
        orderIds: req.body.orderIds,
        date: req.body.date,
        slot: req.body.slot,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async batchUndoDelivered(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await deliveryService.undoDeliveredBatch({
        orderIds: req.body.orderIds,
        date: req.body.date,
        slot: req.body.slot,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
