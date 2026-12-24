import { describe, expect, it } from "vitest";
import { liquidPackageMl, parseQuantityToMl, priceForLiquidPackage } from "../src/utils/pricing";

describe("per-litre approval prices", () => {
  it.each([["500 ml", 500, 33], ["3/4 L", 750, 49.5], ["0.75 litre", 750, 49.5], ["1 L", 1000, 66]])(
    "calculates the configured %s package from a single rate",
    (size, ml, price) => {
      expect(liquidPackageMl(size)).toBe(ml);
      expect(parseQuantityToMl(size)).toBe(ml);
      expect(priceForLiquidPackage(66, ml)).toBe(price);
    },
  );
  it("rounds once per package and excludes weights", () => {
    expect(priceForLiquidPackage(65.99, 750)).toBe(49.49);
    expect(liquidPackageMl("500 g")).toBeNull();
    expect(liquidPackageMl("3/0 L")).toBeNull();
  });
});
