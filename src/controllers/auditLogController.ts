import { NextFunction, Request, Response } from "express";
import { AuditEntityType } from "../models/domain";
import { auditLogService } from "../services/auditLogService";

export const auditLogController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const page = req.query.page ? Number(req.query.page) : 1;
      const limit = req.query.limit ? Number(req.query.limit) : 25;
      const result = await auditLogService.listPage({
        page: Number.isFinite(page) && page > 0 ? page : 1,
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 25,
        action: typeof req.query.action === "string" && req.query.action ? req.query.action : undefined,
        entityType:
          typeof req.query.entityType === "string" && req.query.entityType
            ? (req.query.entityType as AuditEntityType)
            : undefined,
        actorUid:
          typeof req.query.actorUid === "string" && req.query.actorUid
            ? req.query.actorUid
            : undefined,
        from: typeof req.query.from === "string" && req.query.from ? req.query.from : undefined,
        to: typeof req.query.to === "string" && req.query.to ? req.query.to : undefined,
        search: typeof req.query.search === "string" ? req.query.search : undefined,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
