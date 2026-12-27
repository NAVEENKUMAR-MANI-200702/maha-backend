import { randomUUID } from "node:crypto";
import { AlertSeverity, AlertStatus, OperationalAlert } from "../models/domain";
import { routeRepository } from "../repositories/routeRepository";

export const alertService = {
  async emit(params: {
    type: string;
    severity: AlertSeverity;
    title: string;
    body: string;
    dedupeKey?: string;
    routeId?: string | null;
    addressId?: string | null;
    orderId?: string | null;
  }): Promise<OperationalAlert | null> {
    const now = new Date().toISOString();
    try {
      return await routeRepository.upsertAlert({
        id: randomUUID(),
        type: params.type,
        severity: params.severity,
        status: "open",
        title: params.title,
        body: params.body,
        ...(params.dedupeKey ? { dedupeKey: params.dedupeKey } : {}),
        routeId: params.routeId ?? null,
        addressId: params.addressId ?? null,
        orderId: params.orderId ?? null,
        readByUids: [],
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      console.warn(
        "[OperationalAlert] Failed to persist alert:",
        params.type,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  },

  list(filter: { status?: AlertStatus; severity?: AlertSeverity; limit?: number }) {
    return routeRepository.listAlerts(filter);
  },

  countOpen() {
    return routeRepository.countOpenAlerts();
  },

  async markRead(alertId: string, actorUid: string) {
    const existing = await routeRepository.getAlertById(alertId);
    if (!existing) return null;
    const readByUids = [...new Set([...(existing.readByUids ?? []), actorUid])];
    return routeRepository.updateAlert(alertId, { readByUids, updatedAt: new Date().toISOString() });
  },

  async acknowledge(alertId: string, actorUid: string) {
    const existing = await routeRepository.getAlertById(alertId);
    if (!existing) return null;
    const now = new Date().toISOString();
    return routeRepository.updateAlert(alertId, {
      status: "acknowledged",
      acknowledgedBy: actorUid,
      acknowledgedAt: now,
      readByUids: [...new Set([...(existing.readByUids ?? []), actorUid])],
      updatedAt: now,
    });
  },

  async resolve(alertId: string, actorUid: string) {
    const existing = await routeRepository.getAlertById(alertId);
    if (!existing) return null;
    const now = new Date().toISOString();
    return routeRepository.updateAlert(alertId, {
      status: "resolved",
      resolvedBy: actorUid,
      resolvedAt: now,
      updatedAt: now,
    });
  },
};
