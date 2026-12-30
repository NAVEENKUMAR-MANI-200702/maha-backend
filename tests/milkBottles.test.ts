import { describe, expect, it } from "vitest";
import {
  bottlePlanFromSingleKey,
  buildDeliveryBottlePlan,
  buildSlotBottlePlan,
  formatBottleSummary,
  formatVolumeLitres,
  priceSlotBottlePlan,
  resolveBottlePriceFromMap,
} from "../src/utils/milkBottles";

describe("milkBottles helpers", () => {
  it("computes exact integer volume and bottle count for multiple sizes", () => {
    const plan = buildSlotBottlePlan({ "500": 1, "750": 0, "1000": 2 });
    expect(plan).toEqual({
      bottles: { "500": 1, "750": 0, "1000": 2 },
      totalVolumeMl: 2500,
      totalBottles: 3,
    });
    expect(formatVolumeLitres(plan.totalVolumeMl)).toBe("2.5 L");
    expect(formatBottleSummary(plan)).toBe("500 ml × 1, 1 L × 2");
  });

  it("calculates 500 ml + 750 ml accurately as 1.25 L without floating-point errors", () => {
    const plan = buildSlotBottlePlan({ "500": 1, "750": 1, "1000": 0 });
    expect(plan.totalVolumeMl).toBe(1250);
    expect(plan.totalBottles).toBe(2);
    expect(formatVolumeLitres(plan.totalVolumeMl)).toBe("1.25 L");
  });

  it("builds independent morning and evening plans", () => {
    const full = buildDeliveryBottlePlan(
      { "500": 1, "750": 0, "1000": 2 },
      { "500": 0, "750": 1, "1000": 0 },
    );
    expect(full.morning.totalVolumeMl).toBe(2500);
    expect(full.morning.totalBottles).toBe(3);
    expect(full.evening.totalVolumeMl).toBe(750);
    expect(full.evening.totalBottles).toBe(1);
  });

  it("rejects negative, fractional, or oversized bottle counts", () => {
    expect(() => buildSlotBottlePlan({ "500": -1 })).toThrow();
    expect(() => buildSlotBottlePlan({ "750": 1.5 })).toThrow();
    expect(() => buildSlotBottlePlan({ "1000": 21 })).toThrow();
  });

  it("prices bottle plans in integer paise and falls back cleanly for missing 750 ml", () => {
    const prices = { "500 ml": 31.1, "1 L": 62 };
    expect(resolveBottlePriceFromMap(prices, 750)).toBe(47);
    expect(
      priceSlotBottlePlan({ "500": 1, "750": 1, "1000": 2 }, (ml) =>
        resolveBottlePriceFromMap(prices, ml),
      ),
    ).toBe(202.1);
  });

  it("does not silently convert ambiguous legacy quantities", () => {
    expect(bottlePlanFromSingleKey("1 L")?.totalVolumeMl).toBe(1000);
    expect(bottlePlanFromSingleKey("750 ml")?.bottles["750"]).toBe(1);
    expect(bottlePlanFromSingleKey("500 ml")?.bottles["500"]).toBe(1);
    expect(bottlePlanFromSingleKey("1.5 litre")).toBeNull();
    expect(bottlePlanFromSingleKey("1.75 litre")).toBeNull();
    expect(bottlePlanFromSingleKey("2 litre")).toBeNull();
    expect(bottlePlanFromSingleKey("250 ml")).toBeNull();
  });
});
