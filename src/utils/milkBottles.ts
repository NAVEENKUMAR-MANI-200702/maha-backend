import { liquidPackageMl, priceForLiquidPackage } from "./pricing";

export const BOTTLE_SIZES_ML = [500, 750, 1000] as const;
export type BottleSizeMl = (typeof BOTTLE_SIZES_ML)[number];
export type BottleSizeKey = "500" | "750" | "1000";

export const MAX_BOTTLES_PER_SIZE = 20;

export interface BottleCounts {
  "500": number;
  "750": number;
  "1000": number;
}

export interface SlotBottlePlan {
  bottles: BottleCounts;
  totalVolumeMl: number;
  totalBottles: number;
}

export interface DeliveryBottlePlan {
  morning: SlotBottlePlan;
  evening: SlotBottlePlan;
}

export const EMPTY_BOTTLE_COUNTS: BottleCounts = {
  "500": 0,
  "750": 0,
  "1000": 0,
};

export function createEmptySlotPlan(): SlotBottlePlan {
  return {
    bottles: { ...EMPTY_BOTTLE_COUNTS },
    totalVolumeMl: 0,
    totalBottles: 0,
  };
}

export function isValidBottleCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_BOTTLES_PER_SIZE
  );
}

/** Validates raw bottle counts (only 500, 750, 1000 keys) and computes exact integer totals. */
export function buildSlotBottlePlan(
  raw: Partial<Record<BottleSizeKey, unknown>>,
): SlotBottlePlan {
  const c500 = raw["500"] ?? 0;
  const c750 = raw["750"] ?? 0;
  const c1000 = raw["1000"] ?? 0;
  if (!isValidBottleCount(c500) || !isValidBottleCount(c750) || !isValidBottleCount(c1000)) {
    throw new Error(
      `Bottle counts must be integers between 0 and ${MAX_BOTTLES_PER_SIZE}.`,
    );
  }
  const bottles: BottleCounts = {
    "500": c500,
    "750": c750,
    "1000": c1000,
  };
  const totalVolumeMl = c500 * 500 + c750 * 750 + c1000 * 1000;
  const totalBottles = c500 + c750 + c1000;
  return { bottles, totalVolumeMl, totalBottles };
}

export function buildDeliveryBottlePlan(
  morningRaw: Partial<Record<BottleSizeKey, unknown>>,
  eveningRaw: Partial<Record<BottleSizeKey, unknown>>,
): DeliveryBottlePlan {
  return {
    morning: buildSlotBottlePlan(morningRaw),
    evening: buildSlotBottlePlan(eveningRaw),
  };
}

/** Formats integer millilitres as clean litres text: 1250 -> "1.25 L", 2500 -> "2.5 L". */
export function formatVolumeLitres(totalVolumeMl: number): string {
  const safeMl = Math.max(0, Math.round(totalVolumeMl));
  if (safeMl === 0) return "0 L";
  const whole = Math.floor(safeMl / 1000);
  const rem = safeMl % 1000;
  if (rem === 0) return `${whole} L`;
  const frac = String(rem).padStart(3, "0").replace(/0+$/, "");
  return `${whole}.${frac} L`;
}

export function bottleLabelForMl(sizeMl: BottleSizeMl): string {
  return sizeMl === 1000 ? "1 L" : `${sizeMl} ml`;
}

/**
 * Formats a slot's bottle plan for human-readable storage/display:
 * - 1×1000 -> "1 L"
 * - 1×500 + 2×1000 -> "500 ml × 1, 1 L × 2"
 */
export function formatBottleSummary(plan: SlotBottlePlan): string {
  if (plan.totalBottles <= 0) return "No delivery";
  const parts: string[] = [];
  for (const sizeMl of BOTTLE_SIZES_ML) {
    const key = String(sizeMl) as BottleSizeKey;
    const count = plan.bottles[key];
    if (count <= 0) continue;
    if (plan.totalBottles === 1) return bottleLabelForMl(sizeMl);
    parts.push(`${bottleLabelForMl(sizeMl)} × ${count}`);
  }
  return parts.join(", ");
}

/** Finds the product's quantity key whose liquid volume matches the requested bottle size. */
export function findQuantityKeyForMl(
  quantities: Record<string, unknown> | undefined,
  sizeMl: BottleSizeMl,
): string | null {
  if (!quantities) return null;
  for (const key of Object.keys(quantities)) {
    if (liquidPackageMl(key) === sizeMl) return key;
  }
  return null;
}

/**
 * Resolves the unit price of a single bottle from a price map (e.g. pricingSnapshot.quantityPrices).
 * Uses exact 500/750/1000 key match; for 750 ml only, falls back to rounded 3/4 of the 1 L price
 * when a legacy product has not yet configured an explicit 750 ml entry.
 */
export function resolveBottlePriceFromMap(
  quantityPrices: Record<string, number> | undefined,
  sizeMl: BottleSizeMl,
): number | null {
  if (!quantityPrices) return null;
  const exactKey = findQuantityKeyForMl(quantityPrices, sizeMl);
  if (exactKey !== null) {
    const price = quantityPrices[exactKey];
    return typeof price === "number" && Number.isFinite(price) ? price : null;
  }
  if (sizeMl === 750) {
    const litreKey = findQuantityKeyForMl(quantityPrices, 1000);
    if (litreKey !== null) {
      const litrePrice = quantityPrices[litreKey];
      if (typeof litrePrice === "number" && Number.isFinite(litrePrice)) {
        return Math.round(priceForLiquidPackage(litrePrice, 750));
      }
    }
  }
  return null;
}

/** Sums selected bottles using integer paise to prevent floating-point drift. */
export function priceSlotBottlePlan(
  bottles: BottleCounts,
  unitPriceOf: (sizeMl: BottleSizeMl) => number | null,
): number | null {
  let totalPaise = 0;
  for (const sizeMl of BOTTLE_SIZES_ML) {
    const key = String(sizeMl) as BottleSizeKey;
    const count = bottles[key];
    if (count <= 0) continue;
    const unitPrice = unitPriceOf(sizeMl);
    if (unitPrice === null || !Number.isFinite(unitPrice) || unitPrice < 0) {
      return null;
    }
    totalPaise += Math.round(unitPrice * 100) * count;
  }
  return totalPaise / 100;
}

/**
 * Converts only unambiguous single-bottle legacy keys (500 ml, 750 ml, 1 L).
 * Returns null for ambiguous quantities like "1.5 litre", "1.75 litre", "2 litre", or "250 ml".
 */
export function bottlePlanFromSingleKey(
  sizeKey: string | undefined | null,
): SlotBottlePlan | null {
  if (!sizeKey) return null;
  const ml = liquidPackageMl(sizeKey);
  if (ml !== 500 && ml !== 750 && ml !== 1000) return null;
  const key = String(ml) as BottleSizeKey;
  return buildSlotBottlePlan({ [key]: 1 });
}
