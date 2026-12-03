/**
 * Unit prices carry 5 DECIMALS — the Evolution inventory price default
 * (2026-11-13). A price list loaded from a pack price (R188.85 / 10 = 18.885)
 * must be charged as 18.885, not 18.89 (10 x 18.89 = R188.90, 5c over the
 * agreed pack). Evolution charges an inclusive line as
 * ROUND(qty x 5-decimal unit incl, 2): only MONEY totals are rounded to the
 * cent (round2), never a unit price.
 *
 * Mirrors backend services/pricing.py (price5 / floor5 / cents).
 */
export const PRICE_DECIMALS = 5;
const F = 100000;

/** Money (line / order totals): half-up to the cent, float noise absorbed. */
export function round2(n: number): number {
  return Math.round((n + Math.sign(n) * 1e-9) * 100) / 100;
}

/** A stored 5-decimal unit price, half-up (only cleans float noise). */
export function price5(n: number): number {
  return Math.round((n + Math.sign(n) * 1e-9) * F) / F;
}

/** A DERIVED unit price (pack / pack size, excl + VAT, incl - VAT): 5
 *  decimals, rounded DOWN — never a fraction more than agreed. The noise
 *  allowance stops 28.9855 flooring to 28.98549. */
export function floor5(n: number): number {
  return Math.floor(n * F + 1e-6) / F;
}

const priceFmt = new Intl.NumberFormat("en-ZA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: PRICE_DECIMALS,
});

/** A unit price for display: at least 2 decimals, up to 5 (18.885, 33.33333, 65.00). */
export const fmtPrice = (n: number) => priceFmt.format(n);
