import { NextFunction, Request, Response } from "express";
import { changeOneTimeOrder } from "../services/oneTimeOrder";
import { orderService } from "../services/orderService";
import { subscriptionChangeService } from "../services/subscriptionChangeService";

export const orderController = {
  async listMyOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const limit = Number(req.query.limit ?? 20);
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
      const result = await orderService.listMyOrders(req.auth!.uid, limit, cursor);
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async listOrdersByUser(req: Request, res: Response, next: NextFunction) {
    try {
      const orders = await orderService.listAllOrdersForUser(String(req.params.userId));
      res.json({ data: orders });
    } catch (error) {
      next(error);
    }
  },

  async listAll(_req: Request, res: Response, next: NextFunction) {
    try {
      const orders = await orderService.listAllOrders();
      res.json({ data: orders });
    } catch (error) {
      next(error);
    }
  },

  async listPendingApprovals(_req: Request, res: Response, next: NextFunction) {
    try {
      const orders = await orderService.listPendingApprovals();
      res.json({ data: orders });
    } catch (error) {
      next(error);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.getOrderById(
        String(req.params.orderId),
        req.auth!.uid,
        req.auth!.user!.role,
      );
      res.json({ data: order });
    } catch (error) {
      next(error);
    }
  },

  async placeOneTime(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.placeOneTimeOrder(req.auth!.uid, req.body);
      res.status(201).json({ data: order });
    } catch (error) {
      next(error);
    }
  },

  async placeRecurring(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.placeRecurringOrder(req.auth!.uid, req.body);
      res.status(201).json({ data: order });
    } catch (error) {
      next(error);
    }
  },

  async quoteSubscriptionPrices(req: Request, res: Response, next: NextFunction) {
    try {
      const { addressId, item, eveningAddressId, eveningQuantityKey, bottlePlan } = req.body;
      const result = await orderService.quoteSubscriptionPrices(
        req.auth!.uid,
        addressId,
        item,
        eveningAddressId,
        false,
        bottlePlan,
        eveningQuantityKey,
      );
      res.json({
        data: {
          approved: result.approved,
          unitPrice: result.unitPrice,
          eveningUnitPrice: result.eveningUnitPrice,
          ...(result.bottlePlan ? { bottlePlan: result.bottlePlan } : {}),
        },
      });
    } catch (error) { next(error); }
  },

  async quoteHeldSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await orderService.quoteHeldSubscription(req.auth!.uid, String(req.params.orderId));
      res.json({ data: result.ready && result.next ? {
        ready: true, totalPrice: result.next.totalPrice, breakdown: result.breakdown,
        firstDelivery: result.firstDelivery,
        quote: orderService.subscriptionQuoteVersion(result),
      } : {
        ready: false,
        rejected: [result.order.address, result.order.eveningAddress].some((address) => address?.isApproved === "declined"),
      } });
    } catch (error) { next(error); }
  },

  async acceptSubscriptionPricing(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.acceptSubscriptionPricing(req.auth!.uid, String(req.params.orderId), req.body.quote);
      res.json({ data: order });
    } catch (error) { next(error); }
  },

  async markAsDelivered(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await orderService.markAsDelivered({
        orderId: String(req.params.orderId),
        delivererId: req.body.delivererId ?? req.auth!.uid,
        routineType: req.body.routineType,
        dateString: req.body.dateString,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async skipSlot(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await orderService.skipDeliverySlot({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
        routineType: req.body.routineType,
        selectedDate: req.body.selectedDate,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async restoreSlot(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await orderService.restoreDeliverySlot({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
        routineType: req.body.routineType,
        selectedDate: req.body.selectedDate,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async updateQuantity(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.updateOrderQuantity({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
        selectedSlotModify: req.body.selectedSlotModify,
        selectedDateModify: req.body.selectedDateModify,
        newQuantity: req.body.newQuantity,
        bottles: req.body.bottles,
      });
      res.json({ data: order });
    } catch (error) {
      next(error);
    }
  },

  async previewChange(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await subscriptionChangeService.preview({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
        change: req.body.change,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async applyChange(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await subscriptionChangeService.change({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
        requestId: req.body.requestId,
        scheduleVersion: req.body.scheduleVersion,
        totalPrice: req.body.totalPrice,
        change: req.body.change,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async listChanges(req: Request, res: Response, next: NextFunction) {
    try {
      const records = await subscriptionChangeService.listChanges({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
      });
      res.json({ data: records });
    } catch (error) {
      next(error);
    }
  },

  async changeOneTime(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await changeOneTimeOrder({
        ...req.body,
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
      });
      res.json({ data: order });
    } catch (error) {
      next(error);
    }
  },

  async cancelCompletely(req: Request, res: Response, next: NextFunction) {
    try {
      const order = await orderService.cancelOrderCompletely({
        orderId: String(req.params.orderId),
        requesterUid: req.auth!.uid,
        requesterRole: req.auth!.user!.role,
      });
      res.json({ data: order });
    } catch (error) {
      next(error);
    }
  },
};
