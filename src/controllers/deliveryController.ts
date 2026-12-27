import { NextFunction, Request, Response } from "express";
import { DeliverySlot } from "../models/domain";
import { auditLogService } from "../services/auditLogService";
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

  async getPackingSummary(req: Request, res: Response, next: NextFunction) {
    try {
      const date = String(req.query.date);
      const slot = String(req.query.slot) as DeliverySlot;
      const routeId = typeof req.query.routeId === "string" && req.query.routeId.trim()
        ? req.query.routeId.trim()
        : undefined;
      const result = routeId
        ? await deliveryService.getPackingSummary(date, slot, routeId)
        : await deliveryService.getPackingSummary(date, slot);
      res.json({ data: result });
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
      const agentId = typeof req.query.agentId === "string" && req.query.agentId.trim()
        ? req.query.agentId.trim()
        : undefined;
      const routeId = typeof req.query.routeId === "string" && req.query.routeId.trim()
        ? req.query.routeId.trim()
        : undefined;

      const result = await deliveryService.listDeliveries({
        date,
        slot,
        status,
        limit,
        cursor,
        agentId,
        routeId,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async assignAgent(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await deliveryService.assignAgentBatch({
        orderIds: req.body.orderIds,
        date: req.body.date,
        slot: req.body.slot,
        agentId: req.body.agentId,
      });
      void auditLogService.record({
        action: "delivery.assign_agent",
        entityType: "delivery",
        entityId: `${req.body.date}:${req.body.slot}`,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: result.agentName
          ? `Assigned "${result.agentName}" to ${result.updatedIds.length} ${req.body.slot} deliveries on ${req.body.date}`
          : `Cleared agent override on ${result.updatedIds.length} ${req.body.slot} deliveries on ${req.body.date}`,
        meta: { date: req.body.date, slot: req.body.slot, agentId: req.body.agentId, updatedIds: result.updatedIds },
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
      if (result.updatedIds.length > 0) {
        void auditLogService.record({
          action: `delivery.batch_${req.body.outcome}`,
          entityType: "delivery",
          entityId: `${req.body.date}:${req.body.slot}`,
          actorUid: req.auth!.uid,
          actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
          summary: `Marked ${result.updatedIds.length} ${req.body.slot} deliveries as ${req.body.outcome} on ${req.body.date}`,
          meta: { date: req.body.date, slot: req.body.slot, updatedIds: result.updatedIds, skipReason: req.body.skipReason },
        });
      }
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
      if (result.updatedIds.length > 0) {
        void auditLogService.record({
          action: "delivery.batch_restore",
          entityType: "delivery",
          entityId: `${req.body.date}:${req.body.slot}`,
          actorUid: req.auth!.uid,
          actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
          summary: `Restored ${result.updatedIds.length} skipped ${req.body.slot} deliveries on ${req.body.date}`,
          meta: { date: req.body.date, slot: req.body.slot, updatedIds: result.updatedIds },
        });
      }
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
      if (result.updatedIds.length > 0) {
        void auditLogService.record({
          action: "delivery.batch_undo_delivered",
          entityType: "delivery",
          entityId: `${req.body.date}:${req.body.slot}`,
          actorUid: req.auth!.uid,
          actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
          summary: `Reverted ${result.updatedIds.length} delivered ${req.body.slot} slots back to pending on ${req.body.date}`,
          meta: { date: req.body.date, slot: req.body.slot, updatedIds: result.updatedIds },
        });
      }
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
