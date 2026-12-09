/**
 * Pricing-tab maths — mirrors backend services/price_lists.py (the server
 * recalculates everything on save; this is the screen's preview).
 */
import { floor5, price5 } from "./price";

export type EntryMode = "U" | "P";

/** Unit price incl written to Evolution: pack -> ROUNDDOWN(pack / pack size, 5)
 *  (the Excel template's formula); a unit price is used as typed. */
export function unitFromEntry(mode: EntryMode, price: number, packSize: number): number {
  if (mode === "P") return floor5(price / (packSize > 0 ? packSize : 1));
  return price5(price);
}

/** The value shown in a row's mode for a UNIT incl price. */
export function inMode(mode: EntryMode, unit: number, packSize: number): number {
  return mode === "P" ? price5(unit * (packSize > 0 ? packSize : 1)) : unit;
}

export type RoundStep = "none" | "cent" | "10c" | "50c" | "rand";
export type RoundDir = "nearest" | "down" | "up";

const STEP: Record<RoundStep, number | null> = {
  none: null, cent: 0.01, "10c": 0.1, "50c": 0.5, rand: 1,
};

export const ROUND_STEP_LABELS: Record<RoundStep, string> = {
  none: "no rounding (5 decimals)",
  cent: "the cent",
  "10c": "10c",
  "50c": "50c",
  rand: "R1",
};

/** current x (1 + pct/100), rounded to `step` in `dir` (backend adjust_price). */
export function adjustPrice(current: number, pct: number, step: RoundStep, dir: RoundDir): number {
  const raw = current * (1 + pct / 100);
  const q = STEP[step];
  if (q == null) return floor5(raw);
  const n = raw / q;
  const eps = 1e-9;
  const k = dir === "down" ? Math.floor(n + eps) : dir === "up" ? Math.ceil(n - eps) : Math.round(n + eps);
  return Math.round(k * q * 100000) / 100000;
}

/** Parse what a user typed / pasted as a price: "R 1 234,50", "12.5", "12,5". */
/** At most 5 decimals, everywhere a price is typed or pasted: anything past
 *  the 5th is cut off ("123.33333333333" -> "123.33333"), the precision
 *  Evolution keeps (2026-12-06). */
export function cut5(text: string): string {
  return text.replace(/([.,]\d{5})\d+/, "$1");
}

export function parsePrice(text: string): number | null {
  const t = text.replace(/[R\s ]/gi, "").replace(/,(?=\d{1,5}$)/, ".").replace(/,/g, "");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function pctChange(oldUnit: number | null | undefined, newUnit: number | null | undefined): number | null {
  if (!oldUnit || newUnit == null) return null;
  return Math.round(((newUnit - oldUnit) / oldUnit) * 10000) / 100;
}

/** Gross profit % on the selling price excl VAT: (excl - cost) / excl.
 *  Null without a price or a cost. */
export function gpPct(inclUnit: number | null | undefined, taxRate: number, cost: number | null | undefined): number | null {
  if (!inclUnit || !cost || cost <= 0) return null;
  const excl = inclUnit / (1 + (taxRate || 0) / 100);
  return Math.round(((excl - cost) / excl) * 1000) / 10;
}
