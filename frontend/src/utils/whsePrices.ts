/**
 * Warehouse prices on one line or a line each (2026-12-12, Price Enquiry).
 * Mirrors backend services/price_print.merge_warehouses: the same incl AND
 * excl in every warehouse = one line ("MAK + POL"); otherwise a line per
 * warehouse, marked as differing.
 */
export const PRICE_EPS = 0.000005;

type Priced = { incl?: number | null; excl?: number | null };

const same = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || b == null ? a == null && b == null : Math.abs(a - b) <= PRICE_EPS;

export function samePrice(a: Priced, b: Priced): boolean {
  return same(a.incl, b.incl) && same(a.excl, b.excl);
}

export const shortWhse = (code: string) => code.replace(/^01\.HOF_/, "");

/** "MAK + POL" for several warehouses, the full code for one. */
export function whseLabel(codes: string[]): string {
  return codes.length > 1 ? codes.map(shortWhse).join(" + ") : (codes[0] ?? "");
}

export type WhseGroup<T> = { codes: string[]; price: T; differs: boolean };

/** One group when every price is the same, else one per warehouse. */
export function groupByPrice<T extends Priced & { whse: string }>(prices: T[]): WhseGroup<T>[] {
  if (!prices.length) return [];
  if (prices.every((p) => samePrice(p, prices[0]))) {
    return [{ codes: prices.map((p) => p.whse), price: prices[0], differs: false }];
  }
  return prices.map((p) => ({ codes: [p.whse], price: p, differs: true }));
}
