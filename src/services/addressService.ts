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
import {
  ADDRESS_DECLINED_MESSAGE,
  reconcileDeliverySchedule,
} from "../utils/pricing";
import { CoverageArea, findCoverageArea } from "../utils/geoCoverage";
import { businessToday, istDayStartMs } from "../utils/schedule";
import { configService } from "./configService";
import { notificationService } from "./notificationService";

const OUTSIDE_COVERAGE_MESSAGE =
  "Sorry! We currently deliver only within selected areas of Coimbatore. Please select a location inside the highlighted area.";

// Coverage off (nothing configured) returns null and nothing changes.
// Coverage on: the point must exist and fall inside an area; the matched area
// then decides city, state and country.
async function matchCoverageArea(point: {
  latitude?: string;
  longitude?: string;
}): Promise<CoverageArea | null> {
  const coverage = await configService.getParsedCoverage();
  if (!coverage) return null;

  const hasPoint =
    Boolean(point.latitude?.trim()) && Boolean(point.longitude?.trim());
  const latitude = hasPoint ? Number(point.latitude) : Number.NaN;
  const longitude = hasPoint ? Number(point.longitude) : Number.NaN;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new AppError(
      "Select your delivery location on the map.",
      400,
      "ADDRESS_LOCATION_REQUIRED",
    );
  }

  const area = findCoverageArea(coverage, latitude, longitude);
  if (!area) {
    throw new AppError(OUTSIDE_COVERAGE_MESSAGE, 422, "ADDRESS_OUTSIDE_COVERAGE");
  }
  return area;
}

const samePoint = (a: Address, b: Address) =>
  Number(a.latitude) === Number(b.latitude) &&
  Number(a.longitude) === Number(b.longitude);

export const addressService = {
  async addAddress(
    uid: string,
    addressInput: Omit<Address, "id" | "isApproved" | "createdAt" | "updatedAt">,
    setAsDefault = false,
  ) {
    const area = await matchCoverageArea(addressInput);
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
    const area = pointChanged ? await matchCoverageArea(merged) : null;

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

    // The approval day is an IST day, whatever zone the server runs in.
    const approvalDay = istDayStartMs(businessToday());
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
      const requestedStartDate = order.requestedStartDate ?? null;
      const activationDate = isAddressApproved
        ? Math.max(requestedStartDate ?? 0, approvalDay)
        : null;
      const deliveryStatus =
        isAddressApproved && order.isRecurring && activationDate !== null
          ? reconcileDeliverySchedule(order, activationDate)
          : order.deliveryStatus;

      if (isAddressApproved && activationDate !== null) {
        activationDates.push(activationDate);
      }
      processedOrderIds.push(order.id);

      const nextStatus = isAddressApproved
        ? ("in-progress" as const)
        : isAddressDeclined
          ? ("cancelled" as const)
          : ("pending" as const);

      const nextOrder: Order = {
        ...order,
        address: {
          ...order.address,
          isApproved,
          updatedAt: reviewedAt,
        },
        activationDate,
        status: nextStatus,
        updatedAt: reviewedAt,
        ...(deliveryStatus ? { deliveryStatus } : {}),
        ...(isAddressDeclined
          ? {
              cancelledAt: reviewedAt,
              cancelledBy: "admin",
              cancellationReason: ADDRESS_DECLINED_MESSAGE,
            }
          : {}),
      };

      if (isAddressApproved && activationDate !== null) {
        delete nextOrder.requestedStartDate;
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

    const customer = await userRepository.getProfileById(userId);
    const firstActivationDate = activationDates.length
      ? Math.min(...activationDates)
      : null;

    const notificationTitle = isAddressApproved
      ? "Address Approved ✅"
      : isAddressDeclined
        ? "Order cancelled: delivery unavailable"
        : "Address approval updated";
    const notificationBody = isAddressApproved
      ? firstActivationDate
        ? `Your address is approved. Your orders will start from ${dayjs(businessToday(new Date(firstActivationDate))).format("DD MMM YYYY")}.`
        : "Your address has been approved."
      : isAddressDeclined
        ? ADDRESS_DECLINED_MESSAGE
        : "Your address is waiting for approval.";

    try {
      await notificationService.notifyUser({
        userId,
        userToken: customer?.notificationToken,
        title: notificationTitle,
        body: notificationBody,
        type: isAddressDeclined ? "address_declined" : "address_approval",
        addressId,
        orderIds: processedOrderIds,
      });
    } catch (error) {
      console.warn("Address approval notification failed:", error);
    }

    return {
      address: updatedAddress,
      processedOrderIds,
      activationDates,
    };
  },
};
