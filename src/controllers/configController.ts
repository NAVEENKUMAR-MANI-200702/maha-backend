import { NextFunction, Request, Response } from "express";
import { configService } from "../services/configService";

export const configController = {
  async getHubLocation(_req: Request, res: Response, next: NextFunction) {
    try {
      const location = await configService.getHubLocation();
      res.json({ data: location });
    } catch (error) {
      next(error);
    }
  },

  async setHubLocation(req: Request, res: Response, next: NextFunction) {
    try {
      const location = await configService.setHubLocation({
        latitude: req.body.latitude,
        longitude: req.body.longitude,
        name: req.body.name,
        address: req.body.address,
        highestPriceKm: req.body.highestPriceKm,
      });
      res.json({ data: location });
    } catch (error) {
      next(error);
    }
  },

  async getCoverage(_req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await configService.getCoverage() });
    } catch (error) {
      next(error);
    }
  },

  async setCoverage(req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await configService.setCoverage(req.body) });
    } catch (error) {
      next(error);
    }
  },

  async deleteCoverage(_req: Request, res: Response, next: NextFunction) {
    try {
      await configService.deleteCoverage();
      res.json({ data: null });
    } catch (error) {
      next(error);
    }
  },
};
