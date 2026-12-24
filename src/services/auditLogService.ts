import { randomUUID } from "node:crypto";
import { AdminAuditLog, AuditEntityType } from "../models/domain";
import {
  auditLogRepository,
  AuditLogPageResult,
  AuditLogQuery,
} from "../repositories/auditLogRepository";

export interface RecordAuditParams {
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  actorUid: string;
  actorName?: string;
  summary: string;
  meta?: Record<string, unknown>;
}

export const auditLogService = {
  async record(params: RecordAuditParams): Promise<void> {
    const entry: AdminAuditLog = {
      id: randomUUID(),
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      actorUid: params.actorUid,
      actorName: params.actorName?.trim() || params.actorUid,
      summary: params.summary,
      ...(params.meta ? { meta: params.meta } : {}),
      createdAt: new Date().toISOString(),
    };
    try {
      await auditLogRepository.insert(entry);
    } catch (error) {
      console.warn(
        "[AuditLog] Failed to record admin action:",
        params.action,
        error instanceof Error ? error.message : String(error),
      );
    }
  },

  listPage(query: AuditLogQuery): Promise<AuditLogPageResult> {
    return auditLogRepository.listPage(query);
  },

  listRecent(limit = 5): Promise<AdminAuditLog[]> {
    return auditLogRepository.listRecent(limit);
  },
};
