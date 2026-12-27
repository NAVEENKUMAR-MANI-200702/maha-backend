import { NextFunction, Request, Response } from "express";
import { PublicUser, stripInternalAddressFields } from "../models/domain";
import { addressService } from "../services/addressService";
import { auditLogService } from "../services/auditLogService";
import { userService } from "../services/userService";

function sanitizeForCustomer(user: PublicUser, requesterRole?: string): PublicUser {
  if (requesterRole === "admin" || requesterRole === "delivery-agent") return user;
  return {
    ...user,
    addresses: Array.isArray(user.addresses)
      ? user.addresses.map((addr) => stripInternalAddressFields(addr))
      : user.addresses,
  };
}

export const userController = {
  async bootstrap(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.bootstrapOrGetMe({
        uid: req.auth!.uid,
        email: req.body.email ?? req.auth!.email,
        name: req.body.name ?? req.auth!.name,
        phoneNumber: req.body.phoneNumber ?? req.auth!.phoneNumber,
        photoURL: req.body.photoURL ?? req.auth!.photoURL,
        version: req.body.Version,
        notificationToken: req.body.notificationToken,
        provider: req.body.provider,
      });
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async completeProfile(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.completeOrUpdateProfile(
        req.auth!.uid,
        req.body,
      );
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async getMe(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.getMe(req.auth!.uid);
      res.json({ data: sanitizeForCustomer(user, user.role) });
    } catch (error) {
      next(error);
    }
  },

  async updateMe(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.updateMe(req.auth!.uid, req.body);
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async uploadProfileImage(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.uploadMyProfileImage(
        req.auth!.uid,
        req.body.imageDataUri,
      );
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async deleteMe(req: Request, res: Response, next: NextFunction) {
    try {
      await userService.deleteAccount(req.auth!.uid);
      res.json({ data: { deleted: true } });
    } catch (error) {
      next(error);
    }
  },

  async listAllUsers(req: Request, res: Response, next: NextFunction) {
    try {
      const includeAddresses = req.query.includeAddresses === "true";
      const users = await userService.listAllUsers(includeAddresses);
      res.json({ data: users });
    } catch (error) {
      next(error);
    }
  },

  async getUserById(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.getUserById(String(req.params.userId));
      res.json({ data: sanitizeForCustomer(user, req.auth!.user?.role) });
    } catch (error) {
      next(error);
    }
  },

  async updateRole(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = String(req.params.userId);
      const user = await userService.updateUserRole(userId, req.body.role);
      void auditLogService.record({
        action: "user.role_updated",
        entityType: "user",
        entityId: userId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Changed role of ${user.fullName || user.name || userId} to "${req.body.role}"`,
        meta: { role: req.body.role },
      });
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async blockUser(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = String(req.params.userId);
      const user = await userService.blockUser(userId, req.body.block);
      void auditLogService.record({
        action: req.body.block ? "user.blocked" : "user.unblocked",
        entityType: "user",
        entityId: userId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `${req.body.block ? "Blocked" : "Unblocked"} user ${user.fullName || user.name || userId}`,
        meta: { isBlocked: Boolean(req.body.block) },
      });
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async addAddress(req: Request, res: Response, next: NextFunction) {
    try {
      const { setAsDefault, ...address } = req.body;
      const user = await addressService.addAddress(
        String(req.params.userId),
        address,
        Boolean(setAsDefault),
      );
      res.status(201).json({ data: user ? sanitizeForCustomer(user, req.auth!.user?.role) : user });
    } catch (error) {
      next(error);
    }
  },

  async editAddress(req: Request, res: Response, next: NextFunction) {
    try {
      const { setAsDefault, updates } = req.body;
      const user = await addressService.editAddress(
        String(req.params.userId),
        String(req.params.addressId),
        updates,
        Boolean(setAsDefault),
      );
      res.json({ data: user ? sanitizeForCustomer(user, req.auth!.user?.role) : user });
    } catch (error) {
      next(error);
    }
  },

  async deleteAddress(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await addressService.deleteAddress(
        String(req.params.userId),
        String(req.params.addressId),
      );
      res.json({ data: user ? sanitizeForCustomer(user, req.auth!.user?.role) : user });
    } catch (error) {
      next(error);
    }
  },

  async setDefaultAddress(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await addressService.setDefaultAddress(
        String(req.params.userId),
        String(req.params.addressId),
      );
      res.json({ data: user ? sanitizeForCustomer(user, req.auth!.user?.role) : user });
    } catch (error) {
      next(error);
    }
  },

  async listPendingAddresses(_req: Request, res: Response, next: NextFunction) {
    try { res.json({ data: await addressService.listPendingAddresses() }); }
    catch (error) { next(error); }
  },

  async getApprovalPrices(req: Request, res: Response, next: NextFunction) {
    try {
      const prices = await addressService.getApprovalPrices(String(req.params.userId), String(req.params.addressId));
      res.json({ data: prices });
    } catch (error) {
      next(error);
    }
  },

  async updateAddressPricing(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = String(req.params.userId);
      const addressId = String(req.params.addressId);
      const result = await addressService.updateApprovedAddressPricing({
        userId,
        addressId,
        litrePrices: req.body.litrePrices,
        effectiveDate: req.body.effectiveDate,
        reviewedBy: { uid: req.auth!.uid, name: req.auth!.user?.name },
      });
      void auditLogService.record({
        action: "address.pricing_updated",
        entityType: "address",
        entityId: addressId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Updated future-only pricing for address "${result.address.customName}" from ${result.effectiveDate} (${result.updatedOrderCount} orders, ${result.updatedSlotCount} slots)`,
        meta: {
          userId,
          effectiveDate: result.effectiveDate,
          updatedOrderCount: result.updatedOrderCount,
          updatedSlotCount: result.updatedSlotCount,
        },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async assignAddressAgent(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = String(req.params.userId);
      const addressId = String(req.params.addressId);
      const result = await addressService.assignDefaultAgent({
        userId,
        addressId,
        agentId: req.body.agentId,
      });
      void auditLogService.record({
        action: "address.agent_assigned",
        entityType: "address",
        entityId: addressId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: result.agentName
          ? `Assigned default agent "${result.agentName}" to address "${result.address.customName}"`
          : `Cleared default delivery agent for address "${result.address.customName}"`,
        meta: { userId, agentId: req.body.agentId },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async reviewAddressApproval(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = String(req.params.userId);
      const addressId = String(req.params.addressId);
      const result = await addressService.reviewAddressApproval({
        userId,
        addressId,
        isApproved: req.body.isApproved,
        orderIds: req.body.orderIds ?? [],
        overrides: req.body.overrides,
        litrePrices: req.body.litrePrices,
        declineReasonCode: req.body.declineReasonCode,
        declineNote: req.body.declineNote,
        routeId: req.body.routeId,
        deliveryGroupId: req.body.deliveryGroupId,
        reviewedBy: { uid: req.auth!.uid, name: req.auth!.user?.name },
      });
      void auditLogService.record({
        action: `address.${req.body.isApproved}`,
        entityType: "address",
        entityId: addressId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `${req.body.isApproved === "approved" ? "Approved" : req.body.isApproved === "declined" ? "Declined" : "Updated"} address "${result.address.customName}" (${result.processedOrderIds.length} orders)`,
        meta: {
          userId,
          status: req.body.isApproved,
          processedOrderIds: result.processedOrderIds,
          addressChangeOrderIds: result.addressChangeOrderIds,
          ...(req.body.declineReasonCode ? { declineReasonCode: req.body.declineReasonCode } : {}),
        },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
