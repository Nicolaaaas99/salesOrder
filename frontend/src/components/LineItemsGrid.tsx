import { DEAL_STYLE, dealKindOf } from "../utils/dealStyle";
import { useEffect, useRef, useState } from "react";
import { Lock, Unlock } from "lucide-react";
import type { Warehouse, TaxType } from "../api/types";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { ItemPicker } from "./ItemPicker";
import { NumberCell } from "./NumberCell";
import { SelectCell } from "./SelectCell";
import { fmtNumber } from "../utils/format";
import { announceOpen, newPopoverId, onOtherOpen } from "../utils/dotPopover";
import { floor5, fmtPrice, price5, round2 } from "../utils/price";
import { resolvedPriceSource } from "../utils/history";

export type TaxMode = "Exclusive" | "Inclusive";

export type LineRow = {
  stock_code: string;
  item_description: string;
  description: string;
  warehouse_code: string;
  warehouse_codes: string[];
  available: number;
  quantity: number;
  uom: string;
  is_uom_item: boolean;
  is_whse_item: boolean;
  unit_price: number;         // INVARIANT: always the EXCL unit price
  unit_price_incl: number;    // Actual INCL from view (0 if unknown — fallback to computed).
                              // What an INCLUSIVE save charges — see inclUnitPrice().
  price_source: string;   // 'Customer Deal' | 'Group Deal' | 'Price List' | 'None' | ''
  price_locked: boolean;  // true when a price was resolved — rep can't override
  tax_type_id: number | null;
  discount_percent: number;
  project_code: string;
  pack_size: number;      // qty must be a multiple of this (1 = no constraint)
  /** When true, the Qty input stops snapping to `pack_size`. Lets the rep
   *  intentionally order a non-pack-multiple (e.g. 7 of a 12-pack item for a
   *  spaza shop). Visually flagged in the UI. */
  pack_override: boolean;
  /** True when the price for this line came from a warehouse other than the
   *  logged-in agent's default (i.e. the agent's DC didn't have a price list
   *  entry for this stock). Shown as a small badge next to the price input. */
  is_fallback_warehouse: boolean;
  /** Price-list row whose stored incl doesn't match excl + the item's VAT
   *  (backend services/pricing.price_list_row_broken, e.g. MOO099 R25.90
   *  excl / R25.90 incl at 15%). WARNING ONLY — the app charges excl + VAT
   *  via inclUnitPrice(), and the order can still be saved. */
  price_list_broken?: boolean;
  /** When true, the rep auto-added this line via the history grid's suggested
   *  qty and hasn't yet acknowledged it. Rendered with an amber left border +
   *  dot on the draft row, and gates the Continue button until confirmed.
   *  Flips to false when the rep either edits the Qty cell OR explicitly
   *  clicks the dot. Only set on rows that originated from a suggestion —
   *  manual picker adds and bare history-row + clicks are confirmed from the
   *  start. */
  needs_confirm?: boolean;
  /** The description the line had when it was picked / loaded. An emptied
   *  Description goes back to this (else the item's own description). */
  loaded_description?: string;
  /** The price is a SCHEDULED price-list change (Pricing tab) effective on /
   *  before the delivery date that Evolution doesn't have yet. Flagged on the
   *  line; sent with the save so the order is recorded against the change. */
  scheduled_change_id?: number | null;
  scheduled_from?: string | null;
};

export function makeEmptyLine(defaultTaxTypeId: number | null = null): LineRow {
  return {
    stock_code: "",
    item_description: "",
    description: "",
    warehouse_code: "",
    warehouse_codes: [],
    available: 0,
    quantity: 1,
    uom: "",
    is_uom_item: false,
    is_whse_item: false,
    unit_price: 0,
    unit_price_incl: 0,
    price_source: "",
    price_locked: false,
    tax_type_id: defaultTaxTypeId,
    discount_percent: 0,
    project_code: "",
    pack_size: 1,
    pack_override: false,
    is_fallback_warehouse: false,
  };
}

/**
 * Snap a quantity to the nearest multiple of pack size (round half-up).
 * Returns at least one pack when qty > 0; qty 0 stays 0 so empty rows don't
 * jump to 1 just because the user tabbed through.
 */
export function snapToPack(qty: number, packSize: number): number {
  if (!packSize || packSize <= 1) return qty;
  if (qty <= 0) return 0;
  const crates = Math.max(1, Math.round(qty / packSize));
  return crates * packSize;
}

/**
 * Pick the warehouse to pre-select on a new line.
 *
 * The agent's default DC (resolved at login from `_vw_SOAgentDefaultWhse`) is
 * the single source of truth: pricing is scoped to that DC in the backend
 * resolver, and the line ships from the same DC. If the stock isn't set up
 * at the agent's DC we DO NOT fall back to any other warehouse — doing so
 * would silently ship from one DC while pricing from another (exactly the
 * '01.HOF' vs '01.HOF_MAK' bug we hit on stock '002' at SPA299, where
 * `_vw_SOInventory` listed the parent whse but the deal price lived at the
 * branch). In that case the backend price lookup returns nothing and the
 * "price not found" label blocks the save, which is the correct signal.
 *
 * Only when the agent has no default DC (edge case — e.g. a login without
 * an `_vw_SOAgentDefaultWhse` entry) do we fall back to the first warehouse
 * the stock is set up in, so a line can at least be drafted.
 */
