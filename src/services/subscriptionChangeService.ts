import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { ChangeRecord, DeliverySlot, Order, UserRole } from "../models/domain";
import {
  ChangeAlreadyRecordedError,
  OrderConflictError,
  orderRepository,
  withOrderRetry,
} from "../repositories/orderRepository";
import { userRepository } from "../repositories/userRepository";
import {
  ApplyOptions,
  applyDayChange,
  applyPlanChange,
  assertOrderAccess,
  assertOrderOpen,
  buildChangeRecord,
  ChangeSummary,
  countDeliveries,
  DayChange,
  sameTotal,
  scheduledTotalOf,
} from "../utils/subscriptionChange";
import { notificationService } from "./notificationService";

// Changes to a running subscription (plan v6, slice S2): day changes. One request is:
// read the order, check who and what, calculate with the pure rules, then save order,
// payment amount, agent-list rows and the history record in ONE transaction. A clash with
// another writer reads the order again and tries again (withOrderRetry). Messages to
// people come after the save, never inside the retry.

export interface ChangeParams {
  orderId: string;
  requesterUid: string;
  requesterRole: UserRole;
  /** 8-64 letters, digits and "-". The same id again is a replay: no second change. */
  requestId: string;
  /** What the person saw in the preview. Missing for the old /skip and /restore endpoints. */
  scheduleVersion?: number;
  totalPrice?: number;
  change: DayChange;
  /** Old endpoints only: see ApplyOptions. */
  lenient?: boolean;
}

export interface ChangeResult {
  order: Order;
  changed: boolean;
  replayed: boolean;
  summary: ChangeSummary;
}

const orderChanged = () =>
  new AppError(
    "This order was just changed. Please check it and try again.",
    409,
    "ORDER_CHANGED",
  );

/** The order as the save left it: the saved copy carries the revision it was read with, so it is one behind. */
const asStored = (saved: Order, read: Order): Order => ({
  ...saved,
  revision: (read.revision ?? 0) + 1,
});

function summaryOfRecord(record: ChangeRecord, order: Order): ChangeSummary {
  const now = countDeliveries(order);
  return {
    removed: record.removed ?? [],
    added: record.added ?? [],
    deliveriesBefore: record.deliveriesBefore ?? now,
    deliveriesAfter: record.deliveriesAfter ?? now,
    totalBefore: record.totalBefore,
    totalAfter: record.totalAfter,
  };
}

const slotText = (refs: { date: string; slot: DeliverySlot }[]) =>
  refs.map((ref) => `${ref.date} ${ref.slot}`).join(", ");

async function notifyAfterChange(order: Order, change: DayChange, summary: ChangeSummary) {
  try {
    const customer = await userRepository.getProfileById(order.userId);
    const userName = customer?.name ?? "User";
    const productNames = order.orderItems
      .map((item) => item.productName ?? item.productId)
      .join(", ");

    if (change.type === "skip") {
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Skipped`,
        body: `${userName} skipped ${productNames} ${slotText(summary.removed)}.`,
        type: "delivery_skipped",
        orderId: order.id,
      });
    } else if (change.type === "restore") {
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Restored`,
        body: `${userName} restored ${productNames} ${slotText(summary.added)}.`,
        type: "delivery_restored",
        orderId: order.id,
      });
      const routineDisplay =
        change.slots.length > 1 ? "morning & evening" : change.slots[0];
      await notificationService.notifyUser({
        userId: order.userId,
        userToken: customer?.notificationToken,
        title: "Delivery Restored ✅",
        body: `Your ${routineDisplay} delivery for ${change.date} has been restored.`,
        type: "delivery_restored",
        orderId: order.id,
        persistInApp: false,
      });
    } else if (change.type === "plan") {
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Plan Changed`,
        body: `${userName} changed the delivery plan of ${productNames} from ${change.fromDate}.`,
        type: "subscription_changed",
        orderId: order.id,
      });
    } else if (change.type === "add") {
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Added`,
        body: `${userName} added ${productNames} ${slotText(summary.added)}.`,
        type: "subscription_changed",
        orderId: order.id,
      });
    } else {
      await notificationService.notifyAdmins({
        title: `${userName} - Delivery Moved`,
        body: `${userName} moved ${productNames} ${slotText(summary.removed)} to ${change.toDate}.`,
        type: "subscription_changed",
        orderId: order.id,
      });
    }
  } catch (error) {
    console.warn("Change saved, but notifications failed:", error);
  }
}

interface AppliedChange {
  order: Order;
  summary: ChangeSummary;
  changed: boolean;
  /** What the history record adds to the common fields. */
  record: { fromDate?: string; toDate?: string; planBefore?: string; planAfter?: string };
}

