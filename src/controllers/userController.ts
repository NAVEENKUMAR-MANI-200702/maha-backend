import { NextFunction, Request, Response } from "express";
import { addressService } from "../services/addressService";
import { userService } from "../services/userService";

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
      res.json({ data: user });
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
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async updateRole(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.updateUserRole(
        String(req.params.userId),
        req.body.role,
      );
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async blockUser(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await userService.blockUser(
        String(req.params.userId),
        req.body.block,
      );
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
      res.status(201).json({ data: user });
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
      res.json({ data: user });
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
      res.json({ data: user });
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
      res.json({ data: user });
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

  async reviewAddressApproval(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await addressService.reviewAddressApproval({
        userId: String(req.params.userId),
        addressId: String(req.params.addressId),
        isApproved: req.body.isApproved,
        orderIds: req.body.orderIds ?? [],
        overrides: req.body.overrides,
        litrePrices: req.body.litrePrices,
        reviewedBy: { uid: req.auth!.uid, name: req.auth!.user?.name },
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },
};
