import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { TABLE_NAME } from "../config/dynamodb";
import { AppError } from "../middleware/errorHandler";
import { Address, AddressApprovalStatus, Order } from "../models/domain";
import { addressKeys } from "../models/dynamoKeys";
import { TransactItem } from "../repositories/baseRepository";
import {
  orderPut,
  orderRepository,
  orderTransact,
} from "../repositories/orderRepository";
import { userRepository } from "../repositories/userRepository";
import { activateApprovedOrder, ADDRESS_DECLINED_MESSAGE } from "../utils/pricing";
import { ChangeSummary, SettleOutcome } from "../utils/subscriptionChange";
import { businessToday } from "../utils/schedule";
import { configService } from "./configService";
import { notificationService } from "./notificationService";
import {
  sendChangeMessages,
  settledAddressMessage,
  subscriptionChangeService,
} from "./subscriptionChangeService";

const samePoint = (a: Address, b: Address) =>
  Number(a.latitude) === Number(b.latitude) &&
  Number(a.longitude) === Number(b.longitude);

interface SettledRequest {
  orderId: string;
  outcome: SettleOutcome;
  order: Order;
  summary: ChangeSummary;
}

/**
 * Settles every running order whose waiting request is for this address. Each order has its
 * own save, so one that is busy or fails does not stop the others (a repeat of the same
 * decision finishes it). Returns the ids of the orders that were settled.
 */
async function settleWaitingRequests(
  userId: string,
  address: Address,
  decision: AddressApprovalStatus,
  reviewedBy?: { uid: string; name?: string },
): Promise<{ settled: string[]; results: SettledRequest[] }> {
  const settled: string[] = [];
  const results: SettledRequest[] = [];
  if (decision !== "approved" && decision !== "declined") return { settled, results };
  const waiting = await ordersWithRequestFor(userId, address.id);
  for (const order of waiting) {
    try {
      const outcome = await subscriptionChangeService.settlePendingAddressDetailed({
        orderId: order.id,
        address,
        decision,
        reviewer: { uid: reviewedBy?.uid, role: "admin", name: reviewedBy?.name },
      });
      if (outcome !== "none") {
        settled.push(order.id);
        results.push({ ...outcome, orderId: order.id });
      }
    } catch (error) {
      console.warn(
        `Address ${decision}, but the waiting request of order ${order.id} was not settled:`,
        (error as { code?: string })?.code ?? (error as Error)?.name,
      );
    }
  }
  return { settled, results };
}

/**
 * The customer's messages after an admin decided on an address. The plain message is for the
 * address itself and for new orders that were waiting for it. A running order with a waiting
 * request gets its own message (plan v6 S6): applied, declined or nothing left to change. These
 * are stored in the customer's list because the customer waits for them.
 */
async function notifyAddressDecision(
  userId: string,
  address: Address,
  decision: AddressApprovalStatus,
  processedOrderIds: string[],
  requestResults: SettledRequest[],
  activationDates: number[],
  adminName?: string,
) {
  const isApproved = decision === "approved";
  const isDeclined = decision === "declined";
  const firstActivationDate = activationDates.length ? Math.min(...activationDates) : null;
  const cancelled = isDeclined && processedOrderIds.length > 0;

  // The plain message and every order's pair of messages run at the same time (each handles its
  // own errors), so the reply waits for the slowest one and not for the sum.
  const sends: Promise<unknown>[] = [];

  if (processedOrderIds.length > 0 || requestResults.length === 0) {
    const title = isApproved
      ? "Address Approved ✅"
      : cancelled
        ? "Order cancelled: delivery unavailable"
        : isDeclined
          ? "Address not approved"
          : "Address approval updated";
    const body = isApproved
      ? firstActivationDate
        ? `Your address is approved. Your orders will start from ${dayjs(businessToday(new Date(firstActivationDate))).format("DD MMM YYYY")}.`
        : "Your address has been approved."
      : isDeclined
        ? ADDRESS_DECLINED_MESSAGE
        : "Your address is waiting for approval.";

    sends.push(
      (async () => {
        try {
          const customer = await userRepository.getProfileById(userId);
          await notificationService.notifyUser({
            userId,
            userToken: customer?.notificationToken,
            title,
            body,
            type: isDeclined ? "address_declined" : "address_approval",
            addressId: address.id,
            orderIds: processedOrderIds,
          });
        } catch (error) {
          console.warn("Address approval notification failed:", error);
        }
      })(),
    );
  }

  for (const result of requestResults) {
    sends.push(
      sendChangeMessages({
        order: result.order,
        message: settledAddressMessage(result.outcome, result.order, result.summary, address.id),
        adminName,
      }),
    );
  }
  await Promise.allSettled(sends);
}

const addressInUse = () =>
  new AppError(
    "An order is waiting for approval of this address. Please wait, or use another address.",
    409,
    "ADDRESS_IN_USE",
  );

