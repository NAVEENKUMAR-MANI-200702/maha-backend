import { AppError } from "../middleware/errorHandler";
import {
  Address,
  DeliveryBottlePlan,
  HubLocation,
  Order,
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
  priceForLargeSize,
  priceForLiquidPackage,
  priceFromList,
  productSizeSource,
  resolveProductQuantityPrice,
  withLargeSizes,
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
 * order is placed and when its address changes. `sizes`: the sizes the order uses, so that
 * amounts above 1 litre, which the product does not list, get their price too.
 */
export function buildOrderPricingSnapshot(
  product: Product,
  distanceKm: number | null,
  center: HubLocation,
  address?: Address,
  estimate = false,
  sizes: string[] = [],
): OrderPricingSnapshot {
  const highestPriceKm = center.highestPriceKm ?? null;
  const basePrices = buildBasePriceSnapshot(product, distanceKm, highestPriceKm);
  const snapshot: OrderPricingSnapshot = {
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
  // A listed size that has no price at this distance stays without one.
  return withLargeSizes(snapshot, sizes.filter((size) => {
    const source = productSizeSource(product, size);
    return source !== null && source.key in snapshot.quantityPrices;
  }));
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

/**
 * The price of a size the running order has no agreed price for: today's product prices at the
 * stored distance. Returns the order's snapshot with that size added; the prices it already
 * has never change. Used for one delivery and for all remaining deliveries.
 */
export async function priceSizeForOrder(
  order: Order,
  quantityKey: string,
): Promise<{ unitPrice: number; pricingSnapshot: OrderPricingSnapshot }> {
  const item = order.orderItems?.[0];
  const snapshot = order.pricingSnapshot;
  const originalQuantityKey = String(item?.quantityKey ?? item?.quantity ?? "");
  const productId = item?.productId;
  if (!productId) {
    throw new AppError(
      "The product for this subscription could not be found.",
      404,
      "PRODUCT_NOT_FOUND",
    );
  }

  const productData = await productRepository.getById(productId);
  const source = productData && productSizeSource(productData, quantityKey);
  if (!productData || !source) {
    throw new AppError(
      `The ${quantityKey} size is no longer available for this product.`,
      400,
      "QUANTITY_UNAVAILABLE",
    );
  }

  // The stored distance is used when there is one. Otherwise it is worked out
  // from the address in the same place as for new orders.
  let pricingDistanceKm = snapshot?.distanceKm ?? null;
  let currentCenter: HubLocation | null = null;
  if (pricingDistanceKm === null) {
    try {
      const located = await getDeliveryDistance(order.address);
      pricingDistanceKm = located.distanceKm;
      currentCenter = located.center;
    } catch (error) {
      if (error instanceof AppError && error.code === "ADDRESS_LOCATION_REQUIRED") {
        throw new AppError(
          "This older subscription has no saved delivery distance. Update its address location before changing quantity.",
          400,
          "MISSING_LOCATION",
        );
      }
      throw error;
    }
  } else {
    // A missing center must not break a size change when the distance is stored.
    currentCenter = await configRepository.getHubLocation();
  }
  const highestPriceKm = currentCenter?.highestPriceKm ?? null;

  const resolvedPrice = resolveProductQuantityPrice(
    productData,
    source.key,
    pricingDistanceKm,
    highestPriceKm,
  );
  if (resolvedPrice.price === null) {
    throw new AppError(
      `No ${quantityKey} price is configured for this delivery distance.`,
      400,
      "PRICE_NOT_CONFIGURED",
    );
  }

  const currentCatalogPrices = buildQuantityPriceSnapshot(
    productData,
    pricingDistanceKm,
    highestPriceKm,
  );
  const currentBasePrices = buildBasePriceSnapshot(productData, pricingDistanceKm, highestPriceKm);
  const savedPrices = snapshot?.quantityPrices ?? {};
  const originalPriceStored =
    Boolean(originalQuantityKey) && Number.isFinite(Number(item?.price));
  // A base price is written only for sizes priced now, never for a size whose price was already stored.
  const basePricesPricedNow = Object.fromEntries(
    Object.entries(currentBasePrices).filter(
      ([key]) => !(key in savedPrices) && !(originalPriceStored && key === originalQuantityKey),
    ),
  );
  // An amount above 1 litre follows the 1 litre price agreed for this order, if there is one.
  const agreedPrices = originalPriceStored
    ? { ...savedPrices, [originalQuantityKey]: Number(item?.price ?? 0) }
    : savedPrices;
  const unitPrice = source.ml === undefined
    ? resolvedPrice.price
    : priceFromList({ [source.key]: resolvedPrice.price, ...agreedPrices }, quantityKey)
      ?? priceForLargeSize(resolvedPrice.price, source.ml);
  const mergedBasePrices = { ...(snapshot?.basePrices ?? {}), ...basePricesPricedNow };
  return {
    unitPrice,
    pricingSnapshot: {
      ...snapshot,
      distanceKm: pricingDistanceKm,
      quantityPrices: {
        ...currentCatalogPrices,
        ...savedPrices,
        ...(originalPriceStored ? { [originalQuantityKey]: Number(item?.price ?? 0) } : {}),
        [quantityKey]: unitPrice,
      },
      ...(Object.keys(mergedBasePrices).length > 0 ? { basePrices: mergedBasePrices } : {}),
      highestPriceKm: snapshot?.highestPriceKm ?? highestPriceKm,
      ...(snapshot?.center
        ? { center: snapshot.center }
        : currentCenter
          ? { center: snapshotCenter(currentCenter) }
          : {}),
    },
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
    const source = productSizeSource(product, quantityKey);
    // Sizes the product does not list are for subscriptions only.
    if (!source || (mode === "standard" && source.key !== quantityKey)) {
      throw new AppError(ITEM_UNAVAILABLE_MESSAGE, 400, "QUANTITY_UNAVAILABLE");
    }
    const resolved = resolveProductQuantityPrice(
      product,
      source.key,
      distanceKm,
      highestPriceKm,
    );
    const { ml } = source;
    const forSize = (value: number) => (ml === undefined ? value : priceForLargeSize(value, ml));
    const estimate = mode === "estimate" || (mode === "subscription" && address.isApproved !== "approved");
    const matchesSize = (entry: { productId: string; quantityKey: string }) =>
      entry.productId === product.id && entry.quantityKey === source.key;
    const reviewedPrice = mode === "standard" ? undefined :
      address.deliveryPricing?.overrides?.find(matchesSize)?.price ??
      address.deliveryPricing?.approvedPrices?.find(matchesSize)?.price ??
      (resolved.price !== null ? approvedLitreSizePrice(address, product.id, source.key) : undefined);
    const price = estimate ? defaultSubscriptionPrice(product.quantities[source.key])
      : (reviewedPrice ?? resolved.price);
    if (price === null) {
      throw new AppError(ITEM_UNAVAILABLE_MESSAGE, 400, "DELIVERY_UNAVAILABLE");
    }
    return {
      ...item,
      productName: product.name,
      quantityKey,
      price: forSize(price),
      ...(!estimate && "basePrice" in resolved && resolved.basePrice !== undefined ? { basePrice: forSize(resolved.basePrice) } : {}),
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