export function pickDefaultWarehouse(
  available: string[],
  preferred?: string | null,
): string {
  if (preferred) return preferred;
  return available[0] ?? "";
}

type LinesUpdater = LineRow[] | ((prev: LineRow[]) => LineRow[]);

type Props = {
  lines: LineRow[];
  warehouses: Warehouse[];
  taxTypes: TaxType[];
  defaultTaxTypeId: number | null;
  taxMode: TaxMode;                 // DISPLAY toggle: which price/line total to show
  basis?: TaxMode;                  // SAVE basis the totals follow (default Inclusive)
  customerAccount: string | null;   // needed to resolve prices when items are picked
  onChange: (lines: LinesUpdater) => void;
  /** When set, the whole grid is locked and this message shows instead
   *  (e.g. no customer picked yet — prices depend on the customer). */
  lockedMessage?: string | null;
  /** The date prices are looked up for: the order's DELIVERY date (a
   *  scheduled price applies from its effective date). Defaults to the
   *  session date. */
  priceDate?: string | null;
  /** Bump to put the cursor in the first empty line's item box (once the
   *  grid is unlocked): Sales Order Entry after a customer is picked with
   *  Tab / Enter. */
  focusLinesKey?: number;
  /** Editing an order: lines whose price isn't the right one for the
   *  delivery date, by line index → the right price as shown (2026-12-02).
   *  Highlighted amber, with the right price under the box. */
  priceFlags?: Map<number, number> | null;
};

function rateFor(line: LineRow, taxTypes: TaxType[]): number {
  return taxTypes.find((t) => t.id === line.tax_type_id)?.rate ?? 0;
}


/**
 * Stored incl may differ from excl + VAT by up to this much and still be
 * trusted (Evolution's own inclusive price, e.g. R10.07 excl / R11.59 incl).
 * A bigger gap means the stored incl doesn't belong to this line's tax rate —
 * e.g. a 0%-VAT customer whose price list incl includes 15% — so the incl is
 * recomputed from the excl instead (no overcharge).
 * Mirrors backend services/pricing.py inclusive_unit_price().
 */
const INCL_TRUST_TOLERANCE = 0.02;

/** The incl unit price an INCLUSIVE save charges for this line — 5 decimals
 *  (utils/price.ts), never rounded to the cent. */
export function inclUnitPrice(line: LineRow, taxTypes: TaxType[]): number {
  const rate = rateFor(line, taxTypes);
  const computed = rate > 0 ? floor5(line.unit_price * (1 + rate / 100)) : price5(line.unit_price);
  const stored = line.unit_price_incl;
  if (stored > 0 && Math.abs(stored - computed) <= INCL_TRUST_TOLERANCE + 1e-6) {
    return price5(stored);
  }
  return computed;
}

/**
 * Line amounts on the order's save BASIS (not the display toggle):
 *  - "Inclusive" (all new orders): Evolution charges qty x incl unit price,
 *    rounded to the cent; excl and VAT are derived from that.
 *  - "Exclusive" (editing an older order that was saved exclusive):
 *    qty x excl, VAT added on top — how those orders were always charged.
 * `line.unit_price` stays the excl and `unit_price_incl` the incl in both.
 */
export function lineAmounts(line: LineRow, taxTypes: TaxType[], basis: TaxMode = "Inclusive") {
  const rate = rateFor(line, taxTypes);
  const discFactor = 1 - (line.discount_percent || 0) / 100;
  if (basis === "Inclusive") {
    const incl = round2(line.quantity * inclUnitPrice(line, taxTypes) * discFactor);
    const excl = rate > 0 ? round2(incl / (1 + rate / 100)) : incl;
    return { excl, tax: incl - excl, incl, rate };
  }
  const excl = line.quantity * line.unit_price * discFactor;
  const tax = excl * (rate / 100);
  return { excl, tax, incl: excl + tax, rate };
}

export function orderTotals(
  lines: LineRow[],
  taxTypes: TaxType[],
  basis: TaxMode,
  documentDiscount: number,
) {
  const raw = lines.reduce(
    (acc, l) => {
      const a = lineAmounts(l, taxTypes, basis);
      return { excl: acc.excl + a.excl, tax: acc.tax + a.tax };
    },
    { excl: 0, tax: 0 },
  );
  const discFactor = 1 - (documentDiscount || 0) / 100;
  const excl = raw.excl * discFactor;
  const tax = raw.tax * discFactor;
  return { excl, tax, incl: excl + tax };
}

