import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { DeliveryGroup, DeliveryGroupType } from "../models/domain";
import { routeRepository } from "../repositories/routeRepository";
import { toValidGeoPoint } from "../utils/routeLogistics";

export const deliveryGroupService = {
  async list(includeInactive = false) {
    const [groups, addresses] = await Promise.all([
      routeRepository.listGroups(includeInactive),
      routeRepository.listApprovedAddresses(),
    ]);
    const memberCounts = new Map<string, number>();
    const routeBreakdown = new Map<string, Set<string>>();
    for (const addr of addresses) {
      if (!addr.deliveryGroupId) continue;
      memberCounts.set(addr.deliveryGroupId, (memberCounts.get(addr.deliveryGroupId) ?? 0) + 1);
      if (addr.routeId) {
        const set = routeBreakdown.get(addr.deliveryGroupId) ?? new Set<string>();
        set.add(addr.routeId);
        routeBreakdown.set(addr.deliveryGroupId, set);
      }
    }
    return groups.map((g) => ({
      ...g,
      memberCount: memberCounts.get(g.id) ?? 0,
      routeIds: [...(routeBreakdown.get(g.id) ?? [])],
    }));
  },

  async create(input: {
    name: string;
    type: DeliveryGroupType;
    locality: string;
    postalCode?: string | null;
    latitude?: string | null;
    longitude?: string | null;
    deliveryInstructions?: string | null;
    estimatedServiceTimeMin?: number;
  }): Promise<DeliveryGroup> {
    const now = new Date().toISOString();
    const group: DeliveryGroup = {
      id: randomUUID(),
      name: input.name.trim(),
      type: input.type,
      locality: input.locality.trim(),
      postalCode: input.postalCode?.trim() || null,
      latitude: input.latitude?.trim() || null,
      longitude: input.longitude?.trim() || null,
      geoPoint: toValidGeoPoint(input.latitude, input.longitude),
      deliveryInstructions: input.deliveryInstructions?.trim() || null,
      estimatedServiceTimeMin: input.estimatedServiceTimeMin ?? 4,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    return routeRepository.createGroup(group);
  },

  async update(groupId: string, patch: Partial<DeliveryGroup>): Promise<DeliveryGroup> {
    const existing = await routeRepository.getGroupById(groupId);
    if (!existing) throw new AppError("Delivery group not found", 404, "GROUP_NOT_FOUND");
    const lat = patch.latitude !== undefined ? patch.latitude : existing.latitude;
    const lng = patch.longitude !== undefined ? patch.longitude : existing.longitude;
    const updated = await routeRepository.updateGroup(groupId, {
      ...patch,
      geoPoint: toValidGeoPoint(lat, lng),
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new AppError("Delivery group not found", 404, "GROUP_NOT_FOUND");
    return updated;
  },

  async assignMembers(params: {
    groupId: string | null;
    members: { userId: string; addressId: string }[];
  }) {
    if (params.groupId) {
      const group = await routeRepository.getGroupById(params.groupId);
      if (!group) throw new AppError("Delivery group not found", 404, "GROUP_NOT_FOUND");
    }
    const now = new Date().toISOString();
    for (const m of params.members) {
      await routeRepository.patchAddressInternal(m.userId, m.addressId, {
        deliveryGroupId: params.groupId,
        updatedAt: now,
      });
    }
    return { updatedCount: params.members.length, groupId: params.groupId };
  },
};
