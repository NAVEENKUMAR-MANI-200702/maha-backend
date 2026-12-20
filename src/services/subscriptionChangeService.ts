import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { Address, ChangeRecord, DeliverySlot, Order, UserRole } from "../models/domain";
import {
  ChangeAlreadyRecordedError,
  OrderConflictError,
  orderRepository,
  withOrderRetry,
} from "../repositories/orderRepository";
import { userRepository } from "../repositories/userRepository";
import { ADDRESS_DECLINED_MESSAGE } from "../utils/pricing";
import {
  AddressQuote,
  AddressRecordFields,
  ApplyOptions,
  applyAddressChange,
  applyCancelAddress,
  applyDayChange,
  applyPlanChange,
  assertOrderAccess,
  assertOrderOpen,
  buildChangeRecord,
  ChangeSummary,
  countDeliveries,
  DayChange,
  isSameAddress,
  sameMapPoint,
  sameTotal,
  scheduledTotalOf,
  settleAddressRequest,
  SettleOutcome,
  sizesForAddressChange,
} from "../utils/subscriptionChange";
import { configService } from "./configService";
import { notificationService } from "./notificationService";
import {
  ADDRESS_NOT_FOUND_MESSAGE,
  buildOrderPricingSnapshot,
  priceOrder,
} from "./pricingService";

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
    ...(record.priceBefore !== undefined ? { priceBefore: record.priceBefore } : {}),
    ...(record.priceAfter !== undefined ? { priceAfter: record.priceAfter } : {}),
    ...(record.type === "address" && record.fromDate ? { firstDate: record.fromDate } : {}),
    ...(record.type === "address_requested" ? { needsApproval: true } : {}),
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
    } else if (change.type === "address") {
      await notificationService.notifyAdmins({
        title: summary.needsApproval
          ? `${userName} - Address Change Requested`
          : `${userName} - Delivery Address Changed`,
        body: summary.needsApproval
          ? `${userName} asked to deliver ${productNames} to a new address. It needs approval; deliveries continue to the current address until then.`
          : `${userName} changed the delivery address of ${productNames}.`,
        type: "subscription_changed",
        orderId: order.id,
      });
    } else if (change.type === "cancelAddress") {
      await notificationService.notifyAdmins({
        title: `${userName} - Address Change Cancelled`,
        body: `${userName} cancelled the request for a new delivery address for ${productNames}.`,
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
  /** What the history record adds to the common fields (and its type, when it is not the type of the change). */
  record: Partial<AddressRecordFields> & {
    toDate?: string;
    planBefore?: string;
    planAfter?: string;
  };
}

const addressTooFar = () =>
  new AppError(
    "We do not deliver to this address. Your current address stays the same.",
    422,
    "ADDRESS_TOO_FAR",
  );

/**
 * What a new address means for the order: the saved address, and (when its map point is not
 * the order's) the delivery area and the prices at the new distance, from today's product
 * prices (D26). Too far, or outside the area, is refused and nothing is changed (D23).
 */
async function quoteAddress(order: Order, address: Address, now: Date): Promise<AddressQuote> {
  if (sameMapPoint(order.address, address)) return { address, pricing: null };

  try {
    await configService.matchCoverageArea(address);
  } catch (error) {
    if ((error as { code?: string }).code === "ADDRESS_OUTSIDE_COVERAGE") throw addressTooFar();
    throw error;
  }

  const item = order.orderItems[0];
  const ownSize = String(item.quantityKey ?? item.quantity);
  let priced;
  try {
    priced = await priceOrder(
      order.userId,
      address.id,
      sizesForAddressChange(order, now).map((size) => ({
        productId: item.productId,
        quantityKey: size,
        quantity: size,
        price: 0,
        totalPrice: 0,
      })),
    );
  } catch (error) {
    if ((error as { code?: string }).code === "DELIVERY_UNAVAILABLE") throw addressTooFar();
    throw error;
  }
  const own = priced.items.find((pricedItem) => pricedItem.quantityKey === ownSize);
  const product = priced.products.get(item.productId);
  if (!own || !product) {
    throw new AppError("This item or size is no longer available.", 400, "QUANTITY_UNAVAILABLE");
  }
  return {
    address,
    pricing: {
      price: own.price,
      ...(own.basePrice !== undefined ? { basePrice: own.basePrice } : {}),
      snapshot: buildOrderPricingSnapshot(product, priced.distanceKm, priced.center),
    },
  };
}

async function applyAddress(
  order: Order,
  change: { addressId: string },
  now: Date,
  actor: { uid: string; role: UserRole },
): Promise<AppliedChange> {
  const address = await userRepository.getAddressById(order.userId, change.addressId);
  if (!address) throw new AppError(ADDRESS_NOT_FOUND_MESSAGE, 404, "ADDRESS_NOT_FOUND");
  if (address.isApproved === "declined") {
    throw new AppError(ADDRESS_DECLINED_MESSAGE, 400, "ADDRESS_DECLINED");
  }
  if (isSameAddress(order.address, address)) {
    // The current address picked again takes a waiting request back.
    if (order.pendingAddressChange) return applyCancelAddress(order, now);
    throw new AppError("This is already the delivery address.", 400, "SAME_ADDRESS");
  }
  return applyAddressChange(order, await quoteAddress(order, address, now), now, actor);
}

/** Works out one change with the pure rules. Nothing is read from the clock here: `now` comes in. */
async function applyChange(
  order: Order,
  change: DayChange,
  now: Date,
  options: ApplyOptions,
  actor: { uid: string; role: UserRole },
): Promise<AppliedChange> {
  if (change.type === "address") return applyAddress(order, change, now, actor);
  if (change.type === "cancelAddress") return applyCancelAddress(order, now);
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

/** Order, payment amount, agent-list rows and the history record in one transaction. */
async function saveWithRecord(previous: Order, next: Order, record: ChangeRecord) {
  const saveOptions = { previous, marker: orderRepository.changeItem(record) };
  const total = scheduledTotalOf(next);
  if (total !== null && previous.paymentId) {
    await orderRepository.saveOrderWithPaymentAmount(
      next,
      previous.paymentId,
      total,
      undefined,
      saveOptions,
    );
  } else {
    await orderRepository.saveOrder(next, saveOptions);
  }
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
    const { summary } = await applyChange(order, params.change, new Date(), {}, {
      uid: params.requesterUid,
      role: params.requesterRole,
    });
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
      const applied = await applyChange(order, params.change, now, options, {
        uid: params.requesterUid,
        role: params.requesterRole,
      });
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

      const { type: recordType, ...recordFields } = applied.record;
      const record = buildChangeRecord({
        id: params.requestId,
        order,
        type: recordType ?? (params.change.type as ChangeRecord["type"]),
        now,
        requesterUid: params.requesterUid,
        requesterRole: params.requesterRole,
        requesterName: profile?.name,
        summary: applied.summary,
        ...recordFields,
      });
      try {
        await saveWithRecord(order, applied.order, record);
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
        // A waiting address: the admin may have approved it while this was being saved.
        requestedAddressId:
          applied.record.type === "address_requested" && params.change.type === "address"
            ? params.change.addressId
            : undefined,
        result: {
          order: asStored(applied.order, order),
          changed: true,
          replayed: false,
          summary: applied.summary,
        },
      };
    });

    if (outcome.kind === "saved") {
      let result = outcome.result;
      if (outcome.requestedAddressId) {
        const fresh = await userRepository.getAddressById(
          outcome.order.userId,
          outcome.requestedAddressId,
        );
        if (fresh?.isApproved === "approved" || fresh?.isApproved === "declined") {
          const settled = await subscriptionChangeService.settlePendingAddress({
            orderId: params.orderId,
            address: fresh,
            decision: fresh.isApproved,
            reviewer: { uid: params.requesterUid, role: params.requesterRole, name: profile?.name },
          });
          if (settled !== "none") {
            const current = await orderRepository.getById(params.orderId);
            result = {
              ...result,
              order: current ?? result.order,
              summary: { ...result.summary, needsApproval: false },
            };
          }
        }
      }
      await notifyAfterChange(outcome.order, params.change, result.summary);
      return result;
    }
    return outcome.result;
  },

  /**
   * An admin approved or declined an address that a running order waits for (or the address was
   * approved while the request was saved). Settles the request in its own save, with its own
   * history record. "none" when the order has no request for this address. The pure rules are
   * in `settleAddressRequest`.
   */
  async settlePendingAddress(params: {
    orderId: string;
    address: Address;
    decision: "approved" | "declined";
    reviewer?: { uid?: string; role?: UserRole; name?: string };
  }): Promise<SettleOutcome | "none"> {
    return withOrderRetry(async () => {
      const order = await orderRepository.getById(params.orderId);
      if (!order) return "none" as const;
      const now = new Date();
      const settled = settleAddressRequest(order, params.address, params.decision, now);
      if (!settled) return "none" as const;
      const { type, ...fields } = settled.record;
      const record = buildChangeRecord({
        id: randomUUID(),
        order,
        type: type as ChangeRecord["type"],
        now,
        requesterUid: params.reviewer?.uid ?? "admin",
        requesterRole: params.reviewer?.role ?? "admin",
        requesterName: params.reviewer?.name,
        summary: settled.summary,
        ...fields,
      });
      await saveWithRecord(order, settled.order, record);
      return settled.outcome;
    });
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
