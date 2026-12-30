import { AppError } from "../middleware/errorHandler";
import {
  Address,
  DeliveryBottlePlan,
  HubLocation,
  OrderItem,
  OrderPricingSnapshot,
  Product,
} from "../models/domain";
import { configRepository } from "../repositories/configRepository";
import { productRepository } from "../repositories/productRepository";
import { userRepository } from "../repositories/userRepository";
import {
  priceSlotBottlePlan,
  resolveBottlePriceFromMap,
} from "../utils/milkBottles";
import {
  ADDRESS_DECLINED_MESSAGE,
  buildBasePriceSnapshot,
  buildQuantityPriceSnapshot,
  calculateDistanceKm,
  defaultSubscriptionPrice,
  liquidPackageMl,
  priceForLiquidPackage,
  resolveProductQuantityPrice,
} from "../utils/pricing";

// The texts below are also keys in the app's locale files; keep them identical.
export const PRICE_CHANGED_MESSAGE =
  "The price has changed. Please review the new total.";
export const ADDRESS_LOCATION_REQUIRED_MESSAGE =
  "Please pick your delivery place on the map.";
export const ADDRESS_NOT_FOUND_MESSAGE = "This address no longer exists.";
export const ITEM_UNAVAILABLE_MESSAGE =
  "This item or size is no longer available.";

/** A coordinate must be present, numeric and in range ("" must not become 0). */
function parseCoordinate(value: unknown, limit: number): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > limit) return null;
  return parsed;
}

export interface DeliveryDistance {
  distanceKm: number;
  center: HubLocation;
}

/** The center as saved in an order's price snapshot: its point and name. */
export function snapshotCenter(center: HubLocation): NonNullable<OrderPricingSnapshot["center"]> {
  return {
    latitude: center.latitude,
    longitude: center.longitude,
    ...(center.name ? { name: center.name } : {}),
  };
}

function approvedLitreSizePrice(address: Address | undefined, productId: string, quantityKey: string): number | undefined {
  const rate = address?.deliveryPricing?.litrePrices?.find((entry) => entry.productId === productId)?.price;
  const ml = liquidPackageMl(quantityKey);
  return rate !== undefined && ml !== null ? priceForLiquidPackage(rate, ml) : undefined;
}

/**
 * The prices an order keeps of the product at the distance it was priced for: every
 * available size with its price and base price, the limit and the centre. Used when an
 * order is placed and when its address changes.
 */
export function buildOrderPricingSnapshot(
  product: Product,
  distanceKm: number | null,
  center: HubLocation,
  address?: Address,
  estimate = false,
): OrderPricingSnapshot {
  const highestPriceKm = center.highestPriceKm ?? null;
  const basePrices = buildBasePriceSnapshot(product, distanceKm, highestPriceKm);
  return {
    distanceKm,
    quantityPrices: estimate
      ? Object.fromEntries(Object.entries(product.quantities).flatMap(([key, pricing]) => {
          const price = defaultSubscriptionPrice(pricing);
          return price === null ? [] : [[key, price]];
        }))
      : {
          ...Object.fromEntries(Object.entries(buildQuantityPriceSnapshot(product, distanceKm, highestPriceKm))
            .map(([key, price]) => [key, approvedLitreSizePrice(address, product.id, key) ?? price])),
          ...Object.fromEntries([
            ...(address?.deliveryPricing?.approvedPrices ?? []),
            ...(address?.deliveryPricing?.overrides ?? []),
          ].filter((override) => override.productId === product.id && product.quantities[override.quantityKey])
            .map((override) => [override.quantityKey, override.price])),
        },
    ...(Object.keys(basePrices).length > 0 ? { basePrices } : {}),
    highestPriceKm,
    center: snapshotCenter(center),
  };
}

/**
 * Straight-line km from the center point to the address, with the center it
 * was measured from (one read). The only place to change for road distance.
 */
export async function getDeliveryDistance(
  address: Pick<Address, "latitude" | "longitude">,
): Promise<DeliveryDistance> {
  const latitude = parseCoordinate(address.latitude, 90);
  const longitude = parseCoordinate(address.longitude, 180);
  if (latitude === null || longitude === null) {
    throw new AppError(
      ADDRESS_LOCATION_REQUIRED_MESSAGE,
      400,
      "ADDRESS_LOCATION_REQUIRED",
    );
  }

  const hub = await configRepository.getHubLocation();
  if (
    !hub ||
    !Number.isFinite(hub.latitude) ||
    !Number.isFinite(hub.longitude)
  ) {
    throw new AppError(
      "The delivery distance could not be calculated. Please try again later.",
      500,
      "MISSING_HUB_LOCATION",
    );
  }

  return {
    distanceKm: calculateDistanceKm(latitude, longitude, hub.latitude, hub.longitude),
    center: hub,
  };
}

