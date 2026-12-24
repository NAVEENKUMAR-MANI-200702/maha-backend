// Two identical copies: maha-backend/src/utils/priceRule.ts and Mahaa/src/util/priceRule.ts. Change both together, then update the fingerprint in both priceRule tests.
/** Final unit price. Integers (10 m steps and paise), so exact steps round the same everywhere. */
export function priceForDistance(
  basePrice: number,
  highestPrice: number,
  distanceKm: number | null,
  highestPriceKm: number | null,
): number {
  if (distanceKm === null || highestPriceKm === null || !(highestPriceKm > 0)) {
    return highestPrice;
  }
  const distanceUnits = Math.max(0, Math.round(distanceKm * 100));
  const limitUnits = Math.round(highestPriceKm * 100);
  const rangePaise = Math.round((highestPrice - basePrice) * 100);
  const rupees = Math.round((rangePaise * distanceUnits) / (limitUnits * 100));
  const amountPaise = Math.min(rupees * 100, rangePaise);
  return Math.round(basePrice * 100 + amountPaise) / 100;
}
