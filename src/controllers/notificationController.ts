import { NextFunction, Request, Response } from "express";
import { notificationService } from "../services/notificationService";

export const notificationController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const notifications = await notificationService.listForUser(req.auth!.uid);
      res.json({ data: notifications });
    } catch (error) {
      next(error);
    }
  },

  async unreadCount(req: Request, res: Response, next: NextFunction) {
    try {
      const count = await notificationService.getUnreadCount(req.auth!.uid);
      res.json({ data: { count } });
    } catch (error) {
      next(error);
    }
  },

  async markRead(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await notificationService.markRead(req.auth!.uid, String(req.params.notificationId));
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async markAllRead(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await notificationService.markAllRead(req.auth!.uid);
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
