import { Document, Filter } from "mongodb";
import { collection } from "../config/mongodb";
import { AdminAuditLog, AuditEntityType } from "../models/domain";
import { clean } from "./mongoRepository";

export interface AuditLogQuery {
  page: number;
  limit: number;
  action?: string;
  entityType?: AuditEntityType;
  actorUid?: string;
  from?: string;
  to?: string;
  search?: string;
}

export interface AuditLogPageResult {
  items: AdminAuditLog[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const auditLogRepository = {
  async insert(entry: AdminAuditLog): Promise<void> {
    await (await collection("auditLogs")).insertOne({ ...entry });
  },

  async listRecent(limit = 5): Promise<AdminAuditLog[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = await (await collection("auditLogs"))
      .find({})
      .sort({ createdAt: -1, id: -1 })
      .limit(safeLimit)
      .toArray();
    return rows.map((row) => clean<AdminAuditLog>(row)!);
  },

  async listPage(query: AuditLogQuery): Promise<AuditLogPageResult> {
    const clauses: Filter<Document>[] = [];
    if (query.action) clauses.push({ action: query.action });
    if (query.entityType) clauses.push({ entityType: query.entityType });
    if (query.actorUid) clauses.push({ actorUid: query.actorUid });

    if (query.from || query.to) {
      const range: Record<string, string> = {};
      if (query.from) range.$gte = `${query.from}T00:00:00.000Z`;
      if (query.to) range.$lte = `${query.to}T23:59:59.999Z`;
      clauses.push({ createdAt: range });
    }

    const trimmedSearch = query.search?.trim();
    if (trimmedSearch) {
      const rx = escapeRegex(trimmedSearch);
      clauses.push({
        $or: [
          { summary: { $regex: rx, $options: "i" } },
          { action: { $regex: rx, $options: "i" } },
          { actorName: { $regex: rx, $options: "i" } },
          { entityId: { $regex: rx, $options: "i" } },
        ],
      });
    }

    const filter: Filter<Document> =
      clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0] : { $and: clauses };

    const safeLimit = Math.max(1, Math.min(100, Math.floor(query.limit)));
    const safePage = Math.max(1, Math.floor(query.page));
    const skip = (safePage - 1) * safeLimit;

    const col = await collection("auditLogs");
    const [rows, total] = await Promise.all([
      col
        .find(filter)
        .sort({ createdAt: -1, id: -1 })
        .skip(skip)
        .limit(safeLimit)
        .toArray(),
      col.countDocuments(filter),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    return {
      items: rows.map((row) => clean<AdminAuditLog>(row)!),
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: skip + rows.length < total,
    };
  },
};