/**
 * What to show in the Price input/column for the current display mode.
 * Prefers the exact stored incl (from Price List / Evolution) in Inclusive
 * mode; falls back to computing from excl when it's missing (e.g. draft lines
 * added before a price was resolved).
 */
/**
 * Amber "check price list" note under a line's price. Warning only — never
 * blocks Continue / Save: the line already charges the correct excl + VAT.
 */
export function BrokenPriceFlag({ line, taxTypes }: { line: LineRow; taxTypes: TaxType[] }) {
  if (!line.price_list_broken) return null;
  const stored = line.unit_price_incl ? `R${fmtPrice(line.unit_price_incl)}` : "no incl";
  const charged = fmtPrice(inclUnitPrice(line, taxTypes));
  return (
    <div
      className="text-[9px] text-amber-700 font-semibold leading-tight mt-0.5 cursor-help"
      title={
        `Price list error: stored incl ${stored} doesn't match excl ` +
        `R${fmtPrice(line.unit_price)} + VAT. Evolution would charge the stored ` +
        `incl; this order charges the correct R${charged}. You can carry on — ` +
        `please ask for the price list to be fixed.`
      }
    >
      check price list
    </div>
  );
}

/**
 * A line whose price-list price is a scheduled change Evolution only gets on
 * that date (information only — the order is charged the agreed price for
 * its delivery date).
 *  - default: blue "new from 16 Nov" under the price (Sales Order Entry)
 *  - compact: a small blue dot (Order Assistant, 2026-12-02); click it for
 *    the details in a small pop-up (its X / a click elsewhere / Esc closes).
 */
