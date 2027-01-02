import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { AppError } from "../middleware/errorHandler";
import {
  Address,
  AddressApprovalStatus,
  AddressPriceOverride,
  DeclineReasonCode,
  Order,
  Route,
} from "../models/domain";
import { reviewAddressTransaction } from "../repositories/addressMutationRepository";
import { productRepository } from "../repositories/productRepository";
import { DeliveryDistance, getDeliveryDistance } from "./pricingService";
import { orderRepository } from "../repositories/orderRepository";
import { routeRepository } from "../repositories/routeRepository";
import { userRepository } from "../repositories/userRepository";
import { toValidGeoPoint } from "../utils/routeLogistics";
import {
  activateApprovedOrder,
  ADDRESS_DECLINED_MESSAGE,
  buildQuantityPriceSnapshot,
  calculateScheduledItemsTotal,
  deliveryFieldsOf,
  liquidPackageMl,
  priceForLiquidPackage,
} from "../utils/pricing";
import {
  addressForSlot,
  ChangeSummary,
  hasOpenDeliveryTo,
  isRequestOfOwnAddress,
  orderUnitPrice,
  SettleOutcome,
  slotQuantityKey,
} from "../utils/subscriptionChange";
import { businessToday } from "../utils/schedule";
import { configService } from "./configService";
import { type HeldStart, isHeldSubscription, startHeldSubscription } from "./heldSubscription";
import { notificationService } from "./notificationService";
import {
  AppliedChange,
  editedAddressRecord,
  notifyEditedAddress,
  requestEditedAddress,
  sendChangeMessages,
  settledAddressMessage,
  subscriptionChangeService,
} from "./subscriptionChangeService";

const DECLINE_REASON_LABELS: Record<DeclineReasonCode, string> = {
  outside_zone: "Outside our current delivery zone",
  incomplete_address: "Address details are incomplete or unclear",
  duplicate_request: "Duplicate address request",
  unreachable_location: "Delivery location pin could not be reached",
  other: "Unable to serve this address at the moment",
};

function formatDeclineMessage(reasonCode?: DeclineReasonCode | null, note?: string | null): string {
  const cleanNote = note?.trim();
  const base = reasonCode ? DECLINE_REASON_LABELS[reasonCode] : ADDRESS_DECLINED_MESSAGE;
  if (cleanNote && reasonCode && reasonCode !== "other") {
    return `${base}. Note: ${cleanNote}`;
  }
  if (cleanNote) {
    return cleanNote;
  }
  return base;
}

const samePoint = (a: Address, b: Address) =>
  Number(a.latitude) === Number(b.latitude) &&
  Number(a.longitude) === Number(b.longitude);

const locationKey = (address: Pick<Address, 'latitude' | 'longitude' | 'houseNumber' | 'locality'>) =>
  address.latitude && address.longitude ? JSON.stringify([
    Number(address.latitude), Number(address.longitude),
    address.houseNumber.trim().toLowerCase(), address.locality.trim().toLowerCase(),
  ]) : undefined;