/** Running orders with a waiting request for this address (an admin has to decide). */
async function ordersWithRequestFor(uid: string, addressId: string): Promise<Order[]> {
  const orders = await orderRepository.listAllByUser(uid);
  return orders.filter((order) => order.pendingAddressChange?.address?.id === addressId);
}

/**
 * Orders that wait for an admin to approve this address: a new order that was placed with it
 * (D25, F1, F3) and running orders with a request for it. Their pin and the address itself
 * must not move or disappear meanwhile.
 */
async function ordersWaitingForAddress(uid: string, addressId: string): Promise<Order[]> {
  const orders = await orderRepository.listAllByUser(uid);
  return orders.filter(
    (order) =>
      (order.pendingAddressChange?.address?.id === addressId &&
        (order.status === "pending" || order.status === "in-progress")) ||
      (order.status === "pending" &&
        order.address?.id === addressId &&
        (order.address?.isApproved ?? "pending") === "pending"),
  );
}

export const addressService = {
  async addAddress(
    uid: string,
    addressInput: Omit<Address, "id" | "isApproved" | "createdAt" | "updatedAt">,
    setAsDefault = false,
  ) {
    const area = await configService.matchCoverageArea(addressInput);
    const existingAddresses = await userRepository.getAddresses(uid);
    const shouldBeDefault = setAsDefault || existingAddresses.length === 0;
    const now = new Date().toISOString();

    const newAddress: Address = {
      ...addressInput,
      ...(area ? { city: area.city, state: area.state, country: area.country } : {}),
      id: randomUUID(),
      isDefault: shouldBeDefault,
      isApproved: "pending",
      createdAt: now,
      updatedAt: now,
    };

    if (addressInput.phoneNumber) {
      await userRepository.updateUserFields(uid, {
        phoneNumber: addressInput.phoneNumber,
      });
    }

    await userRepository.saveAddress(
      uid,
      newAddress,
      shouldBeDefault ? existingAddresses : [],
    );

    return userRepository.getUserWithAddresses(uid);
  },

  async editAddress(
    uid: string,
    addressId: string,
    updates: Partial<Address>,
    setAsDefault = false,
  ) {
    const existing = await userRepository.getAddressById(uid, addressId);
    if (!existing) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }

    const merged: Address = { ...existing, ...updates };
    const pointChanged =
      !existing.latitude || !existing.longitude || !samePoint(existing, merged);
    // Saved points outside the area stay editable while the point is unchanged.
    const area = pointChanged ? await configService.matchCoverageArea(merged) : null;
    // The pin of an address an order waits for stays; text edits are fine (D25).
    if (pointChanged && existing.latitude && existing.longitude) {
      if ((await ordersWaitingForAddress(uid, addressId)).length > 0) throw addressInUse();
    }

    const allAddresses = await userRepository.getAddresses(uid);
    const updatedAddress: Address = {
      ...existing,
      ...updates,
      ...(area ? { city: area.city, state: area.state, country: area.country } : {}),
      id: addressId,
      // Any user edit requires admin re-review
      isApproved: "pending",
      isDefault: setAsDefault ? true : (updates.isDefault ?? existing.isDefault),
      updatedAt: new Date().toISOString(),
    };

    await userRepository.saveAddress(
      uid,
      updatedAddress,
      setAsDefault ? allAddresses : [],
    );

    return userRepository.getUserWithAddresses(uid);
  },

  async deleteAddress(uid: string, addressId: string) {
    const addresses = await userRepository.getAddresses(uid);
    const target = addresses.find((a) => a.id === addressId);
    if (!target) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }

    if ((await ordersWaitingForAddress(uid, addressId)).length > 0) throw addressInUse();

    const remaining = addresses.filter((a) => a.id !== addressId);
    const usable = remaining.filter((a) => a.isApproved !== "declined");
    const existingDefault = usable.find((a) => a.isDefault === true);
    const nextDefaultId = existingDefault?.id ?? usable[0]?.id ?? null;

    await userRepository.deleteAddress(uid, addressId, nextDefaultId, remaining);
    return userRepository.getUserWithAddresses(uid);
  },

  async setDefaultAddress(uid: string, addressId: string) {
    const addresses = await userRepository.getAddresses(uid);
    const target = addresses.find((a) => a.id === addressId);
    if (!target) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }

    await userRepository.setDefaultAddress(uid, addressId, addresses);
    return userRepository.getUserWithAddresses(uid);
  },

  async reviewAddressApproval(params: {
    userId: string;
    addressId: string;
    isApproved: AddressApprovalStatus;
    orderIds: string[];
    /** The admin who decided; goes into the history of orders with a waiting request. */
    reviewedBy?: { uid: string; name?: string };
  }) {
    const { userId, addressId, isApproved, orderIds } = params;
    const isAddressApproved = isApproved === "approved";
    const isAddressDeclined = isApproved === "declined";
    const reviewedAt = new Date().toISOString();

    const address = await userRepository.getAddressById(userId, addressId);
    if (!address) {
      throw new AppError("The address request no longer exists.", 404, "ADDRESS_NOT_FOUND");
    }

    if ((address.isApproved ?? "pending") !== "pending") {
      // The server may have stopped after the address was saved and before the running
      // orders were settled: the same decision again finishes them. Anything else is refused.
      if (isApproved === address.isApproved && (isAddressApproved || isAddressDeclined)) {
        const { settled: finished, results } = await settleWaitingRequests(
          userId,
          address,
          isApproved,
          params.reviewedBy,
        );
        if (finished.length > 0) {
          await notifyAddressDecision(userId, address, isApproved, [], results, [], params.reviewedBy?.name);
          return { address, processedOrderIds: [], activationDates: [], addressChangeOrderIds: finished };
        }
      }
      throw new AppError(
        "This address request was already reviewed. Refresh the list and try again.",
        409,
        "ALREADY_REVIEWED",
      );
    }

    const uniqueOrderIds = [...new Set(orderIds)];
    if (uniqueOrderIds.length > 95) {
      throw new AppError(
        "This address has too many pending orders to review in one transaction.",
        400,
        "TOO_MANY_ORDERS",
      );
    }

    const fetchedOrders = await orderRepository.getByIds(uniqueOrderIds);
    const eligibleOrders = fetchedOrders.filter(
      (order) =>
        order.userId === userId &&
        order.address?.id === addressId &&
        (order.address?.isApproved ?? "pending") === "pending" &&
        order.status === "pending",
    );

    const activationDates: number[] = [];
    const processedOrderIds: string[] = [];
    const updatedOrders: Order[] = [];

    const updatedAddress: Address = {
      ...address,
      isApproved,
      updatedAt: reviewedAt,
    };

    const transactItems: TransactItem[] = [
      {
        Put: {
          TableName: TABLE_NAME,
          Item: {
            ...updatedAddress,
            ...addressKeys(userId, addressId),
          },
          ConditionExpression: "attribute_exists(PK) AND (attribute_not_exists(isApproved) OR isApproved = :pending)",
          ExpressionAttributeValues: { ":pending": "pending" },
        },
      },
    ];

    for (const order of eligibleOrders) {
      processedOrderIds.push(order.id);

      let nextOrder: Order;
      if (isAddressApproved) {
        // The approval day is an IST day, whatever zone the server runs in.
        const started = activateApprovedOrder(order, updatedAddress, new Date(reviewedAt));
        activationDates.push(started.activationDate);
        nextOrder = started.order;
      } else {
        nextOrder = {
          ...order,
          address: {
            ...order.address,
            isApproved,
            updatedAt: reviewedAt,
          },
          activationDate: null,
          status: isAddressDeclined ? "cancelled" : "pending",
          updatedAt: reviewedAt,
          ...(isAddressDeclined
            ? {
                cancelledAt: reviewedAt,
                cancelledBy: "admin",
                cancellationReason: ADDRESS_DECLINED_MESSAGE,
              }
            : {}),
        };
      }

      updatedOrders.push(nextOrder);
      // Each order must still be pending and unchanged since it was read (nextOrder was built with ...order).
      transactItems.push(
        orderPut(nextOrder, {
          expression: "#status = :pending",
          names: { "#status": "status" },
          values: { ":pending": "pending" },
        }),
      );
    }

    // Item 0 is the address; the orders follow. A changed order refuses the whole approval (409).
    await orderTransact(
      transactItems,
      transactItems.slice(1).map((_, index) => index + 1),
    );

    // The approval is saved. The agent-list rows follow, per order, from a fresh read and
    // only if the order did not change meanwhile. A failure here must not turn a saved
    // approval into an error (repeating it would answer ALREADY_REVIEWED), so it is logged.
    await Promise.all(
      updatedOrders
        .filter((order) => order.isRecurring)
        .map((order) =>
          orderRepository.syncScheduleRows(order.id).catch((error) => {
            console.warn(
              `Address approved, but the delivery rows of order ${order.id} were not updated:`,
              (error as { code?: string })?.code ?? (error as Error)?.name,
            );
          }),
        ),
    );

    // Running orders that wait for this address (D22): each is settled in its own save.
    const { settled: addressChangeOrderIds, results: requestResults } = await settleWaitingRequests(
      userId,
      updatedAddress,
      isApproved,
      params.reviewedBy,
    );

    await notifyAddressDecision(
      userId,
      updatedAddress,
      isApproved,
      processedOrderIds,
      requestResults,
      activationDates,
      params.reviewedBy?.name,
    );

    return {
      address: updatedAddress,
      processedOrderIds,
      activationDates,
      addressChangeOrderIds,
    };
  },
};
