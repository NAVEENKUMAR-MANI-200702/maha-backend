import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { DailyDispatch, DeliverySlot, DispatchStatus } from "../models/domain";
import { routeRepository } from "../repositories/routeRepository";

const ALLOWED_TRANSITIONS: Record<DispatchStatus, DispatchStatus[]> = {
  draft: ["preparing", "ready"],
  preparing: ["ready", "draft"],
  ready: ["dispatched", "preparing"],
  dispatched: ["in_progress", "completed"],
  in_progress: ["completed"],
  completed: ["reconciled", "in_progress"],
  reconciled: ["in_progress"],
};

export const dispatchService = {
  list(filter: { date?: string; slot?: DeliverySlot; routeId?: string; status?: string }) {
    return routeRepository.listDispatches(filter);
  },

  async updateStatus(params: {
    dispatchId: string;
    nextStatus: DispatchStatus;
    actorUid: string;
    actorName: string;
    note?: string;
  }) {
    const existing = await routeRepository.getDispatchById(params.dispatchId);
    if (!existing) throw new AppError("Dispatch record not found", 404, "DISPATCH_NOT_FOUND");

    if (existing.status === params.nextStatus) return existing;
    const allowed = ALLOWED_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(params.nextStatus)) {
      throw new AppError(
        `Cannot transition dispatch from "${existing.status}" to "${params.nextStatus}".`,
        409,
        "INVALID_DISPATCH_TRANSITION",
      );
    }

    const now = new Date().toISOString();
    const reopening =
      (existing.status === "completed" || existing.status === "reconciled") &&
      params.nextStatus === "in_progress";

    const updated: DailyDispatch = {
      ...existing,
      status: params.nextStatus,
      preparedAt: params.nextStatus === "preparing" ? (existing.preparedAt ?? now) : existing.preparedAt,
      dispatchedAt: params.nextStatus === "dispatched" ? (existing.dispatchedAt ?? now) : existing.dispatchedAt,
      completedAt: params.nextStatus === "completed" ? now : existing.completedAt,
      reconciledAt: params.nextStatus === "reconciled" ? now : existing.reconciledAt,
      amendments:
        reopening || params.note
          ? [
              ...(existing.amendments ?? []),
              {
                id: randomUUID(),
                at: now,
                byUid: params.actorUid,
                byName: params.actorName,
                note: params.note?.trim() || `Reopened dispatch to ${params.nextStatus}`,
              },
            ]
          : existing.amendments,
      version: (existing.version ?? 1) + 1,
      updatedAt: now,
    };

    return routeRepository.saveDispatch(updated);
  },

  async amend(params: {
    dispatchId: string;
    note: string;
    orderId?: string;
    actorUid: string;
    actorName: string;
  }) {
    const existing = await routeRepository.getDispatchById(params.dispatchId);
    if (!existing) throw new AppError("Dispatch record not found", 404, "DISPATCH_NOT_FOUND");
    const now = new Date().toISOString();
    const orderIds =
      params.orderId && !existing.orderIds.includes(params.orderId)
        ? [...existing.orderIds, params.orderId]
        : existing.orderIds;
    const updated: DailyDispatch = {
      ...existing,
      orderIds,
      amendments: [
        ...(existing.amendments ?? []),
        {
          id: randomUUID(),
          at: now,
          byUid: params.actorUid,
          byName: params.actorName,
          note: params.note.trim(),
          ...(params.orderId ? { orderId: params.orderId } : {}),
        },
      ],
      version: (existing.version ?? 1) + 1,
      updatedAt: now,
    };
    return routeRepository.saveDispatch(updated);
  },
};