export function ScheduledPriceFlag({ line, compact = false }: { line: LineRow; compact?: boolean }) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [popId] = useState(newPopoverId);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    const offOther = onOtherOpen(popId, close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
      offOther();
    };
  }, [pos, popId]);
  const scheduled = !!line.scheduled_change_id && !!line.scheduled_from && line.price_source === "Price List";
  // Deal prices get a dot too (2026-12-06): green = customer deal, pink =
  // group deal (utils/dealStyle, same colours as the Customer / Group chips).
  const deal = compact ? dealKindOf(line.price_source) : null;
  // Compact: keep the dot's space on every line, so the price boxes line up.
  if (!scheduled && !deal) return compact ? <span className="inline-block w-1.5 flex-shrink-0" aria-hidden /> : null;
  if (deal) {
    const st = DEAL_STYLE[deal];
    const text = deal === "GROUP" ? "Group deal price" : "Customer deal price";
    return (
      <>
        <button
          type="button"
          tabIndex={-1}
          aria-label={text}
          title={text}
          className={`flex-shrink-0 w-1.5 h-1.5 rounded-full ${st.dot} hover:ring-2 hover:ring-gray-200 cursor-pointer`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const width = 200;
            if (!pos) announceOpen(popId);
            setPos(pos ? null : { top: r.bottom + 6, left: Math.max(8, Math.min(r.left - 8, window.innerWidth - width - 8)) });
          }}
        />
        {pos && (
          <div
            className="fixed z-50 rounded border border-gray-200 bg-white px-2 py-1 text-left text-[11px] leading-snug text-gray-700 shadow-sm"
            style={{ top: pos.top, left: pos.left }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-normal text-gray-700">
                <span className={`inline-block w-1.5 h-1.5 rounded-full ${st.dot}`} />
                {text}
              </span>
              <button className="text-gray-400 hover:text-gray-700 leading-none" title="Close" onClick={() => setPos(null)}>
                ×
              </button>
            </div>
          </div>
        )}
      </>
    );
  }
  const d = new Date(`${line.scheduled_from!}T00:00:00`);
  const label = `${d.getDate()} ${d.toLocaleDateString("en-ZA", { month: "short" })}`; // "4 Dec"
  if (!compact) {
    return (
      <div
        className="text-[9px] text-blue-700 font-semibold leading-tight mt-0.5 cursor-help"
        title={`Scheduled price from ${label}. Evolution gets it on ${label}. Nothing to do.`}
      >
        new from {label}
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`New price from ${label}`}
        className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-blue-600 hover:ring-2 hover:ring-blue-200 cursor-pointer"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          // Under the dot, kept inside the window.
          const r = e.currentTarget.getBoundingClientRect();
          const width = 170;
          if (!pos) announceOpen(popId);
          setPos(pos ? null : { top: r.bottom + 6, left: Math.max(8, Math.min(r.left - 8, window.innerWidth - width - 8)) });
        }}
      />
      {pos && (
        <div
          className="fixed z-50 rounded border border-gray-200 bg-white px-2 py-1 text-left text-[11px] leading-snug text-gray-700 shadow-sm"
          style={{ top: pos.top, left: pos.left }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-normal text-gray-700">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-500" />
              New price from {label}
            </span>
            <button className="text-gray-400 hover:text-gray-700 leading-none" title="Close" onClick={() => setPos(null)}>
              ×
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function displayPrice(line: LineRow, taxTypes: TaxType[], mode: TaxMode): number {
  if (mode === "Inclusive") return inclUnitPrice(line, taxTypes);
  return line.unit_price;
}

/**
 * Translate a value typed in the Price input back into both stored prices,
 * so the pair stays consistent regardless of which mode the user edits in.
 * Returns a partial LineRow patch.
 */
export function priceEditFromDisplay(
  typed: number,
  line: LineRow,
  taxTypes: TaxType[],
  mode: TaxMode,
): Partial<LineRow> {
  const rate = rateFor(line, taxTypes);
  if (mode === "Inclusive") {
    const incl = typed;
    const excl = rate > 0 ? floor5(incl / (1 + rate / 100)) : incl;
    return { unit_price: excl, unit_price_incl: incl };
  }
  const excl = typed;
  const incl = rate > 0 ? floor5(excl * (1 + rate / 100)) : excl;
  return { unit_price: excl, unit_price_incl: incl };
}

type FocusTarget = { row: number; col?: number };

export function LineItemsGrid({
  lines, warehouses, taxTypes, defaultTaxTypeId, taxMode, basis = "Inclusive", customerAccount, onChange,
  lockedMessage, priceDate, focusLinesKey = 0, priceFlags = null,
}: Props) {
  const locked = !!lockedMessage;
  const { defaultWarehouseCode, sessionDate: authSessionDate } = useAuth();
  const sessionDate = priceDate || authSessionDate;
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const focusTarget = useRef<FocusTarget | null>(null);
  const prevLineCount = useRef(lines.length);
  const editedInputs = useRef<WeakSet<HTMLElement>>(new WeakSet());
  // The latest lines, for handlers that run after a re-render (an item
  // picker commit that waited for a search). Every write below is a
  // functional update on the CURRENT lines, so a late handler can never
  // put back an older copy of the order (old item code, old qty).
  const linesRef = useRef(lines);
  linesRef.current = lines;

  // Flash state for the "already on the order" row cue. Mirrors the draft
  // panel's behaviour: rep tries to add a duplicate stock → the existing
  // row flashes blue and gets focused instead of a second line being
  // created. flashRowKey bumps on every duplicate attempt so the CSS
  // animation restarts even for rapid repeat picks.
  const [flashRowIdx, setFlashRowIdx] = useState<number | null>(null);
  const [flashRowKey, setFlashRowKey] = useState(0);
  function flashExistingRow(idx: number) {
    setFlashRowIdx(idx);
    setFlashRowKey((k) => k + 1);
    // Scroll the row into view and move the keyboard caret to its Qty cell
    // so the rep can adjust immediately.
    requestAnimationFrame(() => {
      const row = tbodyRef.current?.children[idx] as HTMLTableRowElement | undefined;
      if (!row) return;
      row.scrollIntoView({ block: "nearest", behavior: "smooth" });
      const qty = row.querySelector<HTMLInputElement>("td[data-qty] input");
      if (qty) {
        qty.focus();
        qty.select();
      }
    });
    setTimeout(() => setFlashRowIdx(null), 2000);
  }

  function focusRowCol(rowIdx: number, colIdx?: number) {
    const rows = tbodyRef.current?.children;
    const row = rows?.[rowIdx] as HTMLTableRowElement | undefined;
    if (!row) return;
    let focusable: HTMLElement | null | undefined;
    if (colIdx !== undefined) {
      const cell = row.children[colIdx] as HTMLTableCellElement | undefined;
      focusable = cell?.querySelector<HTMLElement>(
        "input:not([disabled]), button:not([disabled]):not(.row-remove)"
      );
    }
    if (!focusable) {
      focusable = row.querySelector<HTMLElement>(
        "input:not([disabled]), button:not([disabled]):not(.row-remove)"
      );
    }
    focusable?.focus();
    if (focusable instanceof HTMLInputElement) focusable.select?.();
  }

  function focusInCells(cells: Element[], start: number, dir: -1 | 1): boolean {
    for (let i = start; i >= 0 && i < cells.length; i += dir) {
      const target = cells[i].querySelector<HTMLElement>(
        "input:not([disabled]), button:not([disabled]):not(.row-remove)"
      );
      if (target) {
        target.focus();
        if (target instanceof HTMLInputElement) target.select?.();
        return true;
      }
    }
    return false;
  }

  function navigateSideways(row: HTMLTableRowElement, currentCell: Element, dir: -1 | 1) {
    const cells = Array.from(row.children);
    const currentIdx = cells.indexOf(currentCell);
    if (focusInCells(cells, currentIdx + dir, dir)) return;

    const tbody = tbodyRef.current;
    if (!tbody) return;
    const rows = Array.from(tbody.children);
    const rowIdx = rows.indexOf(row);
    const neighborRow = rows[rowIdx + dir] as HTMLTableRowElement | undefined;
    if (!neighborRow) return;
    const neighborCells = Array.from(neighborRow.children);
    const start = dir === 1 ? 0 : neighborCells.length - 1;
    focusInCells(neighborCells, start, dir);
  }

  // Cursor to the lines (focusLinesKey bumped), as soon as they unlock.
  const focusLinesDone = useRef(0);
  useEffect(() => {
    if (!focusLinesKey || focusLinesKey === focusLinesDone.current || locked) return;
    focusLinesDone.current = focusLinesKey;
    requestAnimationFrame(() => {
      const rows = Array.from(tbodyRef.current?.children ?? []) as HTMLTableRowElement[];
      const itemInput = (r: HTMLTableRowElement) => r.cells[2]?.querySelector<HTMLInputElement>("input");
      const target = rows.map(itemInput).find((el) => el && !el.disabled && !el.value) ?? (rows[0] && itemInput(rows[0]));
      if (target) {
        target.focus();
        target.select();
      }
    });
  }, [focusLinesKey, locked]);

  useEffect(() => {
    const target = focusTarget.current;
    if (target !== null && lines.length !== prevLineCount.current) {
      focusTarget.current = null;
      requestAnimationFrame(() => {
        const rows = tbodyRef.current?.children;
        if (!rows || rows.length === 0) return;
        const idx = Math.max(0, Math.min(target.row, rows.length - 1));
        focusRowCol(idx, target.col);
      });
    }
    prevLineCount.current = lines.length;
  }, [lines.length]);

  function updateLine(idx: number, patch: Partial<LineRow>) {
    onChange((prev) => prev.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  }
  function removeLineAt(idx: number, targetCol?: number) {
    focusTarget.current = { row: Math.max(0, idx - 1), col: targetCol };
    onChange((prev) => prev.filter((_, i) => i !== idx));
  }
  function appendLine(targetCol?: number) {
    focusTarget.current = { row: linesRef.current.length, col: targetCol };
    onChange((prev) => [...prev, makeEmptyLine(defaultTaxTypeId)]);
  }

  // Enter on a line (2026-12-02): on to the NEXT line's stock code box — a
  // new line when this is the last one and it has an item. After Enter picks
  // an item that's already on the order, the cursor stays on that line's Qty.
  const ITEM_COL = 2;
  const dupFlashed = useRef(false);
  function goNextLine(rowIdx: number, afterPick = false) {
    if (afterPick && dupFlashed.current) {
      dupFlashed.current = false;
      return;
    }
    const cur = linesRef.current;
    if (rowIdx < cur.length - 1) focusRowCol(rowIdx + 1, ITEM_COL);
    else if (!locked && cur[rowIdx]?.stock_code) appendLine(ITEM_COL);
  }

  function onGridKeyDown(e: React.KeyboardEvent<HTMLTableSectionElement>) {
    const target = e.target as HTMLElement;
    const cell = target.closest("td");
    const row = target.closest("tr") as HTMLTableRowElement | null;
    const tbody = tbodyRef.current;
    if (!cell || !row || !tbody) return;

    // Enter in any line cell: next line. The stock code box handles its own
    // Enter when a code is typed (it picks the item first, then moves on);
    // Enter there without typing just moves on.
    if (e.key === "Enter" && !e.defaultPrevented && target instanceof HTMLInputElement) {
      const rowIdx = Array.from(tbody.children).indexOf(row);
      if (rowIdx >= 0) {
        e.preventDefault();
        target.blur();      // commits a cell being edited (e.g. Qty) first
        goNextLine(rowIdx);
      }
      return;
    }

    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (!(target instanceof HTMLInputElement)) return;
      // If the input is showing a text selection (fresh focus with
      // `selectOnFocus`, or a Ctrl+A), the first arrow key just collapses
      // the selection to the appropriate end so the user can keep typing
      // / backspacing from there. A second press then falls through to
      // the usual column-nav behaviour.
      if (target.selectionStart !== target.selectionEnd) {
        const end = e.key === "ArrowRight" ? target.value.length : 0;
        target.setSelectionRange(end, end);
        e.preventDefault();
        return;
      }
      if (editedInputs.current.has(target)) return;
      e.preventDefault();
      navigateSideways(row, cell, e.key === "ArrowLeft" ? -1 : 1);
      return;
    }

    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;

    const rowIndex = Array.from(tbody.children).indexOf(row);
    const colIndex = Array.from(row.children).indexOf(cell);
    if (rowIndex < 0 || colIndex < 0) return;

    if (e.key === "ArrowDown") {
      if (rowIndex < lines.length - 1) {
        e.preventDefault();
        focusRowCol(rowIndex + 1, colIndex);
      } else if (!locked && lines[rowIndex]?.stock_code) {
        e.preventDefault();
        appendLine(colIndex);
      }
    } else {
      if (rowIndex === 0) return;
      e.preventDefault();
      const currentEmpty = !lines[rowIndex]?.stock_code;
      if (currentEmpty && lines.length > 1) {
        removeLineAt(rowIndex, colIndex);
      } else {
        focusRowCol(rowIndex - 1, colIndex);
      }
    }
  }

  function onGridFocus(e: React.FocusEvent<HTMLTableSectionElement>) {
    if (e.target instanceof HTMLInputElement) {
      editedInputs.current.delete(e.target);
    }
  }

  function onGridInput(e: React.FormEvent<HTMLTableSectionElement>) {
    if (e.target instanceof HTMLInputElement) {
      editedInputs.current.add(e.target);
    }
  }

  const warehouseOptions = warehouses.map((w) => ({
    key: w.code, display: w.code, description: w.description,
  }));

  const priceLabel = taxMode === "Inclusive" ? "Price (incl)" : "Price (excl)";
  const lineTotalLabel = taxMode === "Inclusive" ? "Line Incl" : "Line Excl";
  // No lines at all (every line removed) counts as "ready for a new one",
  // otherwise Add Line stays disabled until the screen is reopened.
  const lastLineHasItem = lines.length === 0 || !!lines[lines.length - 1].stock_code;

  // Qty column: wide enough for the longest quantity on the order, decimals
  // included (2026-11-13). A <th> width is only a HINT in an auto-layout
  // table — when the grid is squeezed the browser shrank Qty anyway, and
  // the inputs (width:100%) asked for no minimum, so quantities were cut
  // off. The cell's inner box now has a hard min-width (QTY_MIN_PX), which
  // the table must respect. 9 px per character (12 px tabular digits are
  // ~7 px, slack for DPI scaling) + input padding/border (14) + the pack
  // lock button and gap (20). Floor 72 px; grows with longer quantities.
  const maxQtyChars = Math.max(
    3,
    ...lines.map((l) => String(Math.round((l.quantity || 0) * 100) / 100).length),
  );
  const qtyInnerPx = Math.max(72, maxQtyChars * 9 + 14 + 20);
  const qtyColumnPx = qtyInnerPx + 10; // + td padding
  // Disc % isn't captured any more; the column only comes back for an order
  // that already carries a line discount, so a discount is never hidden.
  const showDiscount = lines.some((l) => (l.discount_percent || 0) !== 0);

  return (
    <section className="panel grid-panel">
      <header className="panel-header">
        Lines
        {locked && (
          <span className="ml-3 text-xs font-semibold text-amber-700">{lockedMessage}</span>
        )}
      </header>
      <div className="grid-scroll">
        <table className="line-grid line-grid--left">
          <thead>
            <tr>
              <th style={{ width: 30 }}>#</th>
              <th style={{ width: 42 }}>Mod</th>
              <th style={{ width: 130 }}>Item</th>
              <th style={{ width: 240 }}>Description</th>
              <th style={{ width: 125 }}>Warehouse</th>
              <th style={{ width: 70 }}>Avail.</th>
              <th style={{ width: 50 }}>Pack</th>
              <th style={{ width: qtyColumnPx, minWidth: qtyColumnPx }}>Qty</th>
              <th style={{ width: 50 }}>UOM</th>
              <th style={{ width: 100 }}>{priceLabel}</th>
              <th style={{ width: 55 }}>Rate %</th>
              {showDiscount && <th style={{ width: 60 }}>Disc %</th>}
              <th style={{ width: 100 }}>{lineTotalLabel}</th>
              <th style={{ width: 90 }}>Tax Amt</th>
              <th style={{ width: 28 }}></th>
            </tr>
          </thead>
          <tbody
            ref={tbodyRef}
            onKeyDown={onGridKeyDown}
            onFocus={onGridFocus}
            onInput={onGridInput}
          >
            {lines.map((line, i) => {
              const { excl: lineExcl, tax: lineTax, incl: lineIncl, rate } = lineAmounts(line, taxTypes, basis);
              const lineDisplayed = taxMode === "Inclusive" ? lineIncl : lineExcl;
              const hasItem = !!line.stock_code;
              const cellsDisabled = !hasItem || locked;
              const isFlashing = flashRowIdx === i;
              const rightPrice = priceFlags?.get(i);
              return (
                <tr
                  // Remount the row on each duplicate attempt so the CSS
                  // animation restarts, even when the rep picks the same
                  // dup twice.
                  key={isFlashing ? `flash-${flashRowKey}-${i}` : i}
                  className={isFlashing ? "row-flash-blue" : rightPrice != null ? "bg-amber-50" : undefined}
                >
                  <td className="num">{i + 1}</td>
                  <td>ST</td>
                  <td>
                    <ItemPicker
                      value={line.stock_code}
                      disabled={locked}
                      placeholder={locked ? "Pick a customer first" : undefined}
                      onEnterPick={() => goNextLine(i, true)}
                      onSelect={(item) => {
                        if (locked) return;
                        dupFlashed.current = false;
                        // Read the CURRENT line (this can run after a
                        // re-render, when the picker waited for a search).
                        const cur = linesRef.current;
                        const line = cur[i] ?? makeEmptyLine(defaultTaxTypeId);
                        // Duplicate guard: this stock is already on another
                        // line → don't create a duplicate, flash the existing
                        // row and focus its Qty cell instead. Same UX as
                        // the Order Assistant draft panel.
                        const dupIdx = cur.findIndex(
                          (l, idx) => idx !== i && l.stock_code === item.code,
                        );
                        if (dupIdx >= 0) {
                          dupFlashed.current = true;
                          flashExistingRow(dupIdx);
                          return;
                        }
                        const linked = item.warehouse_codes ?? [];
                        // If the user already picked a warehouse on this row
                        // and it's still valid for the new item, keep it.
                        // Otherwise default to 01.HOF_POL (telesales default).
                        const keptWhse = item.is_whse_item
                          ? line.warehouse_code &&
                            (linked.length === 0 ||
                              linked.includes(line.warehouse_code))
                            ? line.warehouse_code
                            : pickDefaultWarehouse(linked, defaultWarehouseCode)
                          : "";
                        const pack = item.pack_size || 1;
                        updateLine(i, {
                          stock_code: item.code,
                          item_description: item.description,
                          description: item.description,
                          loaded_description: item.description,
                          uom: item.uom,
                          is_uom_item: item.is_uom_item,
                          is_whse_item: item.is_whse_item,
                          available: item.available,
                          // Customer's tax type wins (Evolution: a 0% customer like ZBF01D pays no VAT on any item); else the item's.
                          tax_type_id: defaultTaxTypeId ?? item.default_tax_type_id ?? null,
                          warehouse_code: keptWhse,
                          warehouse_codes: linked,
                          pack_size: pack,
                          // Snap current qty up to one pack so the row is valid immediately
                          quantity: snapToPack(line.quantity || pack, pack),
                          // Reset price state — will be filled by the resolver below
                          unit_price: 0,
                          price_source: "",
                          price_locked: false,
                          price_list_broken: false,
                          scheduled_change_id: null,
                          scheduled_from: null,
                        });

                        if (customerAccount) {
                          const pickedCode = item.code;
                          api
                            .getCustomerPrices(customerAccount, [pickedCode], sessionDate!, defaultWarehouseCode)
                            .then((map) => {
                              const p = map[pickedCode];
                              // Store both prices — unit_price = excl is the
                              // invariant used by totals/tax math, and
                              // unit_price_incl is the actual Price List incl
                              // used by the Incl display. `resolvedPriceSource`
                              // enforces the "zero price on a Price-List row =
                              // not found" rule for non-crates.
                              const excl = p?.excl_price ?? 0;
                              const incl = p?.incl_price ?? 0;
                              const source = resolvedPriceSource(pickedCode, excl, p?.source ?? null);
                              onChange((prev) =>
                                prev.map((l, idx) =>
                                  idx === i && l.stock_code === pickedCode
                                    ? {
                                        ...l,
                                        unit_price: excl,
                                        unit_price_incl: incl,
                                        price_source: source,
                                        price_locked: excl > 0,
                                        is_fallback_warehouse: p?.is_fallback_warehouse ?? false,
                                        price_list_broken: p?.price_list_broken ?? false,
                                        scheduled_change_id: p?.scheduled_change_id ?? null,
                                        scheduled_from: p?.scheduled_from ?? null,
                                      }
                                    : l,
                                ),
                              );
                            })
                            .catch(() => {
                              const source = resolvedPriceSource(pickedCode, 0, null);
                              onChange((prev) =>
                                prev.map((l, idx) =>
                                  idx === i && l.stock_code === pickedCode
                                    ? { ...l, price_source: source, price_locked: false, is_fallback_warehouse: false }
                                    : l,
                                ),
                              );
                            });
                        }
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="cell-input"
                      value={line.description}
                      disabled={cellsDisabled}
                      maxLength={100}
                      onChange={(e) => updateLine(i, { description: e.target.value })}
                      // Never left empty: a blank description goes back to
                      // the item's own description when the cell is left.
                      onBlur={(e) => {
                        if (!e.target.value.trim()) {
                          updateLine(i, { description: line.loaded_description || line.item_description });
                        }
                      }}
                    />
                  </td>
                  <td>
                    <SelectCell
                      value={line.warehouse_code || null}
                      options={warehouseOptions.filter((w) => {
                        const code = w.key as string;
                        // The agent's default DC is always a valid option,
                        // even if `_vw_SOInventory` doesn't list it for this
                        // stock — pricing happens at the DC regardless. When
                        // the agent has a default DC we lock the dropdown to
                        // it, so the rep can't accidentally pick a shipping
                        // whse that doesn't match the pricing one.
                        if (defaultWarehouseCode) {
                          return code === defaultWarehouseCode;
                        }
                        // No default DC configured — fall back to showing
                        // every warehouse the stock is in so a line can
                        // still be drafted.
                        return line.warehouse_codes.includes(code);
                      })}
                      disabled={cellsDisabled || !line.is_whse_item}
                      onChange={(v) => updateLine(i, { warehouse_code: (v as string) ?? "" })}
                    />
                  </td>
                  <td className="num">{line.is_whse_item ? fmtNumber(line.available) : ""}</td>
                  <td className="num">
                    {hasItem && line.pack_size > 1 ? `× ${line.pack_size}` : ""}
                  </td>
                  <td data-qty>
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(0, 1fr) auto",
                        alignItems: "center",
                        gap: 2,
                        minWidth: qtyInnerPx,
                      }}
                    >
                      <NumberCell
                        className="cell-input num"
                        value={line.quantity}
                        disabled={cellsDisabled}
                        selectOnFocus
                        snapStep={
                          line.pack_override || line.pack_size <= 1
                            ? undefined
                            : line.pack_size
                        }
                        onChange={(v) => updateLine(i, { quantity: v })}
                      />
                      {line.pack_size > 1 && (
                        <button
                          type="button"
                          disabled={cellsDisabled}
                          onClick={() => {
                            const nextOverride = !line.pack_override;
                            // Re-locking (override off) must snap any off-pack
                            // qty — otherwise the rep could unlock, type an
                            // off-pack value, re-lock, and leave the row looking
                            // like a locked-pack order with the wrong qty.
                            const nextQty = nextOverride
                              ? line.quantity
                              : snapToPack(line.quantity, line.pack_size);
                            updateLine(i, {
                              pack_override: nextOverride,
                              quantity: nextQty,
                            });
                          }}
                          title={
                            line.pack_override
                              ? "Pack size override is ON — click to re-enable pack snapping"
                              : "Click to allow a non-pack-multiple qty"
                          }
                          className={`flex-shrink-0 p-0.5 rounded ${
                            cellsDisabled
                              ? "text-gray-200 cursor-not-allowed"
                              : line.pack_override
                              ? "text-amber-600 hover:bg-amber-50"
                              : "text-gray-300 hover:text-gray-500 hover:bg-gray-50"
                          }`}
                        >
                          {line.pack_override ? (
                            <Unlock className="w-3 h-3" />
                          ) : (
                            <Lock className="w-3 h-3" />
                          )}
                        </button>
                      )}
                    </div>
                    {line.pack_size > 1 &&
                      line.quantity > 0 &&
                      line.quantity % line.pack_size !== 0 && (
                        <div className="text-[9px] text-amber-700 font-semibold leading-tight mt-0.5">
                          off-pack
                        </div>
                      )}
                  </td>
                  <td>{line.is_uom_item ? line.uom : ""}</td>
                  <td>
                    {/* Blue dot (scheduled price) just left of the box, like
                        the Order Assistant (2026-12-02). */}
                    <div className="flex items-center gap-1">
                    <ScheduledPriceFlag line={line} compact />
                    <NumberCell
                      className={`cell-input num flex-1 min-w-0${rightPrice != null ? " !border-amber-400 !bg-amber-100" : ""}`}
                      value={displayPrice(line, taxTypes, taxMode)}
                      decimals={5}
                      // Price is never editable — Price List / Deals resolver
                      // is the single source of truth. Lines with
                      // source=None (price not found at the rep's DC) show
                      // the "price not found" label below and block
                      // Continue upstream.
                      disabled
                      title={
                        rightPrice != null
                          ? `Not the price for this delivery date: should be ${fmtPrice(rightPrice)}`
                          : line.price_source && line.price_source !== "None"
                          ? `Price from ${line.price_source}`
                          : "No price found for this stock at your DC"
                      }
                      onChange={(v) =>
                        updateLine(i, priceEditFromDisplay(v, line, taxTypes, taxMode))
                      }
                    />
                    </div>
                    {rightPrice != null && (
                      <div className="text-[9px] text-amber-800 font-semibold leading-tight mt-0.5 text-right">
                        → {fmtPrice(rightPrice)}
                      </div>
                    )}
                    {line.price_source === "None" && (
                      <div className="text-[9px] text-red-700 font-semibold leading-tight mt-0.5">
                        price not found
                      </div>
                    )}
                    <BrokenPriceFlag line={line} taxTypes={taxTypes} />
                  </td>
                  <td className="num">{hasItem ? fmtNumber(rate) : ""}</td>
                  {showDiscount && (
                    <td>
                      <NumberCell
                        className="cell-input num"
                        value={line.discount_percent}
                        disabled={cellsDisabled}
                        onChange={(v) => updateLine(i, { discount_percent: v })}
                      />
                    </td>
                  )}
                  <td className="num">{hasItem ? fmtNumber(lineDisplayed) : ""}</td>
                  <td className="num">{hasItem ? fmtNumber(lineTax) : ""}</td>
                  <td>
                    <button className="row-remove" onClick={() => removeLineAt(i)} title="Remove line" disabled={locked}>×</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="grid-footer">
        <button
          className="btn btn-secondary"
          onClick={() => appendLine()}
          disabled={!lastLineHasItem || locked}
          title={
            locked ? lockedMessage ?? ""
            : lastLineHasItem ? "" : "Pick an item on the last line before adding a new one"
          }
        >
          + Add Line
        </button>
      </div>
    </section>
  );
}
