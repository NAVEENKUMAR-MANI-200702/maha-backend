import { NextFunction, Request, Response } from "express";
import { DeliverySlot } from "../models/domain";
import { routeRepository } from "../repositories/routeRepository";
import { auditLogService } from "../services/auditLogService";
import { routeService } from "../services/routeService";
import { businessToday } from "../utils/schedule";

const actorOf = (req: Request) => ({
  uid: req.auth!.uid,
  name: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
});

export const routeController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await routeService.listRoutesSummary({
        date: typeof req.query.date === "string" ? req.query.date : undefined,
        includeArchived: req.query.includeArchived === "true",
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async listUnassigned(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await routeService.listUnassigned({
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        locality: typeof req.query.locality === "string" ? req.query.locality : undefined,
        invalidOnly: req.query.invalidOnly === "true",
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async suggest(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await routeService.suggestRoutes({
        userId: typeof req.query.userId === "string" ? req.query.userId : undefined,
        addressId: typeof req.query.addressId === "string" ? req.query.addressId : undefined,
        lat: req.query.lat !== undefined ? Number(req.query.lat) : undefined,
        lng: req.query.lng !== undefined ? Number(req.query.lng) : undefined,
        locality: typeof req.query.locality === "string" ? req.query.locality : undefined,
        postalCode: typeof req.query.postalCode === "string" ? req.query.postalCode : undefined,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const route = await routeService.createRoute(req.body);
      const actor = actorOf(req);
      void auditLogService.record({
        action: "route.create",
        entityType: "route",
        entityId: route.id,
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Created route ${route.code} — ${route.name}`,
      });
      res.status(201).json({ data: route });
    } catch (error) {
      next(error);
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const route = await routeService.updateRoute(String(req.params.routeId), req.body);
      const actor = actorOf(req);
      void auditLogService.record({
        action: "route.update",
        entityType: "route",
        entityId: route.id,
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Updated route ${route.code} (${Object.keys(req.body ?? {}).join(", ")})`,
      });
      res.json({ data: route });
    } catch (error) {
      next(error);
    }
  },

  async archive(req: Request, res: Response, next: NextFunction) {
    try {
      const route = await routeService.archiveRoute(String(req.params.routeId));
      const actor = actorOf(req);
      void auditLogService.record({
        action: "route.archive",
        entityType: "route",
        entityId: route.id,
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Archived route ${route.code}`,
      });
      res.json({ data: route });
    } catch (error) {
      next(error);
    }
  },

  async getManifest(req: Request, res: Response, next: NextFunction) {
    try {
      const slot =
        req.query.slot === "morning" || req.query.slot === "evening" ? req.query.slot : "both";
      const result = await routeService.getManifest({
        routeId: String(req.params.routeId),
        date: typeof req.query.date === "string" ? req.query.date : undefined,
        slot,
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        locality: typeof req.query.locality === "string" ? req.query.locality : undefined,
        onlyScheduled: req.query.onlyScheduled === "true",
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 100,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async transferAddresses(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = actorOf(req);
      const result = await routeService.transferAddresses({
        toRouteId: req.body.toRouteId,
        addressTargets: req.body.addressIds,
        slotScope: req.body.slotScope,
        effectiveDate: req.body.effectiveDate,
        changeReason: req.body.changeReason,
        requestId: req.body.requestId,
        actorUid: actor.uid,
        actorName: actor.name,
      });
      void auditLogService.record({
        action: "route.bulk_transfer",
        entityType: "route",
        entityId: result.toRouteId,
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Transferred ${result.movedCount} address(es) to ${result.toRouteCode} effective ${result.effectiveDate} (${result.slotScope})`,
        meta: { ...result, requestId: req.body.requestId },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async listPendingAssignments(_req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await routeRepository.listPendingAssignments(businessToday()) });
    } catch (error) {
      next(error);
    }
  },

  async listAssignmentHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const addressId = String(req.query.addressId || "");
      res.json({ data: addressId ? await routeRepository.listAssignmentsForAddress(addressId) : [] });
    } catch (error) {
      next(error);
    }
  },

  async cancelAssignment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await routeService.cancelScheduledAssignment(String(req.params.assignmentId));
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async suggestRebalance(req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await routeService.suggestRebalance(req.body) });
    } catch (error) {
      next(error);
    }
  },

  async autoClusterPreview(req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await routeService.autoClusterPreview(req.body) });
    } catch (error) {
      next(error);
    }
  },

  async autoClusterCommit(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = actorOf(req);
      const result = await routeService.autoClusterCommit({
        ...req.body,
        actorUid: actor.uid,
        actorName: actor.name,
      });
      void auditLogService.record({
        action: "route.auto_cluster_commit",
        entityType: "route",
        entityId: "cluster",
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Auto-clustered ${result.assignedCount} addresses across ${result.routes.length} routes`,
      });
      res.status(201).json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async optimizePreview(req: Request, res: Response, next: NextFunction) {
    try {
      const rawProvider = req.body?.provider ?? req.query?.provider;
      const preferred =
        rawProvider === "osrm-self-hosted" ||
        rawProvider === "vroom-self-hosted" ||
        rawProvider === "haversine-nn-2opt"
          ? rawProvider
          : undefined;
      res.json({ data: await routeService.optimizePreview(String(req.params.routeId), preferred) });
    } catch (error) {
      next(error);
    }
  },

  async reorderStops(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = actorOf(req);
      const result = await routeService.reorderStops({
        routeId: String(req.params.routeId),
        orderedMembers: req.body.orderedMembers,
      });
      void auditLogService.record({
        action: "route.reorder_stops",
        entityType: "route",
        entityId: String(req.params.routeId),
        actorUid: actor.uid,
        actorName: actor.name,
        summary: `Reordered ${result.updatedCount} stops on route ${req.params.routeId}`,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async getWeights(_req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await routeService.getWorkloadWeights() });
    } catch (error) {
      next(error);
    }
  },

  async updateWeights(req: Request, res: Response, next: NextFunction) {
    try {
      res.json({ data: await routeService.updateWorkloadWeights(req.body) });
    } catch (error) {
      next(error);
    }
  },

  async generateDispatch(req: Request, res: Response, next: NextFunction) {
    try {
      const dispatch = await routeService.generateDispatch({
        date: req.body.date,
        slot: req.body.slot as DeliverySlot,
        routeId: req.body.routeId,
      });
      res.status(201).json({ data: dispatch });
    } catch (error) {
      next(error);
    }
  },
};