/** Works out one change with the pure rules. Nothing is read from the clock here: `now` comes in. */
function applyChange(
  order: Order,
  change: DayChange,
  now: Date,
  options: ApplyOptions,
): AppliedChange {
  if (change.type === "plan") {
    const result = applyPlanChange(order, change, now);
    return {
      ...result,
      record: {
        fromDate: change.fromDate,
        planBefore: result.planBefore,
        planAfter: result.planAfter,
      },
    };
  }
  const result = applyDayChange(order, change, now, options);
  return {
    ...result,
    record: change.type === "move" ? { fromDate: change.fromDate, toDate: change.toDate } : {},
  };
}

async function loadForRequester(
  orderId: string,
  requesterUid: string,
  requesterRole: UserRole,
): Promise<Order> {
  const order = await orderRepository.getById(orderId);
  if (!order) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
  assertOrderAccess(order, requesterUid, requesterRole);
  return order;
}

export const subscriptionChangeService = {
  /** What a change would do, saving nothing. `scheduleVersion` and `summary.totalAfter` go with the confirm. */
  async preview(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
    change: DayChange;
  }): Promise<{ scheduleVersion: number; summary: ChangeSummary }> {
    const order = await loadForRequester(
      params.orderId,
      params.requesterUid,
      params.requesterRole,
    );
    assertOrderOpen(order);
    const { summary } = applyChange(order, params.change, new Date(), {});
    return { scheduleVersion: order.scheduleVersion ?? 0, summary };
  },

  async change(params: ChangeParams): Promise<ChangeResult> {
    const profile = await userRepository.getProfileById(params.requesterUid);
    const options: ApplyOptions = { lenient: params.lenient === true };

    const outcome = await withOrderRetry(async () => {
      const order = await loadForRequester(
        params.orderId,
        params.requesterUid,
        params.requesterRole,
      );

      // The same request again (a second tap, or a retry after a lost answer): no second change.
      const replay = async (current: Order): Promise<{ kind: "replayed"; result: ChangeResult }> => {
        const record = await orderRepository.getChange(params.orderId, params.requestId);
        if (!record) throw new OrderConflictError();
        return {
          kind: "replayed",
          result: {
            order: current,
            changed: false,
            replayed: true,
            summary: summaryOfRecord(record, current),
          },
        };
      };
      if (await orderRepository.getChange(params.orderId, params.requestId)) {
        return replay(order);
      }

      assertOrderOpen(order);
      if (
        params.scheduleVersion !== undefined &&
        params.scheduleVersion !== (order.scheduleVersion ?? 0)
      ) {
        throw orderChanged();
      }

      const now = new Date();
      const applied = applyChange(order, params.change, now, options);
      if (
        params.totalPrice !== undefined &&
        !sameTotal(params.totalPrice, applied.summary.totalAfter)
      ) {
        throw orderChanged();
      }
      if (!applied.changed) {
        return {
          kind: "unchanged" as const,
          result: {
            order,
            changed: false,
            replayed: false,
            summary: applied.summary,
          },
        };
      }

      const record = buildChangeRecord({
        id: params.requestId,
        order,
        type: params.change.type,
        now,
        requesterUid: params.requesterUid,
        requesterRole: params.requesterRole,
        requesterName: profile?.name,
        summary: applied.summary,
        ...applied.record,
      });
      const saveOptions = { previous: order, marker: orderRepository.changeItem(record) };
      const total = scheduledTotalOf(applied.order);
      try {
        if (total !== null && order.paymentId) {
          await orderRepository.saveOrderWithPaymentAmount(
            applied.order,
            order.paymentId,
            total,
            undefined,
            saveOptions,
          );
        } else {
          await orderRepository.saveOrder(applied.order, saveOptions);
        }
      } catch (error) {
        if (error instanceof ChangeAlreadyRecordedError) {
          // Only the history record clashed: the same tap was saved a moment ago.
          return replay((await orderRepository.getById(params.orderId)) ?? order);
        }
        throw error;
      }

      return {
        kind: "saved" as const,
        order,
        result: {
          order: asStored(applied.order, order),
          changed: true,
          replayed: false,
          summary: applied.summary,
        },
      };
    });

    if (outcome.kind === "saved") {
      await notifyAfterChange(outcome.order, params.change, outcome.result.summary);
    }
    return outcome.result;
  },

  /** The order's change history, newest first. Names of admins are for admins only. */
  async listChanges(params: {
    orderId: string;
    requesterUid: string;
    requesterRole: UserRole;
  }): Promise<Array<Omit<ChangeRecord, "byUid"> & { byUid?: string }>> {
    await loadForRequester(params.orderId, params.requesterUid, params.requesterRole);
    const records = await orderRepository.listChanges(params.orderId);
    if (params.requesterRole === "admin") return records;
    // Names are for admins only; the id of someone else (an admin) is hidden too.
    return records.map(({ byName: _byName, ...rest }) => {
      if (rest.byUid === params.requesterUid) return rest;
      const { byUid: _byUid, ...others } = rest;
      return others;
    });
  },

  /** A new request id for changes made by the server itself (the old endpoints). */
  newRequestId(): string {
    return randomUUID();
  },
};
