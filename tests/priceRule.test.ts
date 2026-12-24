import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { priceForDistance } from "../src/utils/priceRule";

// The numbers 60/65, 30/33 and 15 km are test data only. They are not in src/.
const LIMIT = 15;

describe("priceForDistance: 1 litre, 60 to 65, limit 15 km", () => {
  const steps: Array<[number, number]> = [
    [0, 60],
    [1.5, 61],
    [4.5, 62],
    [7.5, 63],
    [10.5, 64],
    [13.5, 65],
  ];

  it.each(steps)("from %s km the price is %s", (km, price) => {
    expect(priceForDistance(60, 65, km, LIMIT)).toBe(price);
  });

  it.each(steps.slice(1))("0.01 km below %s km the price is one rupee lower", (km, price) => {
    expect(priceForDistance(60, 65, Math.round((km - 0.01) * 100) / 100, LIMIT)).toBe(price - 1);
  });
});

describe("priceForDistance: 500 ml, 30 to 33, limit 15 km", () => {
  const steps: Array<[number, number]> = [
    [0, 30],
    [2.5, 31],
    [7.5, 32],
    [12.5, 33],
  ];

  it.each(steps)("from %s km the price is %s", (km, price) => {
    expect(priceForDistance(30, 33, km, LIMIT)).toBe(price);
  });

  it.each(steps.slice(1))("0.01 km below %s km the price is one rupee lower", (km, price) => {
    expect(priceForDistance(30, 33, Math.round((km - 0.01) * 100) / 100, LIMIT)).toBe(price - 1);
  });
});

describe("priceForDistance: edges", () => {
  it("rounds the distance to 10 metres: 1.495 gives 61 and 1.494 gives 60", () => {
    expect(priceForDistance(60, 65, 1.495, LIMIT)).toBe(61);
    expect(priceForDistance(60, 65, 1.494, LIMIT)).toBe(60);
  });

  it("is exact on a step with a 12.3 km limit: 1.23 km gives 61 (plain decimals give 60)", () => {
    expect(priceForDistance(60, 65, 1.23, 12.3)).toBe(61);
  });

  it("4.9 km gives 62 and 31", () => {
    expect(priceForDistance(60, 65, 4.9, LIMIT)).toBe(62);
    expect(priceForDistance(30, 33, 4.9, LIMIT)).toBe(31);
  });

  it("5.01 km gives 62 and 31", () => {
    expect(priceForDistance(60, 65, 5.01, LIMIT)).toBe(62);
    expect(priceForDistance(30, 33, 5.01, LIMIT)).toBe(31);
  });

  it("30 km (past the limit) gives the highest price", () => {
    expect(priceForDistance(60, 65, 30, LIMIT)).toBe(65);
    expect(priceForDistance(30, 33, 30, LIMIT)).toBe(33);
  });

  it("an unknown distance gives the highest price", () => {
    expect(priceForDistance(60, 65, null, LIMIT)).toBe(65);
  });

  it("a limit that is not set (null, 0, negative) gives the highest price", () => {
    expect(priceForDistance(60, 65, 3, null)).toBe(65);
    expect(priceForDistance(60, 65, 3, 0)).toBe(65);
    expect(priceForDistance(60, 65, 3, -5)).toBe(65);
  });

  it("base equal to highest gives that price at every distance", () => {
    expect(priceForDistance(40, 40, 0, LIMIT)).toBe(40);
    expect(priceForDistance(40, 40, 7, LIMIT)).toBe(40);
    expect(priceForDistance(40, 40, 99, LIMIT)).toBe(40);
  });

  it("30 to 32.50 never goes above 32.50", () => {
    for (let hundredths = 0; hundredths <= 4000; hundredths += 1) {
      const price = priceForDistance(30, 32.5, hundredths / 100, LIMIT);
      expect(price).toBeGreaterThanOrEqual(30);
      expect(price).toBeLessThanOrEqual(32.5);
    }
    expect(priceForDistance(30, 32.5, 40, LIMIT)).toBe(32.5);
  });

  it("a negative distance is treated as 0", () => {
    expect(priceForDistance(60, 65, -3, LIMIT)).toBe(60);
  });

  it("the price never goes down as the distance grows", () => {
    let last = 0;
    for (let hundredths = 0; hundredths <= 2000; hundredths += 1) {
      const price = priceForDistance(60, 65, hundredths / 100, LIMIT);
      expect(price).toBeGreaterThanOrEqual(last);
      last = price;
    }
  });
});

// The app has the same file (Mahaa/src/util/priceRule.ts) and the same fingerprint in its own test.
// Line endings are removed first so Windows and Linux checkouts give the same value.
const PRICE_RULE_SHA256 = "7e57506da6ab6ab0394dd46f9e841c0fe8e6f9c0544321b707a474a7aee39355";

describe("priceRule.ts fingerprint", () => {
  it("matches the value written here: change both repos, then update both values", () => {
    const source = readFileSync(join(__dirname, "../src/utils/priceRule.ts"), "utf8").replace(/\r/g, "");
    expect(createHash("sha256").update(source).digest("hex")).toBe(PRICE_RULE_SHA256);
  });
});