export interface PricedOrder {
  address: Address;
  distanceKm: number;
  center: HubLocation;
  products: Map<string, Product>;
  items: OrderItem[];
}

/**
 * Prices an order from the database only: the saved address, the center
 * point and the product records. Prices, names and approval sent by the app
 * are not used.
 */
export async function priceOrder(
  uid: string,
  addressId: string,
  items: OrderItem[],
  mode: "standard" | "subscription" | "estimate" | "address-change" = "standard",
  /** An edited address that is not saved yet; else the saved one is read. */
  editedAddress?: Address,
): Promise<PricedOrder> {
  const address = editedAddress ?? await userRepository.getAddressById(uid, addressId);
  if (!address) {
    throw new AppError(ADDRESS_NOT_FOUND_MESSAGE, 404, "ADDRESS_NOT_FOUND");
  }
  if (address.isApproved === "declined") {
    throw new AppError(ADDRESS_DECLINED_MESSAGE, 400, "ADDRESS_DECLINED");
  }

  const { distanceKm, center } = (mode === "standard" ? undefined : address.deliveryPricing) ?? await getDeliveryDistance(address);
  const highestPriceKm = center.highestPriceKm ?? null;

  const found = await productRepository.getByIds(
    [...new Set(items.map((item) => item.productId))],
  );
  const now = new Date();
  const products = new Map(
    found
      .filter((p) => (!p.deletedAt || new Date(p.deletedAt) > now) &&
        (mode === "standard" || !p.isOutOfStock))
      .map((p) => [p.id, p]),
  );

  const priced = items.map((item): OrderItem => {
    const product = products.get(item.productId);
    if (!product) {
      throw new AppError(ITEM_UNAVAILABLE_MESSAGE, 404, "PRODUCT_NOT_FOUND");
    }
    const quantityKey =
      item.quantityKey ?? Object.keys(product.quantities ?? {})[0] ?? "";
    if (!product.quantities?.[quantityKey]) {
      throw new AppError(ITEM_UNAVAILABLE_MESSAGE, 400, "QUANTITY_UNAVAILABLE");
    }
    const resolved = resolveProductQuantityPrice(
      product,
      quantityKey,
      distanceKm,
      highestPriceKm,
    );
    const estimate = mode === "estimate" || (mode === "subscription" && address.isApproved !== "approved");
    const matchesSize = (entry: { productId: string; quantityKey: string }) =>
      entry.productId === product.id && entry.quantityKey === quantityKey;
    const reviewedPrice = mode === "standard" ? undefined :
      address.deliveryPricing?.overrides?.find(matchesSize)?.price ??
      address.deliveryPricing?.approvedPrices?.find(matchesSize)?.price ??
      (resolved.price !== null ? approvedLitreSizePrice(address, product.id, quantityKey) : undefined);
    const price = estimate ? defaultSubscriptionPrice(product.quantities[quantityKey])
      : (reviewedPrice ?? resolved.price);
    if (price === null) {
      throw new AppError(ITEM_UNAVAILABLE_MESSAGE, 400, "DELIVERY_UNAVAILABLE");
    }
    return {
      ...item,
      productName: product.name,
      quantityKey,
      price,
      ...(!estimate && "basePrice" in resolved && resolved.basePrice !== undefined ? { basePrice: resolved.basePrice } : {}),
    };
  });

  return { address, distanceKm, center, products, items: priced };
}

/**
 * Prices one bottle-plan slot strictly from the database product record and address pricing.
 * Returns null if any selected bottle size has no resolvable price or is unavailable.
 */
export function priceBottleSlot(
  product: Product,
  bottles: DeliveryBottlePlan["morning"]["bottles"],
  address: Address,
  distanceKm: number,
  center: HubLocation,
  estimate: boolean,
): number | null {
  const snapshot = buildOrderPricingSnapshot(
    product,
    distanceKm,
    center,
    address,
    estimate,
  );
  return priceSlotBottlePlan(bottles, (sizeMl) =>
    resolveBottlePriceFromMap(snapshot.quantityPrices, sizeMl),
  );
}
