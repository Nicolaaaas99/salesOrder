import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Trash2, Plus, Lock, Unlock, AlertCircle, X, Check } from "lucide-react";
import type {
  CustomerDetail,
  InventoryItem,
  TaxType,
  WeekTarget,
} from "../api/types";
import { fmtCurrency, fmtNumber } from "../utils/format";
import {
  type LineRow,
  type TaxMode,
  BrokenPriceFlag,
  ScheduledPriceFlag,
  displayPrice,
  lineAmounts,
  orderTotals,
  priceEditFromDisplay,
} from "./LineItemsGrid";
import { CreditStatus } from "./CreditStatus";
import { ItemPicker } from "./ItemPicker";
import { NumberCell } from "./NumberCell";
import { snapToPack } from "./LineItemsGrid";

export type DraftLine = LineRow;

type Props = {
  customer: CustomerDetail | null;
  lines: DraftLine[];
  onUpdateLine: (index: number, patch: Partial<DraftLine>) => void;
  onRemoveLine: (index: number) => void;
  onClearAll: () => void;
  onAddItem: (item: InventoryItem) => void;
  onContinue: () => void;
  /** Save the order as a draft to finish later. */
  onSaveDraft?: () => void;
  savingDraft?: boolean;
  /** Time the draft was last saved on this screen (shown under the buttons). */
  draftSavedAt?: string | null;
  /** This order continues a saved draft. */
  isDraft?: boolean;
  taxTypes: TaxType[];
  /** Object identity bumps whenever a line is added/merged; the Qty cell at
   *  `idx` is then focused + scrolled into view. */
  focusTarget?: { idx: number } | null;
  /** Count of unprocessed sales orders for this customer (any date). When
   *  > 0, a clickable pill is shown next to the "Existing orders" line in
   *  the credit status area. */
  unprocessedCount?: number;
  /** Tier of the oldest/worst unprocessed order's delivery date — tints the
   *  count badge so an overdue order makes the pill red. */
  unprocessedWorstTier?: import("../utils/deliveryAge").DeliveryAgeTier;
  onShowUnprocessed?: () => void;
  /** Set by the parent when the item picker rejects an in-history pick.
   *  Renders a short notice above the picker telling the rep to add it from
   *  the history grid instead. Cleared automatically on the next successful
   *  add, or manually via `onDismissBlocked`. */
  blockedPick?: { code: string; description: string; category: string } | null;
  onDismissBlocked?: () => void;
  /** Shown briefly when Continue is blocked because the rep hasn't opened
   *  every category in the history yet. The blue highlight on each
   *  unopened category is the primary signal; this is just a text nudge. */
  continueBlockMsg?: string | null;
  /** Dismiss the Continue-block banner — fires on outside-click or an
   *  explicit close. The highlighted categories stay highlighted; only
   *  the banner goes away. */
  onDismissContinueBlock?: () => void;
  /** Imperative "flash this draft row blue once" trigger — fires when the
   *  rep clicks + on an item that's already in the draft so they can see
   *  which row is theirs on this panel. */
  focusRowFlash?: { code: string; bumpKey: number } | null;
  /** Management targets for the delivery week (Phase 4). Renders the
   *  "this week's targets" progress strip; nothing shows when empty. */
  weekTargets?: WeekTarget[];
};

// The draft becomes a new order, which is saved tax-INCLUSIVE: show the incl
// price and incl line totals — exactly what Evolution will charge.
const taxMode: TaxMode = "Inclusive";

const STRIP_COLLAPSED_ROWS = 3;

/** Target-vs-committed progress for the delivery week. Committed = already
 *  invoiced this week + open sales orders + what's in this draft. */
