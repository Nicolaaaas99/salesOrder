import { useEffect, useRef, useState } from "react";
import { Lock, Unlock } from "lucide-react";
import type { Warehouse, TaxType } from "../api/types";
import { api } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { ItemPicker } from "./ItemPicker";
import { NumberCell } from "./NumberCell";
import { SelectCell } from "./SelectCell";
import { fmtNumber } from "../utils/format";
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
};

function rateFor(line: LineRow, taxTypes: TaxType[]): number {
  return taxTypes.find((t) => t.id === line.tax_type_id)?.rate ?? 0;
}

function round2(n: number): number {
  // Half-up to the cent; the epsilon absorbs float noise (1.005 -> 1.01).
  return Math.round((n + Math.sign(n) * 1e-9) * 100) / 100;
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

/** The incl unit price an INCLUSIVE save charges for this line. */
export function inclUnitPrice(line: LineRow, taxTypes: TaxType[]): number {
  const rate = rateFor(line, taxTypes);
  const computed = rate > 0 ? round2(line.unit_price * (1 + rate / 100)) : round2(line.unit_price);
  const stored = line.unit_price_incl;
  if (stored > 0 && Math.abs(stored - computed) <= INCL_TRUST_TOLERANCE + 1e-6) {
    return round2(stored);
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
  const stored = line.unit_price_incl ? `R${line.unit_price_incl.toFixed(2)}` : "no incl";
  const charged = inclUnitPrice(line, taxTypes).toFixed(2);
  return (
    <div
      className="text-[9px] text-amber-700 font-semibold leading-tight mt-0.5 cursor-help"
      title={
        `Price list error: stored incl ${stored} doesn't match excl ` +
        `R${line.unit_price.toFixed(2)} + VAT. Evolution would charge the stored ` +
        `incl; this order charges the correct R${charged}. You can carry on — ` +
        `please ask for the price list to be fixed.`
      }
    >
      check price list
    </div>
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
    const excl = rate > 0 ? round2(incl / (1 + rate / 100)) : incl;
    return { unit_price: excl, unit_price_incl: incl };
  }
  const excl = typed;
  const incl = rate > 0 ? round2(excl * (1 + rate / 100)) : excl;
  return { unit_price: excl, unit_price_incl: incl };
}

type FocusTarget = { row: number; col?: number };

export function LineItemsGrid({
  lines, warehouses, taxTypes, defaultTaxTypeId, taxMode, basis = "Inclusive", customerAccount, onChange,
  lockedMessage,
}: Props) {
  const locked = !!lockedMessage;
  const { defaultWarehouseCode, sessionDate } = useAuth();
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
        qty.setSelectionRange(qty.value.length, qty.value.length);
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

  function onGridKeyDown(e: React.KeyboardEvent<HTMLTableSectionElement>) {
    const target = e.target as HTMLElement;
    const cell = target.closest("td");
    const row = target.closest("tr") as HTMLTableRowElement | null;
    const tbody = tbodyRef.current;
    if (!cell || !row || !tbody) return;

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
  const lastLineHasItem = lines.length > 0 && !!lines[lines.length - 1].stock_code;

  // Qty column: wide enough for the longest quantity on the order, decimals
  // included. A <th> width is only a HINT in an auto-layout table, so the
  // cell's inner box gets a hard min-width (qtyInnerPx) the table must
  // respect: 9 px per character + input padding/border (14) + the pack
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
              return (
                <tr
                  // Remount the row on each duplicate attempt so the CSS
                  // animation restarts, even when the rep picks the same
                  // dup twice.
                  key={isFlashing ? `flash-${flashRowKey}-${i}` : i}
                  className={isFlashing ? "row-flash-blue" : undefined}
                >
                  <td className="num">{i + 1}</td>
                  <td>ST</td>
                  <td>
                    <ItemPicker
                      value={line.stock_code}
                      disabled={locked}
                      placeholder={locked ? "Pick a customer first" : undefined}
                      onSelect={(item) => {
                        if (locked) return;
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
                          uom: item.uom,
                          is_uom_item: item.is_uom_item,
                          is_whse_item: item.is_whse_item,
                          available: item.available,
                          tax_type_id: item.default_tax_type_id ?? defaultTaxTypeId,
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
                          updateLine(i, { description: line.item_description });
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
                    <NumberCell
                      className="cell-input num"
                      value={displayPrice(line, taxTypes, taxMode)}
                      // Price is never editable — Price List / Deals resolver
                      // is the single source of truth. Lines with
                      // source=None (price not found at the rep's DC) show
                      // the "price not found" label below and block
                      // Continue upstream.
                      disabled
                      title={
                        line.price_source && line.price_source !== "None"
                          ? `Price from ${line.price_source}`
                          : "No price found for this stock at your DC"
                      }
                      onChange={(v) =>
                        updateLine(i, priceEditFromDisplay(v, line, taxTypes, taxMode))
                      }
                    />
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
