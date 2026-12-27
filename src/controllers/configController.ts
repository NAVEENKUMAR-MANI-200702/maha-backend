import { NextFunction, Request, Response } from "express";
import { auditLogService } from "../services/auditLogService";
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
      void auditLogService.record({
        action: "config.hub_updated",
        entityType: "config",
        entityId: "hub-location",
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Updated hub location (${location.name || "Hub"}, highestPriceKm: ${location.highestPriceKm ?? "unset"})`,
        meta: { latitude: location.latitude, longitude: location.longitude, highestPriceKm: location.highestPriceKm },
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
      const coverage = await configService.setCoverage(req.body);
      void auditLogService.record({
        action: "config.coverage_updated",
        entityType: "config",
        entityId: "coverage",
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: "Updated delivery coverage GeoJSON polygon",
      });
      res.json({ data: coverage });
    } catch (error) {
      next(error);
    }
  },

  async deleteCoverage(req: Request, res: Response, next: NextFunction) {
    try {
      await configService.deleteCoverage();
      void auditLogService.record({
        action: "config.coverage_deleted",
        entityType: "config",
        entityId: "coverage",
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: "Cleared delivery coverage polygon",
      });
      res.json({ data: null });
    } catch (error) {
      next(error);
    }
  },
};