function WeekTargetStrip({ targets, lines }: { targets: WeekTarget[]; lines: LineRow[] }) {
  const [expanded, setExpanded] = useState(false);
  const rows = useMemo(() => {
    const drafted = new Map<string, number>();
    lines.forEach((l) => {
      if (!l.stock_code) return;
      const k = l.stock_code.trim().toUpperCase();
      drafted.set(k, (drafted.get(k) || 0) + (l.quantity || 0));
    });
    return targets
      .map((t) => {
        const inDraft = drafted.get(t.stock_code.trim().toUpperCase()) || 0;
        const committed = t.covered_qty + inDraft;
        const pct = t.target_qty > 0 ? Math.min(100, (committed / t.target_qty) * 100) : 100;
        return { t, inDraft, committed, pct, met: committed >= t.target_qty - 1e-6 };
      })
      // Unmet first, then by how far behind they are.
      .sort((a, b) => Number(a.met) - Number(b.met) || a.pct - b.pct);
  }, [targets, lines]);

  if (rows.length === 0) return null;
  const metCount = rows.filter((r) => r.met).length;
  const visible = expanded ? rows : rows.slice(0, STRIP_COLLAPSED_ROWS);

  return (
    <div className="border-b bg-blue-50/60 px-2 py-1.5 text-xs" data-testid="week-target-strip">
      <div className="flex items-center justify-between mb-1">
        <span className="font-semibold text-blue-900">
          🎯 This week's targets
        </span>
        <span className={metCount === rows.length ? "text-emerald-700 font-semibold" : "text-gray-600"}>
          {metCount} of {rows.length} met
        </span>
      </div>
      <ul className="space-y-1">
        {visible.map(({ t, inDraft, committed, pct, met }) => (
          <li
            key={t.stock_code}
            title={
              `${t.stock_code} — ${t.description}\n` +
              `Target: ${fmtNumber(t.target_qty)} (forecast ${fmtNumber(t.forecast_qty)})\n` +
              `Already ordered / invoiced this week: ${fmtNumber(t.covered_qty)}\n` +
              `In this draft: ${fmtNumber(inDraft)}\n` +
              (t.source === "OVERRIDE"
                ? "Set manually by a manager"
                : t.scenario_names.length ? `From: ${t.scenario_names.join(", ")}` : "")
            }
          >
            <div className="flex items-center gap-2">
              <span className="w-24 truncate font-medium text-gray-800">
                {t.stock_code}
                <span className="ml-1 font-normal text-gray-500">{t.description}</span>
              </span>
              <div className="flex-1 h-1.5 rounded bg-gray-200 overflow-hidden">
                <div
                  className={`h-full rounded ${met ? "bg-emerald-500" : "bg-blue-500"}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <span className={`font-mono whitespace-nowrap ${met ? "text-emerald-700" : "text-gray-700"}`}>
                {fmtNumber(committed)} / {fmtNumber(t.target_qty)}
              </span>
            </div>
          </li>
        ))}
      </ul>
      {rows.length > STRIP_COLLAPSED_ROWS && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-blue-700 hover:underline"
        >
          {expanded ? "Show less" : `Show all ${rows.length}`}
        </button>
      )}
    </div>
  );
}

export function DraftOrderPanel({
  customer,
  lines,
  onUpdateLine,
  onRemoveLine,
  onClearAll,
  onAddItem,
  onContinue,
  onSaveDraft,
  savingDraft = false,
  draftSavedAt = null,
  isDraft = false,
  taxTypes,
  focusTarget,
  unprocessedCount,
  unprocessedWorstTier,
  onShowUnprocessed,
  blockedPick,
  onDismissBlocked,
  continueBlockMsg,
  onDismissContinueBlock,
  focusRowFlash,
  weekTargets = [],
}: Props) {
  // Refs so we can detect clicks outside the pop-ups and dismiss them.
  const blockedPickRef = useRef<HTMLDivElement | null>(null);
  const continueBlockRef = useRef<HTMLDivElement | null>(null);

  // Flash state for the "already in draft" row cue. flashRowKey bumps on
  // every parent-side bump so the row remounts and the CSS animation
  // restarts even for rapid repeat clicks on the same stock.
  const [flashRowCode, setFlashRowCode] = useState<string | null>(null);
  const [flashRowKey, setFlashRowKey] = useState(0);
  useEffect(() => {
    if (!focusRowFlash?.code) return;
    setFlashRowCode(focusRowFlash.code);
    setFlashRowKey((k) => k + 1);
    const t = setTimeout(() => setFlashRowCode(null), 2000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRowFlash?.bumpKey]);

  // Dismiss the blocked-pick toast on any mousedown outside of it.
  useEffect(() => {
    if (!blockedPick || !onDismissBlocked) return;
    function onMouseDown(e: MouseEvent) {
      const t = e.target as Node;
      if (blockedPickRef.current && !blockedPickRef.current.contains(t)) {
        onDismissBlocked!();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [blockedPick, onDismissBlocked]);

  // Dismiss the Continue-blocked banner on any mousedown outside of it.
  useEffect(() => {
    if (!continueBlockMsg || !onDismissContinueBlock) return;
    function onMouseDown(e: MouseEvent) {
      const t = e.target as Node;
      if (continueBlockRef.current && !continueBlockRef.current.contains(t)) {
        onDismissContinueBlock!();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [continueBlockMsg, onDismissContinueBlock]);
  const totals = orderTotals(lines, taxTypes, taxMode, 0);

  // Safety gate: every drafted line must have stock + qty, AND must have a
  // resolved price source (Price List, Customer Deal, or Group Deal). A
  // Zero-price line is fine as long as it came from the Price List (crates,
  // samples). A line with `price_source = "None"` means the resolver found
  // no entry at the rep's DC — the rep must have the Price List updated
  // rather than letting it slip through.
  const missingPrice = lines.find(
    (l) => l.stock_code && l.quantity > 0 && l.price_source === "None",
  );
  // Suggested-qty rows that the rep hasn't acknowledged. Clearing happens
  // automatically when they edit the qty (see onUpdateLine call in Qty cell)
  // or when they click the amber dot. See LineRow.needs_confirm.
  const unconfirmedCount = lines.filter(
    (l) => l.stock_code && l.needs_confirm,
  ).length;
  const canContinue =
    !!customer &&
    lines.length > 0 &&
    lines.every((l) => l.stock_code && l.quantity > 0) &&
    !missingPrice &&
    unconfirmedCount === 0;

  // Grow the Units column so larger qty values aren't truncated. Item column
  // has no explicit width — in `table-layout: fixed` it absorbs whatever's
  // left, so widening Units automatically shrinks Item.
  const maxUnitsDigits = Math.max(
    2,
    ...lines.map((l) => String(Math.floor(l.quantity || 0)).length),
  );
  // 11 px per digit + 30 px slack (input padding + border + a little room
  // for the caret), floored at 45 px so short-digit orders look identical
  // to before. Previous formula (10+20) was clipping the leading digit on
  // 5-digit quantities under OS DPI scaling.
  const unitsColumnPx = Math.max(45, maxUnitsDigits * 11 + 30);

  // Focus the Qty cell at `focusTarget.idx` whenever the parent signals an
  // add/merge. Scrolls the row into view too, so re-adding a stock that's
  // already in the draft takes you to its existing line.
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const addItemWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusTarget) return;
    requestAnimationFrame(() => {
      const row = tbodyRef.current?.children[focusTarget.idx] as
        | HTMLTableRowElement
        | undefined;
      const input = row?.querySelector<HTMLInputElement>("td[data-qty] input");
      if (!input) return;
      row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      input.focus();
      input.select(); // whole qty highlighted: just type the new one
    });
  }, [focusTarget]);

  return (
    <div className="bg-white rounded border shadow-sm flex flex-col overflow-hidden h-full">
      <div className="px-3 py-1 border-b border-gray-200 bg-gray-50 flex justify-between items-center gap-2">
        <div className="min-w-0 flex items-baseline gap-2">
          <span className="text-xs font-semibold text-gray-700 uppercase tracking-wide flex-shrink-0">
            Draft Order
          </span>
          {customer ? (
            <span className="text-sm text-gray-900 truncate" title={`${customer.account} · ${customer.name}`}>
              {customer.account} · {customer.name}
            </span>
          ) : (
            <span className="text-sm text-gray-400">No customer selected</span>
          )}
        </div>
        {lines.length > 0 && (
          <button
            onClick={onClearAll}
            className="text-xs text-gray-500 hover:text-red-600"
          >
            Clear all
          </button>
        )}
      </div>

      <WeekTargetStrip targets={weekTargets} lines={lines} />

      <div className="flex-1 overflow-auto p-2 min-h-0">
        {lines.length === 0 ? (
          <div className="text-center text-gray-400 text-xs py-8">
            Click <strong>+</strong> on any product in the history grid, or use
            the <strong>Add item</strong> box below, to build the order.
          </div>
        ) : (
          // table-layout: fixed enforces the TH `w-X` widths. In auto layout
          // short numeric content (Qty/Price/Total) lets the browser shrink
          // those columns, and the Item column greedily absorbs the leftover.
          <table className="w-full text-xs border-collapse" style={{ tableLayout: "fixed" }}>
            <thead>
              <tr className="text-gray-500 border-b bg-gray-50">
                <th className="text-left py-1 px-1 font-medium">Item</th>
                <th className="text-center py-1 px-1 font-medium w-[55px]">Pack</th>
                <th
                  className="text-center py-1 px-1 font-medium whitespace-nowrap"
                  style={{ width: `${unitsColumnPx}px` }}
                >
                  Units
                </th>
                <th className="text-center py-1 px-1 font-medium w-[72px] whitespace-nowrap">
                  Price <span className="font-normal text-gray-500">(Incl)</span>
                </th>
                <th className="text-right py-1 px-1 font-medium w-16">Total</th>
                <th className="w-6"></th>
              </tr>
            </thead>
            <tbody
              ref={tbodyRef}
              onKeyDown={(e) => {
                // Enter in Units = ↓ (2026-12-02): next line's Units, and past
                // the last line the Add Item box.
                const key =
                  e.key === "Enter" && (e.target as HTMLElement).closest("td[data-qty]") ? "ArrowDown" : e.key;
                if (key !== "ArrowUp" && key !== "ArrowDown") return;
                const target = e.target as HTMLElement;
                if (!(target instanceof HTMLInputElement)) return;
                const row = target.closest("tr");
                const tbody = tbodyRef.current;
                if (!row || !tbody) return;
                const rows = Array.from(tbody.children) as HTMLTableRowElement[];
                const idx = rows.indexOf(row);
                const nextIdx = key === "ArrowDown" ? idx + 1 : idx - 1;
                const next = rows[nextIdx];

                // Past the last row? Jump down into the Add Item picker so the
                // rep can keep flowing with the keyboard.
                if (!next && key === "ArrowDown") {
                  const cell = target.closest("td");
                  if (cell?.matches("[data-qty]")) {
                    const addInput = addItemWrapRef.current?.querySelector<HTMLInputElement>(
                      "input"
                    );
                    if (addInput) {
                      e.preventDefault();
                      addInput.focus();
                    }
                  }
                  return;
                }
                if (!next) return;

                e.preventDefault();
                const nextQty = next.querySelector<HTMLInputElement>(
                  "td[data-qty] input"
                );
                if (!nextQty) return;
                nextQty.focus();
                nextQty.select(); // whole qty highlighted: just type the new one
              }}
            >
              {lines.map((line, i) => {
                const { incl } = lineAmounts(line, taxTypes, taxMode);
                const itemTitle = `${line.stock_code} — ${line.item_description || line.description}`;
                const isFlashing = flashRowCode === line.stock_code;
                return (
                  <tr
                    // Keying the flashing row with flashRowKey forces a remount
                    // so the CSS animation restarts for rapid repeat clicks.
                    key={isFlashing ? `flash-${flashRowKey}-${i}` : i}
                    className={
                      "draft-row border-b border-gray-100 align-top cursor-text" +
                      (isFlashing ? " row-flash-blue" : "") +
                      // Amber left border = suggested qty, awaiting rep's
                      // acknowledgement. Pairs with the dot in the Item cell.
                      (line.needs_confirm ? " border-l-4 border-l-amber-400 bg-amber-50/40" : "")
                    }
                    onClick={(e) => {
                      // Click anywhere in the row that isn't itself an interactive
                      // element → focus the Qty cell. Lets the rep tap the stock
                      // code / description to jump straight into editing qty.
                      const t = e.target as HTMLElement;
                      if (t.closest("input, button, select")) return;
                      const qty = e.currentTarget.querySelector<HTMLInputElement>(
                        "td[data-qty] input"
                      );
                      if (!qty) return;
                      qty.focus();
                      qty.select(); // whole qty highlighted: just type the new one
                    }}
                  >
                    <td className="py-1 px-1" title={itemTitle}>
                      <div className="font-medium text-gray-900 leading-tight truncate flex items-center gap-1">
                        {line.needs_confirm && (
                          <button
                            type="button"
                            onClick={() => onUpdateLine(i, { needs_confirm: false })}
                            title="Suggested quantity — click to confirm, or just edit the Units cell"
                            className="flex-shrink-0 w-3 h-3 rounded-full bg-amber-400 hover:bg-amber-500 ring-2 ring-amber-100"
                            aria-label="Confirm suggested quantity"
                          />
                        )}
                        <span className="truncate">{line.stock_code}</span>
                      </div>
                      <div className="text-gray-500 text-xs leading-tight truncate">
                        {line.item_description || line.description}
                      </div>
                    </td>
                    <td className="py-1 px-1 text-center text-gray-700 font-mono">
                      {line.pack_size > 1 ? `× ${line.pack_size}` : ""}
                    </td>
                    <td className="py-1 px-1" data-qty>
                      <div className="flex items-center gap-0.5">
                        {line.pack_size > 1 && (
                          <button
                            type="button"
                            onClick={() => {
                              const nextOverride = !line.pack_override;
                              // Re-locking (override off) must snap any off-pack
                              // qty — otherwise the rep could unlock, type an
                              // off-pack value, re-lock, and leave the row
                              // looking locked but holding a non-pack qty.
                              const nextQty = nextOverride
                                ? line.quantity
                                : snapToPack(line.quantity, line.pack_size);
                              onUpdateLine(i, {
                                pack_override: nextOverride,
                                quantity: nextQty,
                                needs_confirm: false,
                              });
                            }}
                            title={
                              line.pack_override
                                ? "Pack size override is ON — click to re-enable pack snapping"
                                : "Click to allow a non-pack-multiple qty"
                            }
                            className={`flex-shrink-0 p-0.5 rounded ${
                              line.pack_override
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
                        <NumberCell
                          value={line.quantity}
                          snapStep={
                            line.pack_override || line.pack_size <= 1
                              ? undefined
                              : line.pack_size
                          }
                          selectOnFocus
                          onChange={(v) =>
                            onUpdateLine(i, { quantity: v, needs_confirm: false })
                          }
                          className="w-full text-right border border-gray-200 rounded px-1 py-0.5 text-sm font-semibold focus:border-blue-500 focus:outline-none bg-white tabular-nums"
                          placeholder=""
                        />
                      </div>
                      {line.pack_size > 1 &&
                        line.quantity > 0 &&
                        line.quantity % line.pack_size !== 0 && (
                          <div className="text-[9px] text-amber-700 font-semibold leading-tight mt-0.5">
                            off-pack
                          </div>
                        )}
                    </td>
                    <td className="py-1 px-1">
                      {/* Blue dot (scheduled price) just left of the box, centred;
                          the same space is kept on every line so boxes line up. */}
                      <div className="flex items-center gap-1">
                      <ScheduledPriceFlag line={line} compact />
                      <NumberCell
                        value={displayPrice(line, taxTypes, taxMode)}
                        decimals={5}
                        onChange={(v) =>
                          onUpdateLine(i, priceEditFromDisplay(v, line, taxTypes, taxMode))
                        }
                        // Price is never editable — the Price List / Deals
                        // resolver is the single source of truth. Lines with
                        // source=None (price not found for the rep's DC) get
                        // the "price not found" label below and block
                        // Continue; the rep must have the price added to
                        // the Price List rather than typing one here.
                        disabled
                        title={
                          line.price_source && line.price_source !== "None"
                            ? `Price from ${line.price_source}`
                            : "No price found for this stock at your DC"
                        }
                        className="w-full text-right border rounded px-1 py-0.5 text-xs bg-gray-100 border-gray-200 text-gray-700 cursor-not-allowed focus:outline-none"
                        placeholder=""
                      />
                      </div>
                      {line.price_source === "None" && (
                        <div className="text-[9px] text-red-700 font-semibold leading-tight mt-0.5">
                          price not found
                        </div>
                      )}
                      <BrokenPriceFlag line={line} taxTypes={taxTypes} />
                    </td>
                    <td className="py-1 px-1 text-right font-mono">
                      {fmtNumber(incl)}
                    </td>
                    <td className="py-1 px-1 text-center">
                      <button
                        onClick={() => onRemoveLine(i)}
                        className="text-gray-400 hover:text-red-600"
                        title="Remove"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {blockedPick && (
        <div
          ref={blockedPickRef}
          className="mx-2 mt-5 mb-5 border border-blue-200 bg-blue-50 rounded shadow-sm flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-blue-900"
        >
          <AlertCircle className="w-3.5 h-3.5 text-blue-600 flex-shrink-0" />
          <div className="flex-1 min-w-0 truncate">
            <span className="font-mono font-semibold">{blockedPick.code}</span>
            {blockedPick.category ? (
              <>
                {" is in "}
                <span className="font-semibold">{blockedPick.category}</span>
                {" — add from history"}
              </>
            ) : (
              " is already in history"
            )}
          </div>
          {onDismissBlocked && (
            <button
              type="button"
              onClick={onDismissBlocked}
              className="text-blue-500 hover:text-blue-800 flex-shrink-0"
              title="Dismiss"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      <div className="border-t border-gray-200 bg-white px-2 py-1.5 draft-add-item flex items-center gap-2">
        <span className="flex items-center gap-1 text-xs font-semibold text-blue-600 shrink-0">
          <Plus className="w-3.5 h-3.5" />
          Add item
        </span>
        <div
          ref={addItemWrapRef}
          className="flex-1 min-w-0"
          onKeyDown={(e) => {
            // ArrowUp from the Add Item input → focus the last Qty cell, so
            // the rep can flow back into editing the row they just created.
            if (e.key !== "ArrowUp") return;
            const tbody = tbodyRef.current;
            if (!tbody || tbody.children.length === 0) return;
            const lastRow = tbody.children[
              tbody.children.length - 1
            ] as HTMLTableRowElement;
            const lastQty = lastRow.querySelector<HTMLInputElement>(
              "td[data-qty] input"
            );
            if (!lastQty) return;
            e.preventDefault();
            lastQty.focus();
            lastQty.select(); // whole qty highlighted: just type the new one
          }}
        >
          <ItemPicker value="" onSelect={onAddItem} />
        </div>
      </div>

      {/* Totals on one row. */}
      <div className="border-t border-gray-200 bg-gray-50 px-3 py-1 flex items-baseline gap-3 text-xs">
        <span className="text-gray-500">
          Excl <span className="font-mono text-gray-700">{fmtCurrency(totals.excl)}</span>
        </span>
        <span className="text-gray-500">
          VAT <span className="font-mono text-gray-700">{fmtCurrency(totals.tax)}</span>
        </span>
        <span className="ml-auto font-bold text-sm">
          Incl <span className="font-mono">{fmtCurrency(totals.incl)}</span>
        </span>
      </div>

      {customer && (
        <div className="border-t border-gray-200 draft-credit">
          <CreditStatus
            customer={customer}
            currentOrderIncl={totals.incl}
            compact
            dense
            unprocessedCount={unprocessedCount}
            unprocessedWorstTier={unprocessedWorstTier}
            onShowUnprocessed={onShowUnprocessed}
          />
        </div>
      )}

      <div className="border-t border-gray-200 px-2 py-1.5">
        {missingPrice && (
          <div className="mb-1.5 border border-red-200 bg-red-50 rounded shadow-sm flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-red-900">
            <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0" />
            <span className="flex-1">
              <span className="font-mono font-semibold">{missingPrice.stock_code}</span>
              {" has no price at your DC — add it to the Price List before continuing."}
            </span>
          </div>
        )}
        {unconfirmedCount > 0 && !missingPrice && (
          <div className="mb-1.5 border border-amber-200 bg-amber-50 rounded flex items-center gap-2 px-2 py-0.5 text-[11px] text-amber-900">
            <span className="flex-shrink-0 w-3 h-3 rounded-full bg-amber-400 ring-2 ring-amber-100" />
            <span className="flex-1">
              <strong>{unconfirmedCount}</strong>
              {unconfirmedCount === 1
                ? " suggested quantity to confirm"
                : " suggested quantities to confirm"}
            </span>
          </div>
        )}
        {continueBlockMsg && !missingPrice && unconfirmedCount === 0 && (
          <div
            ref={continueBlockRef}
            className="mb-1.5 border border-blue-200 bg-blue-50 rounded shadow-sm flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-blue-900"
          >
            <AlertCircle className="w-3.5 h-3.5 text-blue-600 flex-shrink-0" />
            <span className="flex-1">{continueBlockMsg}</span>
          </div>
        )}
        <div className="flex gap-2">
        {onSaveDraft && (
          <button
            onClick={onSaveDraft}
            disabled={!customer || savingDraft || !lines.some((l) => l.stock_code)}
            title={
              draftSavedAt
                ? `Draft saved at ${draftSavedAt}. Open it later from Drafts at the top.`
                : "Save this order to finish later (deleted automatically after 3 days)"
            }
            className="flex-none px-3 py-1.5 rounded border border-gray-300 bg-white text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1"
          >
            {draftSavedAt && !savingDraft && <Check className="w-3.5 h-3.5 text-emerald-600" />}
            {savingDraft ? "Saving…" : isDraft ? "Update draft" : "Save draft"}
          </button>
        )}
        <button
          onClick={onContinue}
          disabled={!canContinue}
          title={
            missingPrice
              ? `No Price List entry for ${missingPrice.stock_code} at your DC — add one before continuing`
              : unconfirmedCount > 0
              ? `${unconfirmedCount} suggested quantity${unconfirmedCount === 1 ? "" : "s"} still need confirming`
              : undefined
          }
          className={`flex-1 py-1.5 rounded font-semibold text-sm flex items-center justify-center gap-2 ${
            canContinue
              ? "bg-blue-600 hover:bg-blue-700 text-white"
              : "bg-gray-200 text-gray-500 cursor-not-allowed"
          }`}
        >
          Continue to Order
          <ArrowRight className="w-4 h-4" />
        </button>
        </div>
      </div>
    </div>
  );
}
