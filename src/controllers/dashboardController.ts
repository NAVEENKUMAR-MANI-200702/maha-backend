import { NextFunction, Request, Response } from "express";
import { dashboardService } from "../services/dashboardService";

export const dashboardController = {
  async getSummary(req: Request, res: Response, next: NextFunction) {
    try {
      const date = typeof req.query.date === "string" ? req.query.date : undefined;
      res.json({ data: await dashboardService.getSummary(date) });
    } catch (error) {
      next(error);
    }
  },
};