async function subscriptionCataloguePrices(distance: DeliveryDistance, requiredProductIds: string[] = []) {
  const required = new Set(requiredProductIds);
  const products = await productRepository.listAll();
  const now = new Date().toISOString();
  return products.filter((product) =>
    (product.isRecurringOrder || required.has(product.id)) &&
    (!product.deletedAt || product.deletedAt > now),
  ).flatMap((product) => {
    const prices = buildQuantityPriceSnapshot(product, distance.distanceKm, distance.center.highestPriceKm ?? null);
    const sizes = Object.keys(product.quantities).map((quantityKey) => ({
      quantityKey, volumeMl: liquidPackageMl(quantityKey), unitPrice: prices[quantityKey] ?? null,
    }));
    const availableLiquid = sizes.filter((size) => size.volumeMl !== null && size.unitPrice !== null);
    const reference = availableLiquid.find((size) => size.volumeMl === 1000) ??
      availableLiquid.sort((a, b) => b.volumeMl! - a.volumeMl!)[0];
    const suggestedLitrePrice = reference
      ? Math.round(reference.unitPrice! * 100000 / reference.volumeMl!) / 100
      : null;
    return sizes.map((size) => ({
      ...size,
      productId: product.id,
      productName: product.name,
      suggestedLitrePrice,
      isOutOfStock: product.isOutOfStock === true,
    }));
  });
}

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
  approvedText: string,
  adminName?: string,
  declineReasonCode?: DeclineReasonCode | null,
  declineNote?: string | null,
) {
  const isApproved = decision === "approved";
  const isDeclined = decision === "declined";
  const cancelled = isDeclined && processedOrderIds.length > 0;
  const declinedMessage = formatDeclineMessage(declineReasonCode, declineNote);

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
      ? approvedText
      : isDeclined
        ? declinedMessage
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
            retry: isApproved,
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

const ADDRESS_APPROVED_TEXT = "Your address has been approved.";

/** What the customer reads after an approval: the first delivery day, or why nothing starts. */
function approvedMessage(held: HeldStart[], activationDates: number[]): string {
  const firstDates = held.flatMap((entry) => (entry.state === "started" ? [entry.firstDate] : []));
  const otherDates = activationDates.map((value) => businessToday(new Date(value)));
  const [first] = [...firstDates, ...otherDates].sort();
  if (first) {
    const day = dayjs(first).format("DD MMM YYYY");
    return otherDates.length > 0 || firstDates.length > 1
      ? `Your address is approved. Your orders will start from ${day}.`
      : `Your address is approved. Your subscription starts on ${day}.`;
  }
  if (held.some(({ state }) => state === "waiting")) {
    return "Your address is approved. Your subscription starts when your other delivery address is approved too.";
  }
  if (held.some(({ state }) => state === "declined")) {
    return "Your address is approved, but we cannot deliver to the other address of your subscription. Please change it.";
  }
  const blocked = held.find((entry) => entry.state === "blocked");
  return blocked
    ? `Your address is approved, but your subscription could not start. ${blocked.reason} Open it to see what you can do.`
    : ADDRESS_APPROVED_TEXT;
}

/** The approval itself succeeded, so without this message no admin would know that an order did not start. */
async function notifyAdminsNotStarted(blocked: { orderId: string; reason: string }[]): Promise<void> {
  for (const { orderId, reason } of blocked) {
    try {
      await notificationService.notifyAdmins({
        title: "Subscription could not start",
        body: `The address is approved, but the subscription could not start. ${reason} Order ID: ${orderId}`,
        type: "subscription_not_started",
        orderId,
      });
    } catch (error) {
      console.warn("Admin notification about a subscription that did not start failed:", error);
    }
  }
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
  listPendingAddresses: () => userRepository.listPendingAddresses(),

  async getApprovalPrices(userId: string, addressId: string) {
    const address = await userRepository.getAddressById(userId, addressId);
    if (!address) throw new AppError("The address request no longer exists.", 404, "ADDRESS_NOT_FOUND");
    if ((address.isApproved ?? "pending") !== "pending") {
      throw new AppError("This address request was already reviewed.", 409, "ALREADY_REVIEWED");
    }
    const distance = address.deliveryPricing ?? await getDeliveryDistance(address);
    return { distanceKm: distance.distanceKm, prices: await subscriptionCataloguePrices(distance) };
  },
  async addAddress(
    uid: string,
    addressInput: Omit<Address, "id" | "isApproved" | "createdAt" | "updatedAt">,
    setAsDefault = false,
  ) {
    const area = await configService.matchCoverageArea(addressInput);
    const existingAddresses = await userRepository.getAddresses(uid);
    const duplicate = existingAddresses.find((address) => samePoint(address, addressInput as Address) &&
      address.houseNumber.trim().toLowerCase() === addressInput.houseNumber.trim().toLowerCase() &&
      address.locality.trim().toLowerCase() === addressInput.locality.trim().toLowerCase());
    if (duplicate) {
      if (setAsDefault) await userRepository.setDefaultAddress(uid, duplicate.id, existingAddresses);
      return userRepository.getUserWithAddresses(uid);
    }
    const shouldBeDefault = setAsDefault || existingAddresses.length === 0;
    const now = new Date().toISOString();

    const newAddress: Address = {
      ...addressInput,
      ...(area ? { city: area.city, state: area.state, country: area.country } : {}),
      id: randomUUID(),
      isDefault: shouldBeDefault,
      isApproved: "pending",
      locationKey: locationKey(addressInput),
      geoPoint: toValidGeoPoint(addressInput.latitude, addressInput.longitude),
      ...(addressInput.latitude && addressInput.longitude ? { deliveryPricing: await getDeliveryDistance(addressInput) } : {}),
      createdAt: now,
      updatedAt: now,
    };

    if (addressInput.phoneNumber) {
      const profile = await userRepository.getProfileById(uid);
      if (profile && !profile.phoneVerified) {
        await userRepository.updateUserFields(uid, {
          phoneNumber: addressInput.phoneNumber,
        });
      }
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
    const pointChanged = !samePoint(existing, merged);
    const locationChanged = pointChanged || (["houseNumber", "locality", "city", "state", "postalCode", "country"] as const)
      .some((field) => existing[field] !== merged[field]);
    // Saved points outside the area stay editable while the point is unchanged.
    const area = pointChanged ? await configService.matchCoverageArea(merged) : null;
    if (pointChanged && existing.latitude && existing.longitude && (existing.isApproved ?? "pending") === "pending") {
      // A request that came from editing this address is simply made again with the new point.
      if ((await ordersWaitingForAddress(uid, addressId)).some((order) =>
        (!order.pricingAcceptanceRequired || order.pendingAddressChange) && !isRequestOfOwnAddress(order))) {
        throw addressInUse();
      }
    }

    const allAddresses = await userRepository.getAddresses(uid);
    const updatedAddress: Address = {
      ...existing,
      ...updates,
      ...(area ? { city: area.city, state: area.state, country: area.country } : {}),
      id: addressId,
      locationKey: locationKey(merged),
      geoPoint: toValidGeoPoint(merged.latitude, merged.longitude),
      isApproved: locationChanged ? "pending" : existing.isApproved,
      ...(locationChanged ? {
        deliveryPricing: merged.latitude && merged.longitude ? await getDeliveryDistance(merged) : undefined,
        approvalHistory: [...(existing.approvalHistory ?? []), {
          status: "pending", by: uid, at: new Date().toISOString(), pricing: existing.deliveryPricing,
        }],
      } : {}),
      isDefault: setAsDefault ? true : (updates.isDefault ?? existing.isDefault),
      updatedAt: new Date().toISOString(),
    };

    const affected = locationChanged ? (await orderRepository.listAllByUser(uid)).filter((order) =>
      ((order.status === "in-progress" && order.isRecurring) || (order.status === "pending" && order.pricingAcceptanceRequired)) &&
      (order.address.id === addressId || order.eveningAddress?.id === addressId),
    ) : [];
    // Paid, or no delivery left that goes there: nothing about the order changes.
    const now = new Date();
    const running = affected.filter((order) => order.status === "in-progress" &&
      !order.billingClosedAt && order.paymentDetails?.success !== true && hasOpenDeliveryTo(order, addressId, now));
    if (running.some((order) => order.pendingAddressChange &&
        (order.pendingAddressChange.address.id !== addressId || !isRequestOfOwnAddress(order)))) {
      throw addressInUse();
    }
    // A running subscription is not stopped: the edited address waits for the admin.
    const requests: { before: Order; applied: AppliedChange }[] = [];
    for (const before of running) {
      const applied = await requestEditedAddress(before, updatedAddress, now);
      if (applied.changed) requests.push({ before, applied });
    }
    const orders = affected.filter((order) => order.status === "pending");
    await userRepository.saveAddress(uid, updatedAddress, setAsDefault ? allAddresses : [], {
      previous: existing,
      orders: [...requests.map(({ before, applied }) => ({
        before, after: applied.order, change: editedAddressRecord(before, applied, now),
      })), ...orders.map((before): { before: Order; after: Order } => {
        const deliveryStatus = structuredClone(before.deliveryStatus);
        for (const [date, day] of Object.entries(deliveryStatus ?? {})) {
          for (const slot of ['morning', 'evening'] as const) {
            const state = day[slot];
            const saved = addressForSlot(before, date, slot);
            if (state?.status === 'delivered' && !state.deliveryAddress && saved.id === addressId) {
              state.deliveryAddress = { id: saved.id, ...deliveryFieldsOf(saved) };
              const size = state.quantityKey ?? slotQuantityKey(before, slot);
              state.unitPrice ??= orderUnitPrice(before, size, slot) ?? undefined;
            }
          }
        }
        return {
          before,
          after: {
            ...before,
            deliveryStatus,
            address: before.address.id === addressId ? updatedAddress : before.address,
            eveningAddress: before.eveningAddress?.id === addressId ? updatedAddress : before.eveningAddress,
            status: "pending",
            pricingAcceptanceRequired: before.isRecurring,
            requestedStartDate: before.requestedStartDate ?? before.activationDate,
            activationDate: null,
            scheduleVersion: (before.scheduleVersion ?? 0) + 1,
            updatedAt: updatedAddress.updatedAt,
          },
        };
      })],
    });
    await Promise.all(requests.map(({ applied }) => notifyEditedAddress(applied, addressId)));

    return userRepository.getUserWithAddresses(uid);
  },

  async deleteAddress(uid: string, addressId: string) {
    const addresses = await userRepository.getAddresses(uid);
    const target = addresses.find((a) => a.id === addressId);
    if (!target) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }

    if ((await ordersWaitingForAddress(uid, addressId)).length > 0 ||
        (await orderRepository.listAllByUser(uid)).some((order) =>
          (order.status === "pending" || order.status === "in-progress") &&
          (order.address.id === addressId || order.eveningAddress?.id === addressId))) throw addressInUse();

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

  async assignDefaultAgent(params: {
    userId: string;
    addressId: string;
    agentId: string | null;
  }) {
    const existing = await userRepository.getAddressById(params.userId, params.addressId);
    if (!existing) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }
    let agentName: string | null = null;
    if (params.agentId) {
      const agent = await userRepository.getProfileById(params.agentId);
      if (!agent || agent.role !== "delivery-agent") {
        throw new AppError("Selected user is not a valid delivery agent.", 400, "INVALID_DELIVERY_AGENT");
      }
      agentName = agent.fullName || agent.name || agent.email || agent.uid;
    }

    const updatedAddress: Address = {
      ...existing,
      defaultDeliveryAgentId: params.agentId,
      updatedAt: new Date().toISOString(),
    };

    await userRepository.saveAddress(params.userId, updatedAddress, [], {
      previous: existing,
      orders: [],
    });

    return { address: updatedAddress, agentName };
  },

  async updateApprovedAddressPricing(params: {
    userId: string;
    addressId: string;
    litrePrices: { productId: string; price: number }[];
    effectiveDate?: string;
    reviewedBy?: { uid: string; name?: string };
  }) {
    const existing = await userRepository.getAddressById(params.userId, params.addressId);
    if (!existing) {
      throw new AppError("Address not found", 404, "ADDRESS_NOT_FOUND");
    }
    if ((existing.isApproved ?? "pending") !== "approved") {
      throw new AppError(
        "Only approved addresses can receive future price updates.",
        409,
        "ADDRESS_NOT_APPROVED",
      );
    }

    const todayIst = businessToday();
    const effectiveDate = params.effectiveDate ?? dayjs(todayIst).add(1, "day").format("YYYY-MM-DD");
    if (effectiveDate < todayIst) {
      throw new AppError(
        `Effective date must be today (${todayIst}) or later in IST so past deliveries are never modified.`,
        400,
        "INVALID_EFFECTIVE_DATE",
      );
    }

    const distance = existing.deliveryPricing ?? (existing.latitude && existing.longitude
      ? await getDeliveryDistance(existing)
      : undefined);
    if (!distance) {
      throw new AppError(
        "Please pick your delivery place on the map before setting litre prices.",
        400,
        "ADDRESS_LOCATION_REQUIRED",
      );
    }

    const nowIso = new Date().toISOString();
    const catalogue = await subscriptionCataloguePrices(distance);
    const requiredProductIds = new Set<string>();
    const litrePrices = new Map<string, number>();
    for (const { productId, suggestedLitrePrice } of catalogue) {
      if (suggestedLitrePrice !== null) {
        requiredProductIds.add(productId);
        litrePrices.set(productId, suggestedLitrePrice);
      }
    }
    const edited = new Set<string>();
    for (const { productId, price } of params.litrePrices) {
      if (!requiredProductIds.has(productId) || edited.has(productId) || !(price > 0)) {
        throw new AppError("Invalid or duplicate per-litre price.", 400, "INVALID_OVERRIDE");
      }
      litrePrices.set(productId, price);
      edited.add(productId);
    }
    for (const productId of requiredProductIds) {
      if (!edited.has(productId)) {
        throw new AppError(
          "Enter a positive per-litre price for every subscription product.",
          400,
          "MISSING_SUBSCRIPTION_PRICES",
        );
      }
    }

    const approvedPrices = catalogue.flatMap(({ productId, quantityKey, unitPrice, volumeMl }) => {
      if (unitPrice === null) return [];
      const litrePrice = litrePrices.get(productId);
      const price = litrePrice !== undefined && volumeMl !== null
        ? priceForLiquidPackage(litrePrice, volumeMl)
        : unitPrice;
      return [{ productId, quantityKey, price }];
    });

    const priceLookup = new Map(
      approvedPrices.map((entry) => [JSON.stringify([entry.productId, entry.quantityKey]), entry.price]),
    );

    const deliveryPricing: NonNullable<Address["deliveryPricing"]> = {
      ...distance,
      overrides: [],
      approvedPrices,
      litrePrices: [...litrePrices].map(([productId, price]) => ({ productId, price })),
    };

    const updatedAddress: Address = {
      ...existing,
      deliveryPricing,
      approvalHistory: [
        ...(existing.approvalHistory ?? []),
        {
          status: "approved",
          at: nowIso,
          by: params.reviewedBy?.uid ?? "admin",
          pricing: deliveryPricing,
          note: `Future-only price update effective ${effectiveDate} (IST)`,
        },
      ],
      updatedAt: nowIso,
    };

    const userOrders = await orderRepository.listAllByUser(params.userId);
    const affectedOrders: { before: Order; after: Order; newPaymentAmount?: number }[] = [];
    let updatedSlotCount = 0;

    for (const before of userOrders) {
      if (
        !before.isRecurring ||
        before.status !== "in-progress" ||
        before.billingClosedAt ||
        before.paymentDetails?.success === true
      ) {
        continue;
      }
      if (before.address.id !== params.addressId && before.eveningAddress?.id !== params.addressId) {
        continue;
      }

      const nextDeliveryStatus = structuredClone(before.deliveryStatus ?? {});
      const primaryItem = before.orderItems?.[0];
      let orderChanged = false;

      for (const [date, daySlots] of Object.entries(before.deliveryDates ?? {})) {
        if (date < effectiveDate) continue;
        for (const slot of ["morning", "evening"] as const) {
          const slotQty = Number(daySlots?.[slot] ?? 0);
          const statusEntry = nextDeliveryStatus[date]?.[slot];
          const status = statusEntry?.status ?? (
            before.deliveredDates?.[date]?.[slot]
              ? "delivered"
              : before.cancelledDates?.[date]?.[slot]
                ? "skipped"
                : slotQty > 0
                  ? "pending"
                  : null
          );
          if (status !== "pending" && status !== "not_activated") continue;
          if (addressForSlot(before, date, slot).id !== params.addressId) continue;

          const sizeKey = statusEntry?.quantityKey ?? String(primaryItem?.quantityKey ?? primaryItem?.quantity ?? "");
          const newUnitPrice = primaryItem?.productId
            ? priceLookup.get(JSON.stringify([primaryItem.productId, sizeKey]))
            : undefined;
          if (newUnitPrice === undefined) continue;

          nextDeliveryStatus[date] = nextDeliveryStatus[date] ?? {};
          nextDeliveryStatus[date][slot] = {
            ...(statusEntry ?? {
              status,
              quantity: slotQty,
              deliveredBy: null,
              deliveredAt: null,
              note: null,
            }),
            quantityKey: sizeKey,
            unitPrice: newUnitPrice,
          };
          orderChanged = true;
          updatedSlotCount += 1;
        }
      }

      if (!orderChanged) continue;

      const interim: Order = {
        ...before,
        address: before.address.id === params.addressId ? { ...before.address, deliveryPricing } : before.address,
        eveningAddress: before.eveningAddress?.id === params.addressId
          ? { ...before.eveningAddress, deliveryPricing }
          : before.eveningAddress,
        deliveryStatus: nextDeliveryStatus,
        updatedAt: nowIso,
      };
      const scheduledTotal = !before.billingFromDeliveries ? calculateScheduledItemsTotal(interim) : null;
      const after: Order = {
        ...interim,
        ...(scheduledTotal !== null
          ? {
              totalPrice: scheduledTotal,
              ...(before.paymentDetails
                ? { paymentDetails: { ...before.paymentDetails, amount: scheduledTotal } }
                : {}),
            }
          : {}),
      };
      affectedOrders.push({
        before,
        after,
        newPaymentAmount: scheduledTotal !== null && !before.billingFromDeliveries ? scheduledTotal : undefined,
      });
    }

    await userRepository.saveAddress(params.userId, updatedAddress, [], {
      previous: existing,
      orders: affectedOrders.map(({ before, after, newPaymentAmount }) => ({
        before,
        after,
        paymentAmount: newPaymentAmount,
      })),
    });

    try {
      const customer = await userRepository.getProfileById(params.userId);
      await notificationService.notifyUser({
        userId: params.userId,
        userToken: customer?.notificationToken,
        title: "Subscription pricing updated",
        body: `Updated delivery pricing for "${existing.customName}" will apply from ${dayjs(effectiveDate).format("DD MMM YYYY")}. Past deliveries are unchanged.`,
        type: "address_pricing_updated",
        addressId: params.addressId,
      });
    } catch (error) {
      console.warn("Address pricing update notification failed:", error);
    }

    return {
      address: updatedAddress,
      effectiveDate,
      updatedOrderCount: affectedOrders.length,
      updatedSlotCount,
    };
  },

  async reviewAddressApproval(params: {
    userId: string;
    addressId: string;
    isApproved: AddressApprovalStatus;
    orderIds: string[];
    overrides?: AddressPriceOverride[];
    litrePrices?: { productId: string; price: number }[];
    declineReasonCode?: DeclineReasonCode | null;
    declineNote?: string | null;
    routeId?: string | null;
    deliveryGroupId?: string | null;
    /** The admin who decided; goes into the history of orders with a waiting request. */
    reviewedBy?: { uid: string; name?: string };
  }) {
    const { userId, addressId, isApproved } = params;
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
          await notifyAddressDecision(userId, address, isApproved, [], results, ADDRESS_APPROVED_TEXT, params.reviewedBy?.name);
          return { address, processedOrderIds: [], activationDates: [], addressChangeOrderIds: finished };
        }
      }
      throw new AppError(
        "This address request was already reviewed. Refresh the list and try again.",
        409,
        "ALREADY_REVIEWED",
      );
    }

    const fetchedOrders = await orderRepository.listAllByUser(userId);
    const eligibleOrders = fetchedOrders.filter(
      (order) =>
        order.userId === userId && !order.pricingAcceptanceRequired &&
        order.address?.id === addressId &&
        (order.address?.isApproved ?? "pending") === "pending" &&
        order.status === "pending",
    );
    const heldOrders = fetchedOrders.filter((order) =>
      order.userId === userId && isHeldSubscription(order) &&
      (order.address?.id === addressId || order.eveningAddress?.id === addressId),
    );

    const activationDates: number[] = [];
    const processedOrderIds: string[] = [];
    const updatedOrders: Order[] = [];

    const overrides = params.overrides ?? [];
    if (overrides.length) {
      const products = await productRepository.getByIds([...new Set(overrides.map((entry) => entry.productId))]);
      const keys = new Set<string>();
      for (const entry of overrides) {
        const key = JSON.stringify([entry.productId, entry.quantityKey]);
        if (keys.has(key) || !products.find((product) => product.id === entry.productId)?.quantities[entry.quantityKey]) {
          throw new AppError("Invalid or duplicate pricing override.", 400, "INVALID_OVERRIDE");
        }
        keys.add(key);
      }
    }
    const distance = address.deliveryPricing ?? (isAddressApproved && address.latitude && address.longitude
      ? await getDeliveryDistance(address) : undefined);
    if (isAddressApproved && !distance && (overrides.length || params.litrePrices?.length)) {
      throw new AppError("Please pick your delivery place on the map.", 400, "ADDRESS_LOCATION_REQUIRED");
    }
    const requestedProducts = [...new Set(fetchedOrders.filter((order) =>
      order.status === "pending" && order.pricingAcceptanceRequired &&
      (order.address.id === addressId || order.eveningAddress?.id === addressId),
    ).flatMap((order) => order.orderItems.map((item) => item.productId)))];
    const catalogue = isAddressApproved && distance ? await subscriptionCataloguePrices(distance, requestedProducts) : [];
    const litrePrices = new Map<string, number>();
    if (isAddressApproved && params.litrePrices) {
      if (overrides.length) throw new AppError("Choose either litre pricing or size overrides.", 400, "INVALID_OVERRIDE");
      const requiredProductIds = new Set<string>();
      for (const { productId, suggestedLitrePrice } of catalogue) {
        if (suggestedLitrePrice !== null) {
          requiredProductIds.add(productId);
          litrePrices.set(productId, suggestedLitrePrice);
        }
      }
      const edited = new Set<string>();
      for (const { productId, price } of params.litrePrices) {
        if (!requiredProductIds.has(productId) || edited.has(productId) || !(price > 0)) {
          throw new AppError("Invalid or duplicate per-litre price.", 400, "INVALID_OVERRIDE");
        }
        litrePrices.set(productId, price);
        edited.add(productId);
      }
      for (const productId of requiredProductIds) {
        if (!edited.has(productId)) {
          throw new AppError(
            "Enter a positive per-litre price for every subscription product before approving this address.",
            400,
            "MISSING_SUBSCRIPTION_PRICES",
          );
        }
      }
    }
    const approvedPrices = catalogue.flatMap(({ productId, quantityKey, unitPrice, volumeMl }) => {
      if (unitPrice === null) return [];
      const litrePrice = litrePrices.get(productId);
      const price = litrePrice !== undefined && volumeMl !== null ? priceForLiquidPackage(litrePrice, volumeMl) : unitPrice;
      return [{ productId, quantityKey, price }];
    });
    const deliveryPricing = isAddressApproved && distance ? {
      ...distance, overrides, approvedPrices,
      ...(params.litrePrices ? { litrePrices: [...litrePrices].map(([productId, price]) => ({ productId, price })) } : {}),
    } : address.deliveryPricing;
    const declineReasonCode = isAddressDeclined ? (params.declineReasonCode ?? null) : null;
    const declineNote = isAddressDeclined ? (params.declineNote?.trim() || null) : null;
    const declinedReasonText = formatDeclineMessage(declineReasonCode, declineNote);

    let assignedRoute: Route | null = null;
    if (isAddressApproved && params.routeId) {
      assignedRoute = await routeRepository.getRouteById(params.routeId);
      if (!assignedRoute || !assignedRoute.isActive) {
        throw new AppError("Selected route does not exist or is archived.", 404, "ROUTE_NOT_FOUND");
      }
    }
    if (isAddressApproved && params.deliveryGroupId) {
      const grp = await routeRepository.getGroupById(params.deliveryGroupId);
      if (!grp || !grp.isActive) {
        throw new AppError("Selected delivery group does not exist.", 404, "GROUP_NOT_FOUND");
      }
    }

    const updatedAddress: Address = {
      ...address,
      deliveryPricing,
      geoPoint: toValidGeoPoint(address.latitude, address.longitude),
      ...(assignedRoute
        ? {
            routeId: assignedRoute.id,
            eveningRouteId: assignedRoute.id,
            routeAssignedAt: reviewedAt,
            routeEffectiveFrom: businessToday(new Date(reviewedAt)),
          }
        : {}),
      ...(params.deliveryGroupId !== undefined ? { deliveryGroupId: params.deliveryGroupId } : {}),
      declineReasonCode,
      declineNote,
      approvalHistory: [...(address.approvalHistory ?? []), {
        status: isApproved,
        at: reviewedAt,
        by: params.reviewedBy?.uid ?? "admin",
        pricing: deliveryPricing,
        ...(assignedRoute ? { routeId: assignedRoute.id, routeCode: assignedRoute.code } : {}),
        ...(isAddressDeclined ? { reasonCode: declineReasonCode, note: declineNote } : {}),
      }],
      isApproved,
      updatedAt: reviewedAt,
    };

    // Subscriptions on hold start now if their other address, when they have one, is approved too.
    const otherAddresses = new Map<string, Address>();
    const heldStarts: HeldStart[] = [];
    const notStarted: { orderId: string; reason: string }[] = [];
    if (isAddressApproved) {
      const now = new Date(reviewedAt);
      const currentAddress = async (id: string): Promise<Address | null> => {
        if (id === addressId) return updatedAddress;
        const known = otherAddresses.get(id);
        if (known) return known;
        const other = await userRepository.getAddressById(userId, id);
        if (other) otherAddresses.set(id, other);
        return other;
      };
      for (const order of heldOrders) {
        const start = await startHeldSubscription(
          order,
          await currentAddress(order.address.id),
          order.eveningAddress ? await currentAddress(order.eveningAddress.id) : null,
          now,
        );
        heldStarts.push(start);
        if (start.state === "blocked") notStarted.push({ orderId: order.id, reason: start.reason });
        if (start.state !== "started") continue;
        processedOrderIds.push(order.id);
        updatedOrders.push(start.order);
      }
    }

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
                cancellationReason: declinedReasonText,
                // Nobody owes an order that never comes. What is paid or already delivered stays as it is.
                ...(order.paymentDetails && order.paymentDetails.success !== true && !(Number(order.deliveredPrice) > 0)
                  ? { paymentDetails: { ...order.paymentDetails, cancelledAt: reviewedAt } }
                  : {}),
              }
            : {}),
        };
      }

      updatedOrders.push(nextOrder);
    }

    // Address, orders and their agent-list rows are saved together. An order that changed
    // or stopped being pending refuses the whole approval (409).
    await reviewAddressTransaction(userId, updatedAddress, updatedOrders, address, [...otherAddresses.values()]);

    // Record authoritative effective-dated route assignment when assigned at approval.
    if (assignedRoute) {
      try {
        const todayIst = businessToday(new Date(reviewedAt));
        await routeRepository.endOpenAssignments(addressId, "both", todayIst);
        await routeRepository.insertAssignment({
          id: randomUUID(),
          userId,
          addressId,
          routeId: assignedRoute.id,
          routeCode: assignedRoute.code,
          slotScope: "both",
          effectiveFrom: todayIst,
          effectiveTo: null,
          status: "active",
          assignedBy: params.reviewedBy?.uid ?? "admin",
          assignedByName: params.reviewedBy?.name,
          changeReason: "Assigned during address approval",
          createdAt: reviewedAt,
          updatedAt: reviewedAt,
        });
      } catch (error) {
        console.warn("Approval succeeded, but recording routeAssignment failed:", error);
      }
    }

    // Running orders that wait for this address (D22): each is settled in its own save.
    const { settled: addressChangeOrderIds, results: requestResults } = await settleWaitingRequests(
      userId,
      updatedAddress,
      isApproved,
      params.reviewedBy,
    );

    await notifyAdminsNotStarted(notStarted);
    await notifyAddressDecision(
      userId,
      updatedAddress,
      isApproved,
      processedOrderIds,
      requestResults,
      approvedMessage(heldStarts, activationDates),
      params.reviewedBy?.name,
      declineReasonCode,
      declineNote,
    );

    return {
      address: updatedAddress,
      processedOrderIds,
      activationDates,
      addressChangeOrderIds,
    };
  },
};
