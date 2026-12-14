import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CheckSquare, ChevronDown, ExternalLink, Plus, Search } from "lucide-react";
import { PrintMenu } from "./PrintMenu";
import { NewBatchModal } from "./PricingScreen";
import { GroupFilter } from "./GroupFilter";
import { PickPropDocModal, PropDocChips } from "./proposals/PropDocParts";
import { proposalsApi } from "../api/proposals";
import { api } from "../api/client";
import type {
  ItemPrices,
  PriceCheck,
  PriceCheckItems,
  PriceCheckRow,
  PriceListOption,
  PriceListView,
  PriceListViewItem,
  PricingItem,
} from "../api/types";
import { extractErrorMsg } from "../utils/format";
import { fmtPrice } from "../utils/price";
import { nextBusinessDay, today } from "../utils/date";
import { DEAL_STYLE } from "../utils/dealStyle";
import { CustomerPicker } from "./CustomerPicker";
import { DateInput } from "./DateInput";
import { VatHover } from "./VatHover";
import { IncExToggle, type VatMode } from "./IncExToggle";
import { inMode } from "../utils/priceAdjust";
import { MenuPopover } from "./PriceBatchEditor";
import { shortDate } from "./deals/DealParts";
import { confirmDialog } from "./ConfirmDialog";
import { backdropClose } from "../utils/backdrop";
import { groupByPrice, samePrice, whseLabel } from "../utils/whsePrices";

/**
 * Price Batches → Price Enquiry (2026-12-09). Two parts:
 *  - Customer Prices: a customer, a delivery date, some or all items on their
 *    price list and one or both warehouses → a table with one row per thing
 *    that could set each item's price (deals, price list per warehouse,
 *    scheduled batches) and which one is charged. Open contract / batch /
 *    price list from the row.
 *  - Price Lists: one price list's items per warehouse as Evolution has them,
 *    problems, scheduled changes, the last batch; tick items → Change Price
 *    (a draft batch with those items, approved as usual).
 * The state lives in PricingScreen, so Back from a batch / contract returns
 * to the same enquiry.
 *
 * PERFORMANCE: loads on a click only (no timers).
 */
/** A pricing warehouse's short key ("MAK", "POL", ...): the warehouses come
 *  from the setting (GET /pricing/warehouses, 2026-12-12). */
export type Whse = string;
type ListFilter = "all" | "scheduled" | "problems";
export type EnquiryState = {
  account: string;
  /** Empty = every item on the customer's price list. */
  codes: string[];
  date: string;
  /** The warehouses shown; empty = every pricing warehouse. */
  whses: Whse[];
  groups: Set<string>;
  result: PriceCheck | null;
  /** The inputs `result` was checked for (not re-checked on coming back). */
  resultFor?: string;
  /** Ticked rows (rowKey), kept when coming back from a list / contract. */
  ticked: string[];
  /** Prices shown incl or excl VAT; a click shows the other side. */
  vat: VatMode;
  /** By customer (above) or by item (2026-12-12): one item / a category on
   *  every price list and running deal. */
  mode?: "customer" | "item";
  itemCodes?: string[];
  itemGroup?: string;
  itemResult?: ItemPrices | null;
  itemResultFor?: string;
};
export const initialEnquiry = (): EnquiryState => ({
  account: "",
  codes: [],
  date: nextBusinessDay(),
  whses: [],
  groups: new Set(),
  result: null,
  ticked: [],
  vat: "I",
});

/** One open price list (Price Batches → Price Lists), kept by the parent so
 *  Back from a batch opened there returns to the same view. */
export type PriceListState = {
  listId: number;
  search: string;
  whses: Whse[];
  groups: Set<string>;
  filter: ListFilter;
  /** The prices shown incl or excl VAT; a click shows the other side. */
  vat: VatMode;
};
export const openPriceList = (listId: number, search = ""): PriceListState => ({
  listId,
  search,
  whses: [],
  groups: new Set(),
  filter: "all",
  vat: "I",
});

type PricingWhse = { key: string; code: string };
const DEFAULT_WHSES: PricingWhse[] = [
  { key: "MAK", code: "01.HOF_MAK" },
  { key: "POL", code: "01.HOF_POL" },
];
let whseCache: PricingWhse[] | null = null;
let whseLoad: Promise<PricingWhse[]> | null = null;

/** The pricing warehouses (the setting), main first; loaded once. Until it
 *  answers (or if it can't): 01.HOF_MAK + 01.HOF_POL, as always. */
function usePricingWhses(): PricingWhse[] {
  const [ws, setWs] = useState<PricingWhse[]>(whseCache ?? DEFAULT_WHSES);
  useEffect(() => {
    if (!whseLoad) {
      whseLoad = api
        .listPricingWarehouses()
        .then((r) => (r.length ? r.map((w) => ({ key: w.key, code: w.code })) : DEFAULT_WHSES))
        .catch(() => DEFAULT_WHSES);
    }
    let off = false;
    whseLoad.then((r) => {
      whseCache = r;
      if (!off) setWs(r);
    });
    return () => {
      off = true;
    };
  }, []);
  return ws;
}

/** The codes of the warehouses shown: `value` empty = all of them. */
const shownCodes = (value: Whse[], all: PricingWhse[]) =>
  all.filter((w) => !value.length || value.includes(w.key)).map((w) => w.code);

/** Warehouse tick boxes in a drop-down (at least one stays ticked; all
 *  ticked = stored as "all", so a warehouse added to the setting shows too). */
function WhseTicks({ value, onChange }: { value: Whse[]; onChange: (w: Whse[]) => void }) {
  const all = usePricingWhses();
  const shown = all.filter((w) => !value.length || value.includes(w.key));
  const label = shown.length === all.length ? "All warehouses" : shown.map((w) => w.code).join(", ");
  const toggle = (k: string) => {
    const keys = shown.map((w) => w.key);
    const next = keys.includes(k) ? keys.filter((x) => x !== k) : all.map((w) => w.key).filter((x) => x === k || keys.includes(x));
    onChange(next.length === all.length ? [] : next);
  };
  return (
    <MenuPopover
      ariaLabel="Warehouses"
      width={190}
      triggerClass="inline-flex shrink-0 items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-50"
      trigger={
        <>
          {label}
          <ChevronDown className="w-3 h-3" />
        </>
      }
    >
      {all.map((w) => {
        const on = shown.some((s) => s.key === w.key);
        return (
          <label key={w.key} className="flex items-center gap-1.5 py-0.5 cursor-pointer">
            <input type="checkbox" checked={on} disabled={on && shown.length === 1} onChange={() => toggle(w.key)} />
            {w.code}
          </label>
        );
      })}
    </MenuPopover>
  );
}

function SearchBox({ value, onChange, width = 240 }: { value: string; onChange: (v: string) => void; width?: number }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
      <input
        className="input"
        style={{ width, paddingLeft: 26 }}
        placeholder="Search code / description…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Price Enquiry (own card): a customer's prices. The price list and
 *  contract links open them in Price Batches / Volume Discount Contracts. */
export function PriceEnquiry({
  state,
  setState,
  onOpenBatch,
  onOpenContract,
  onOpenList,
}: {
  state: EnquiryState;
  setState: (fn: (s: EnquiryState) => EnquiryState) => void;
  onOpenBatch: (id: number) => void;
  /** Open a deal contract (needs "deals.draft"), optionally with deals
   *  ticked and the Edit window open; undefined hides the link. */
  onOpenContract?: (contractId: number, lineIds?: number[]) => void;
  /** Open a price list (Price Batches → Price Lists) on this item. */
  onOpenList: (listId: number, code: string) => void;
}) {
  const set = (patch: Partial<EnquiryState>) => setState((s) => ({ ...s, ...patch }));
  // By Item only (2026-12-14): the By Customer view is kept in the code for
  // later but no longer offered (nothing sets mode "customer").
  const mode = state.mode === "customer" ? "customer" : "item";
  return (
    <div className="flex flex-col gap-3">
      {mode === "customer" ? (
        <CustomerPrices state={state} set={set} onOpenBatch={onOpenBatch} onOpenContract={onOpenContract} onOpenList={onOpenList} />
      ) : (
        <ItemPricesView state={state} set={set} onOpenBatch={onOpenBatch} onOpenContract={onOpenContract} onOpenList={onOpenList} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// By Item (2026-12-12)
// ---------------------------------------------------------------------------

function ItemPricesView({
  state,
  set,
  onOpenBatch,
  onOpenContract,
  onOpenList,
}: {
  state: EnquiryState;
  set: (p: Partial<EnquiryState>) => void;
  onOpenBatch: (id: number) => void;
  onOpenContract?: (contractId: number, lineIds?: number[]) => void;
  onOpenList: (listId: number, code: string) => void;
}) {
  const [items, setItems] = useState<PricingItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const codes = state.itemCodes ?? [];
  const allWhses = usePricingWhses();
  const showWhses = shownCodes(state.whses, allWhses);
  // What kinds of price are shown (2026-12-14): ticked in a drop-down; none
  // ticked = all of them.
  const [source, setSource] = useState<Set<SourceKind>>(new Set());
  // Only the item picked last is open; the others fold away (click to open).
  const [openCodes, setOpenCodes] = useState<Set<string>>(() => new Set(codes.slice(-1)));
  const prevCodes = useRef<string[]>(codes);
  useEffect(() => {
    const added = codes.filter((c) => !prevCodes.current.includes(c));
    if (added.length) setOpenCodes(new Set([added[added.length - 1]]));
    prevCodes.current = codes;
  }, [codes]);

  useEffect(() => {
    api.listPricingItems().then(setItems).catch((e) => setError(extractErrorMsg(e, "Could not load the items")));
  }, []);

  // Runs by itself 400 ms after the last change. Items only (2026-12-14: the
  // category filter is gone; a category left set used to add its whole group
  // to the one item ticked).
  const inputs = `${codes.join(",")}|${state.date}`;
  const seq = useRef(0);
  useEffect(() => {
    if (!codes.length) {
      if (state.itemResult) set({ itemResult: null, itemResultFor: undefined });
      return;
    }
    if (!state.date || state.date.length < 10) return;
    if (state.itemResult && state.itemResultFor === inputs) return;
    const mine = ++seq.current;
    const t = window.setTimeout(async () => {
      setBusy(true);
      setError(null);
      try {
        const r = await api.itemPrices(codes, null, state.date);
        if (mine === seq.current) set({ itemResult: r, itemResultFor: inputs });
      } catch (e) {
        if (mine === seq.current) {
          set({ itemResult: null, itemResultFor: undefined });
          setError(extractErrorMsg(e, "Could not load the prices"));
        }
      } finally {
        if (mine === seq.current) setBusy(false);
      }
    }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputs]);

  const res = codes.length ? state.itemResult : null;
  const counts = useMemo(() => sourceCounts(res, showWhses), [res, showWhses]);
  return (
    <>
      <div className="rounded border border-gray-200 bg-white px-3 py-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <ItemSearchPicker
            items={items ?? []}
            codes={codes}
            onChange={(c) => set({ itemCodes: c, itemGroup: "" })}
            loading={items == null}
          />
          <label className="flex shrink-0 items-center gap-1 text-xs text-gray-600" title="Deals running on this day">
            Deals on
            <span style={{ width: 150 }}>
              <DateInput value={state.date} onChange={(d) => set({ date: d })} />
            </span>
          </label>
          <WhseTicks value={state.whses} onChange={(w) => set({ whses: w })} />
          <IncExToggle value={state.vat} onChange={(m) => set({ vat: m })} />
          {busy && <span className="text-xs text-gray-500">Loading…</span>}
        </div>
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
      {!codes.length && !error && (
        <div className="rounded border border-dashed border-gray-300 px-3 py-6 text-center text-sm text-gray-500">
          Search for an item and tick it: its price on every price list and every running deal shows straight away.
        </div>
      )}
      {/* Which prices to show (2026-12-14), with how many of each. Always
          there once an item is ticked (it used to vanish while loading, so a
          filter left on Group Deals couldn't be changed back). */}
      {codes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <SourcePicker value={source} onChange={setSource} counts={res ? counts : null} />
          {res && res.items.length > 1 && (
              <span className="ml-auto flex gap-2 text-blue-700">
                <button className="hover:underline" onClick={() => setOpenCodes(new Set(res.items.map((i) => i.code)))}>
                  Open all
                </button>
                <button className="hover:underline" onClick={() => setOpenCodes(new Set())}>
                  Close all
                </button>
              </span>
            )}
        </div>
      )}
      {codes.length > 0 && !res && !error && (
        <div className="py-6 text-center text-xs text-gray-500">Loading the prices…</div>
      )}
      {res && (
        <>
          {/* The filter hides everything for the ticked items: say so, one
              click back to all (2026-12-14). */}
          {source.size > 0 && res.items.length > 0 && [...source].every((k) => counts[k] === 0) && (
            <div className="flex items-center gap-2 self-start rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
              Nothing of the kinds ticked ({SOURCE_KINDS.filter(([k]) => source.has(k)).map(([, l]) => l.toLowerCase()).join(", ")}) for
              the ticked item{res.items.length === 1 ? "" : "s"}.
              <button className="font-semibold text-blue-700 hover:underline" onClick={() => setSource(new Set())}>
                Show All
              </button>
            </div>
          )}
          {res.items.length === 0 && <div className="py-6 text-center text-xs text-gray-500">No items.</div>}
          {res.items.map((it) => (
            <ItemSection
              key={it.stock_id}
              it={it}
              open={openCodes.has(it.code) || res.items.length === 1}
              onToggle={() =>
                setOpenCodes((s) => {
                  const n = new Set(s);
                  n.has(it.code) ? n.delete(it.code) : n.add(it.code);
                  return n;
                })
              }
              source={source}
              showWhses={showWhses}
              vat={state.vat}
              onOpenBatch={onOpenBatch}
              onOpenContract={onOpenContract}
              onOpenList={onOpenList}
            />
          ))}
        </>
      )}
    </>
  );
}

type ItemResult = ItemPrices["items"][number];
type SourceKind = "CUSTOMER_DEAL" | "GROUP_DEAL" | "PRICE_LIST" | "NOT_PRICED" | "WAITING";
const SOURCE_KINDS: [SourceKind, string, string][] = [
  ["CUSTOMER_DEAL", "Customer Deals", "Deals for one customer, running on the date"],
  ["GROUP_DEAL", "Group Deals", "Deals for a customer group, running on the date"],
  ["PRICE_LIST", "Price Lists", "The item's price on each price list"],
  ["NOT_PRICED", "Not Priced", "Price lists with customers where the item has no price (an order needs it typed in)"],
  ["WAITING", "Waiting", "Price lists with a new price in a batch, not in Evolution yet"],
];

/** How many rows each kind has, over every item in the result. */
function sourceCounts(res: ItemPrices | null | undefined, showWhses: string[]): Record<SourceKind, number> {
  const c: Record<SourceKind, number> = { CUSTOMER_DEAL: 0, GROUP_DEAL: 0, PRICE_LIST: 0, NOT_PRICED: 0, WAITING: 0 };
  for (const it of res?.items ?? []) {
    for (const d of it.deals) c[d.kind] += 1;
    const lists = it.lists.filter((l) => l.whse_prices.some((p) => showWhses.includes(p.whse)) || l.scheduled.length);
    c.PRICE_LIST += lists.length;
    c.WAITING += lists.filter((l) => l.scheduled.length).length;
    c.NOT_PRICED += it.not_priced.length;
  }
  return c;
}

/** "Show: All ▾" — a drop-down with a tick box per kind of price
 *  (2026-12-14, was a row of buttons). None ticked = all. */
function SourcePicker({
  value,
  onChange,
  counts,
}: {
  value: Set<SourceKind>;
  onChange: (v: Set<SourceKind>) => void;
  counts: Record<SourceKind, number> | null;
}) {
  const label =
    value.size === 0
      ? "All prices"
      : value.size <= 2
        ? SOURCE_KINDS.filter(([k]) => value.has(k)).map(([, l]) => l).join(", ")
        : `${value.size} kinds`;
  const toggle = (k: SourceKind) => {
    const n = new Set(value);
    n.has(k) ? n.delete(k) : n.add(k);
    onChange(n.size === SOURCE_KINDS.length ? new Set() : n);
  };
  return (
    <MenuPopover
      ariaLabel="Which prices to show"
      width={250}
      triggerClass={`inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-xs ${
        value.size ? "border-blue-400 bg-blue-50 text-blue-800" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
      }`}
      trigger={
        <>
          <span className="text-gray-500">Show:</span> {label}
          <ChevronDown className="w-3 h-3" />
        </>
      }
    >
      <label className="flex cursor-pointer items-center gap-2 border-b border-gray-100 pb-1 font-semibold">
        <input type="checkbox" checked={value.size === 0} onChange={() => onChange(new Set())} />
        All prices
      </label>
      {SOURCE_KINDS.map(([k, l, title]) => (
        <label key={k} className="flex cursor-pointer items-center gap-2 py-0.5" title={title}>
          <input type="checkbox" checked={value.has(k)} onChange={() => toggle(k)} />
          <span className="flex-1">{l}</span>
          <span className="text-gray-500">{counts ? counts[k] : "…"}</span>
        </label>
      ))}
    </MenuPopover>
  );
}

/** One item: a header (click to open / close) and its own table, so the
 *  pack column can say the pack size (2026-12-14). */
function ItemSection({
  it,
  open,
  onToggle,
  source,
  showWhses,
  vat,
  onOpenBatch,
  onOpenContract,
  onOpenList,
}: {
  it: ItemResult;
  open: boolean;
  onToggle: () => void;
  source: Set<SourceKind>;
  showWhses: string[];
  vat: VatMode;
  onOpenBatch: (id: number) => void;
  onOpenContract?: (contractId: number, lineIds?: number[]) => void;
  onOpenList: (listId: number, code: string) => void;
}) {
  const vatWord = vat === "E" ? "Excl" : "Incl";
  // None ticked = every kind; Waiting adds the lists with a price in a batch.
  const show = (k: SourceKind) => source.size === 0 || source.has(k);
  const deals = it.deals.filter((d) => show(d.kind));
  const lists = it.lists
    .map((l) => ({ l, gs: groupByPrice(l.whse_prices.filter((p) => showWhses.includes(p.whse))) }))
    .filter(({ l, gs }) => (gs.length || l.scheduled.length) && (show("PRICE_LIST") || (source.has("WAITING") && l.scheduled.length)));
  const notPriced = show("NOT_PRICED") ? it.not_priced : [];
  const whseDiffers = it.lists.some((l) => groupByPrice(l.whse_prices.filter((p) => showWhses.includes(p.whse))).length > 1);
  const price = (incl: number, excl: number, pack: boolean) => (
    <SidePrice incl={incl} excl={excl} packSize={it.pack_size} vat={vat} pack={pack} />
  );
  const rows = deals.length + lists.length + notPriced.length;
  const th = "px-2 py-1.5 font-semibold";
  return (
    <div className="rounded border border-gray-200 bg-white">
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-gray-50" onClick={onToggle}>
        <ChevronDown className={`h-4 w-4 shrink-0 text-gray-500 transition-transform ${open ? "" : "-rotate-90"}`} />
        <span className="font-mono text-sm font-semibold">{it.code}</span>
        <span className="truncate text-sm font-semibold">{it.description}</span>
        <span className="rounded bg-gray-100 px-1.5 text-[11px] text-gray-600">{it.item_group}</span>
        <span className="rounded bg-gray-100 px-1.5 text-[11px] text-gray-600" title="Units in a pack">
          Pack of {it.pack_size}
        </span>
        {whseDiffers && (
          <span className="rounded bg-amber-100 px-1.5 text-[11px] font-semibold text-amber-800" title="Some price lists have a different price per warehouse">
            ≠ warehouse prices differ
          </span>
        )}
        <span className="ml-auto whitespace-nowrap text-xs text-gray-500">
          {it.lists.length} price list{it.lists.length === 1 ? "" : "s"} · {it.deals.length} deal{it.deals.length === 1 ? "" : "s"}
          {it.not_priced.length > 0 && <span className="text-red-700"> · {it.not_priced.length} not priced</span>}
        </span>
      </button>
      {open && (
        <table className="w-full border-collapse border-t border-gray-200 text-xs">
          <thead className="bg-gray-50 text-left text-gray-700">
            <tr className="border-b border-gray-200 whitespace-nowrap">
              <th className={th}>Source</th>
              <th className={th} title="The price list, or who the deal is for (customer / group)">
                Price List / Deal For
              </th>
              <th className={`${th} text-right`} title="Active customers on the list / covered by the deal">
                Customers
              </th>
              <th className={th} title="The warehouse(s) the price is for. Deals apply in every warehouse.">
                Warehouse
              </th>
              <th className={`${th} text-right`} title="Units in a pack">
                Pack Size
              </th>
              <th className={`${th} text-right`}>Unit Price ({vatWord})</th>
              <th className={`${th} text-right`}>Pack Price ({vatWord})</th>
              <th className={th} title="When the deal runs (price lists: now)">
                Valid
              </th>
              <th className={th} title="New prices in a batch, not in Evolution yet">
                Waiting
              </th>
            </tr>
          </thead>
          <tbody>
            {rows === 0 && (
              <tr>
                <td colSpan={9} className="px-2 py-3 text-center text-gray-500">
                  Nothing of this kind for this item.
                </td>
              </tr>
            )}
            {deals.map((d) => {
              const chip = KIND_CHIP[d.kind];
              return (
                <tr key={`d${d.line_id}`} className="row-hl border-b border-gray-100">
                  <td className="px-2 py-1 whitespace-nowrap">
                    <span className={`rounded border px-1.5 text-[11px] ${chip.cls}`}>{chip.label}</span>
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {onOpenContract ? <LinkBtn onClick={() => onOpenContract(d.contract_id, [d.line_id])}>{d.target}</LinkBtn> : d.target}
                  </td>
                  <td className="px-2 py-1 text-right">{d.customers}</td>
                  <td className="px-2 py-1 text-gray-500" title="Deals apply in every warehouse">
                    All
                  </td>
                  <td className="px-2 py-1 text-right">{it.pack_size}</td>
                  <td className="px-2 py-1 text-right font-mono">{price(d.incl, d.excl, false)}</td>
                  <td className="px-2 py-1 text-right font-mono">{price(d.incl, d.excl, true)}</td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {shortDate(d.from)} – {shortDate(d.to)}
                  </td>
                  <td></td>
                </tr>
              );
            })}
            {lists.map(({ l, gs }) => {
              const differs = gs.length > 1;
              return (
                <tr key={`l${l.list_id}`} className={`row-hl border-b border-gray-100 align-top ${differs ? "bg-amber-50/60" : ""}`}>
                  <td className="px-2 py-1 whitespace-nowrap">
                    <span className={`rounded border px-1.5 text-[11px] ${KIND_CHIP.PRICE_LIST.cls}`}>Price list</span>
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    <LinkBtn onClick={() => onOpenList(l.list_id, it.code)}>{l.name}</LinkBtn>
                  </td>
                  <td className="px-2 py-1 text-right">{l.customers}</td>
                  {/* One row per list (2026-12-14): the same price everywhere = one
                      line ("MAK + POL"); different = a line per warehouse,
                      lined up with its prices, flagged. */}
                  <td className={`px-2 py-1 whitespace-nowrap ${differs ? "font-semibold text-amber-800" : ""}`}>
                    {gs.length === 0 ? (
                      <span className="text-gray-400">—</span>
                    ) : (
                      gs.map((g) => (
                        <div key={g.codes.join()} title={g.codes.join(", ")} className="flex items-center gap-1">
                          {whseLabel(g.codes)}
                          {differs && g === gs[0] && <DiffChip />}
                        </div>
                      ))
                    )}
                  </td>
                  <td className="px-2 py-1 text-right">{it.pack_size}</td>
                  <td className="px-2 py-1 text-right font-mono">
                    {gs.length === 0 ? "—" : gs.map((g) => <div key={g.codes.join()}>{price(g.price.incl, g.price.excl, false)}</div>)}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">
                    {gs.length === 0 ? "—" : gs.map((g) => <div key={g.codes.join()}>{price(g.price.incl, g.price.excl, true)}</div>)}
                  </td>
                  <td className="px-2 py-1 text-gray-500">Now</td>
                  <td className="px-2 py-1">
                    {l.scheduled.map((o) => (
                      <button
                        key={o.batch_id}
                        className={`mr-1 mb-0.5 inline-flex items-center gap-1 rounded border px-1.5 text-[11px] hover:underline ${
                          o.status === "SCHEDULED" ? "border-blue-200 bg-blue-50 text-blue-800" : "border-gray-300 bg-gray-50 text-gray-700"
                        }`}
                        onClick={() => onOpenBatch(o.batch_id)}
                        title={`Batch #${o.batch_id}`}
                      >
                        <span className="font-mono">{fmtPrice(vat === "E" ? o.new_excl : o.new_incl)}</span> from{" "}
                        {shortDate(o.effective_date)}
                        <span className="text-[10px] opacity-75">
                          #{o.batch_id} · {o.status === "SCHEDULED" ? "approved" : o.status === "SUBMITTED" ? "to approve" : "draft"}
                        </span>
                      </button>
                    ))}
                  </td>
                </tr>
              );
            })}
            {notPriced.map((l) => (
              <tr key={`n${l.list_id}`} className="row-hl border-b border-gray-100 text-gray-600">
                <td className="px-2 py-1 whitespace-nowrap">
                  <span className="rounded border border-red-200 bg-red-50 px-1.5 text-[11px] text-red-700">Not priced</span>
                </td>
                <td className="px-2 py-1 whitespace-nowrap">
                  <LinkBtn onClick={() => onOpenList(l.list_id, it.code)}>{l.name}</LinkBtn>
                </td>
                <td className="px-2 py-1 text-right">{l.customers}</td>
                <td className="px-2 py-1 text-gray-400">—</td>
                <td className="px-2 py-1 text-right">{it.pack_size}</td>
                <td className="px-2 py-1 text-right text-red-700" colSpan={2} title="No price on this list: an order needs the price typed in">
                  no price
                </td>
                <td colSpan={2}></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Search box with tick boxes (2026-12-14, Price Enquiry → By Item): type,
 *  tick the items; the ticked ones show as chips (× takes one off). Enter
 *  ticks the first match. */
function ItemSearchPicker({
  items,
  codes,
  onChange,
  loading,
}: {
  items: PricingItem[];
  codes: string[];
  onChange: (codes: string[]) => void;
  loading: boolean;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  const t = q.trim().toLowerCase();
  const matches = useMemo(
    () =>
      items
        .filter((i) => !t || i.code.toLowerCase().startsWith(t) || i.description.toLowerCase().includes(t))
        .slice(0, 60),
    [items, t],
  );
  const toggle = (c: string) => onChange(codes.includes(c) ? codes.filter((x) => x !== c) : [...codes, c]);
  const byCode = useMemo(() => new Map(items.map((i) => [i.code, i])), [items]);
  return (
    <div ref={box} className="relative flex flex-wrap items-center gap-1">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
        <input
          className="input py-1 text-xs"
          style={{ width: 240, paddingLeft: 26 }}
          placeholder={loading ? "Loading items…" : "Search item code or description…"}
          disabled={loading}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matches[0]) {
              e.preventDefault();
              if (!codes.includes(matches[0].code)) onChange([...codes, matches[0].code]);
              setQ("");
            }
            if (e.key === "Escape") setOpen(false);
          }}
        />
        {open && !loading && (
          <div className="absolute left-0 top-full z-50 mt-1 max-h-72 w-[26rem] overflow-y-auto rounded border border-gray-200 bg-white py-1 text-xs shadow-md">
            {matches.map((i) => (
              <label key={i.stock_id} className="flex cursor-pointer items-center gap-2 px-2 py-0.5 hover:bg-blue-50">
                <input type="checkbox" checked={codes.includes(i.code)} onChange={() => toggle(i.code)} />
                <span className="w-12 shrink-0 font-mono">{i.code}</span>
                <span className="truncate">{i.description}</span>
                <span className="ml-auto shrink-0 text-[10px] text-gray-400">{i.item_group}</span>
              </label>
            ))}
            {matches.length === 0 && <div className="px-2 py-2 text-gray-500">No items match.</div>}
          </div>
        )}
      </div>
      {codes.map((c) => (
        <span
          key={c}
          className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-xs text-blue-900"
          title={byCode.get(c)?.description}
        >
          <span className="font-mono font-semibold">{c}</span>
          <span className="max-w-[10rem] truncate">{byCode.get(c)?.description}</span>
          <button className="text-blue-700 hover:text-red-700" onClick={() => toggle(c)} aria-label={`Remove ${c}`}>
            ×
          </button>
        </span>
      ))}
      {codes.length > 1 && (
        <button className="text-xs text-blue-700 hover:underline" onClick={() => onChange([])}>
          Clear all
        </button>
      )}
    </div>
  );
}

/** Price Batches → Price Lists tab: every price list, like the Contracts tab. */
export function PriceListList({ onOpen }: { onOpen: (listId: number) => void }) {
  const [lists, setLists] = useState<PriceListOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    api.listPriceLists().then(setLists).catch((e) => setError(extractErrorMsg(e, "Could not load the price lists")));
  }, []);
  const t = q.trim().toLowerCase();
  const shown = (lists ?? []).filter((l) => !t || l.name.toLowerCase().includes(t) || l.description.toLowerCase().includes(t));
  return (
    <>
      <div className="flex items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
          <input
            className="input"
            style={{ width: 260, paddingLeft: 26 }}
            placeholder="Search price lists…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left">
            <th className="px-2 py-1.5">Price List</th>
            <th className="px-2 py-1.5">Description</th>
            <th className="px-2 py-1.5 text-right">Customers</th>
          </tr>
        </thead>
        <tbody>
          {lists == null ? (
            <tr>
              <td colSpan={3} className="px-2 py-6 text-center text-gray-500">Loading…</td>
            </tr>
          ) : shown.length === 0 ? (
            <tr>
              <td colSpan={3} className="px-2 py-6 text-center text-gray-500">No price lists match.</td>
            </tr>
          ) : (
            shown.map((l) => (
              <tr key={l.id} className="border-b border-gray-200 cursor-pointer hover:bg-blue-50" onClick={() => onOpen(l.id)}>
                <td className="px-2 py-1.5 font-semibold">{l.name}</td>
                <td className="px-2 py-1.5 text-gray-600">{l.description !== l.name ? l.description : ""}</td>
                <td className="px-2 py-1.5 text-right">{l.customers}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </>
  );
}

// ---------------------------------------------------------------------------
// Customer Prices
// ---------------------------------------------------------------------------

function ItemsPicker({
  items,
  codes,
  onChange,
  disabled,
  placeholder,
}: {
  items: PriceCheckItems["items"];
  codes: string[];
  onChange: (codes: string[]) => void;
  disabled?: boolean;
  /** Set = nothing ticked means "no item" (By Item), not "all items". */
  placeholder?: string;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return items.filter(
      (i) => !t || i.code.toLowerCase().includes(t) || i.description.toLowerCase().includes(t) || i.item_group.toLowerCase().includes(t),
    );
  }, [items, q]);
  const label =
    codes.length === 0
      ? placeholder ?? `All items${items.length ? ` (${items.length})` : ""}`
      : codes.length <= 3
        ? codes.join(", ")
        : `${codes.length} items`;
  const toggle = (c: string) => onChange(codes.includes(c) ? codes.filter((x) => x !== c) : [...codes, c]);
  if (disabled) {
    return (
      <button
        type="button"
        className="inline-flex shrink-0 items-center gap-1 rounded border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-gray-400"
        disabled
      >
        All items <ChevronDown className="w-3 h-3" />
      </button>
    );
  }
  return (
    // As wide as its text and arrow (2026-12-09).
    <div className="shrink-0">
    <MenuPopover
      ariaLabel="Pick items"
      width={420}
      triggerClass="inline-flex max-w-[16rem] items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-50"
      trigger={
        <>
          <span className="truncate">{label}</span>
          <ChevronDown className="w-3 h-3 shrink-0" />
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <SearchBox value={q} onChange={setQ} width={370} />
        {!placeholder && (
          <label className="flex items-center gap-2 border-b border-gray-100 pb-1 font-semibold">
            <input type="checkbox" checked={codes.length === 0} onChange={() => onChange([])} />
            All items on the price list ({items.length})
          </label>
        )}
        <div className="max-h-72 overflow-y-auto">
          {shown.map((i) => (
            <label key={i.stock_id} className="flex items-center gap-2 py-0.5 hover:bg-gray-50">
              <input type="checkbox" checked={codes.includes(i.code)} onChange={() => toggle(i.code)} />
              <span className="w-12 font-mono">{i.code}</span>
              <span className="truncate">{i.description}</span>
            </label>
          ))}
          {shown.length === 0 && <div className="py-2 text-gray-500">No items match.</div>}
        </div>
        {codes.length > 0 && (
          <button type="button" className="self-start text-blue-700 hover:underline" onClick={() => onChange([])}>
            Clear ({codes.length} ticked){placeholder ? "" : " → all items"}
          </button>
        )}
      </div>
    </MenuPopover>
    </div>
  );
}

const KIND_CHIP: Record<PriceCheckRow["kind"], { label: string; cls: string }> = {
  CUSTOMER_DEAL: { label: DEAL_STYLE.CUSTOMER.label, cls: DEAL_STYLE.CUSTOMER.chip },
  GROUP_DEAL: { label: DEAL_STYLE.GROUP.label, cls: DEAL_STYLE.GROUP.chip },
  PRICE_LIST: { label: "Price list", cls: "bg-gray-50 text-gray-700 border-gray-300" },
  SCHEDULED: { label: "Scheduled change", cls: "bg-blue-50 text-blue-800 border-blue-200" },
};
const STATUS_TEXT: Record<PriceCheckRow["status"], { label: string; cls: string }> = {
  CHARGED: { label: "Charged", cls: "bg-emerald-600 text-white" },
  NOT_USED: { label: "Not used", cls: "bg-gray-100 text-gray-600" },
  LATER: { label: "Later", cls: "bg-blue-50 text-blue-800" },
  WAITING: { label: "Waiting", cls: "bg-amber-50 text-amber-800" },
  NO_PRICE: { label: "No price", cls: "bg-red-50 text-red-700" },
};

/** A row that can be ticked: the price-list row (with a price) or a deal.
 *  Scheduled rows are already in a batch (open it with its link). */
const tickable = (r: PriceCheckRow) =>
  (r.kind === "PRICE_LIST" && r.incl != null && r.incl > 0) || r.kind === "CUSTOMER_DEAL" || r.kind === "GROUP_DEAL";
/** The longer explanation behind each short reason (hover). */
const WHY_HELP: Record<string, string> = {
  "A deal wins": "A customer or group deal covers this delivery date, so the price list isn't used.",
  "Another deal wins": "Customer deals win over group deals, then the deal that started last.",
  "No list row in warehouse": "The deal only applies where the price list has a row for this warehouse.",
  "Not on the price list": "The customer's price list has no price for this item in this warehouse.",
  "A scheduled price wins": "An approved price batch starts on or before this delivery date (not in Evolution yet).",
  "0,00 on the list": "The price list has 0,00: an order needs the price typed in.",
  "Not priced here": "No price for this customer in this warehouse: an order needs the price typed in.",
  "Incl / excl don't match": "Evolution's incl price isn't the excl plus VAT. Fix it on Price Alerts → Broken Price-List Rows.",
  "Starts after delivery": "A scheduled price that only starts after this delivery date.",
  "Not in Evolution yet": "Approved, charged by the app from its date; Evolution gets it on the day.",
  Draft: "In a draft price batch.",
  "Waiting for approval": "In a price batch waiting for approval.",
};
const ACTION_BTN ="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs font-semibold";
const rowKey = (stockId: number, r: PriceCheckRow) => `${stockId}|${r.kind}|${r.line_id ?? ""}`;

function CustomerPrices({
  state,
  set,
  onOpenBatch,
  onOpenContract,
  onOpenList,
}: {
  state: EnquiryState;
  set: (p: Partial<EnquiryState>) => void;
  onOpenBatch: (id: number) => void;
  onOpenContract?: (contractId: number, lineIds?: number[]) => void;
  onOpenList: (listId: number, code: string) => void;
}) {
  const [listChange, setListChange] = useState<number[] | null>(null);
  const [picker, setPicker] = useState<PriceCheckItems | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [chargedOnly, setChargedOnly] = useState(false);

  // The customer's items (for the item picker), when a customer is picked.
  useEffect(() => {
    if (!state.account) {
      setPicker(null);
      return;
    }
    let off = false;
    api
      .priceCheckItems(state.account)
      .then((r) => !off && setPicker(r))
      .catch((e) => !off && setError(extractErrorMsg(e, "Could not load the customer's items")));
    return () => {
      off = true;
    };
  }, [state.account]);

  // Runs by itself when the customer, items, date or warehouses change
  // (2026-12-10, no Check button): 400 ms after the last change, and only the
  // newest answer is shown. Not re-run when coming back with the same inputs.
  // Every warehouse is always loaded (2026-12-12); the warehouse ticks only
  // choose which are shown, so changing them doesn't check again.
  const w = "ALL" as const;
  const inputs = `${state.account}|${state.codes.join(",")}|${state.date}|${w}`;
  const allWhses = usePricingWhses();
  const showWhses = shownCodes(state.whses, allWhses);
  const seq = useRef(0);
  useEffect(() => {
    if (!state.account || !state.date || state.date.length < 10) return;
    if (state.result && state.resultFor === inputs) return;
    const mine = ++seq.current;
    const t = window.setTimeout(async () => {
      setBusy(true);
      setError(null);
      try {
        const r = await api.priceCheck(state.account, state.codes, state.date, w);
        if (mine === seq.current) set({ result: r, resultFor: inputs, ticked: [] });
      } catch (e) {
        if (mine === seq.current) {
          set({ result: null, resultFor: undefined });
          setError(extractErrorMsg(e, "Could not check the prices"));
        }
      } finally {
        if (mine === seq.current) setBusy(false);
      }
    }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputs]);

  const res = state.result;
  const shownItems = useMemo(() => {
    const t = search.trim().toLowerCase();
    return (res?.items ?? [])
      .filter((i) => state.groups.size === 0 || state.groups.has(i.item_group))
      .filter((i) => !t || i.code.toLowerCase().includes(t) || i.description.toLowerCase().includes(t))
      .map((i) => {
        const rows = byWarehouse(i.rows, showWhses);
        return { ...i, rows: chargedOnly ? rows.filter((r) => r.status === "CHARGED" || r.status === "NO_PRICE") : rows };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, search, chargedOnly, state.groups, state.whses]);

  // Ticked rows → where they go (2026-12-10): price-list rows to one draft
  // batch for the customer's list; deal rows to their contract (one button
  // per contract), opened with those deals ticked.
  const ticked = useMemo(() => new Set(state.ticked), [state.ticked]);
  const toggle = (k: string) => set({ ticked: ticked.has(k) ? state.ticked.filter((x) => x !== k) : [...state.ticked, k] });
  const actions = useMemo(() => {
    const listItems: { stock_id: number; code: string }[] = [];
    const contracts = new Map<number, { lines: number[]; group: boolean }>();
    (res?.items ?? []).forEach((it) =>
      byWarehouse(it.rows, allWhses.map((w) => w.code)).forEach((r) => {
        if (!tickable(r) || !ticked.has(rowKey(it.stock_id, r))) return;
        if (r.kind === "PRICE_LIST") listItems.push({ stock_id: it.stock_id, code: it.code });
        else if (r.contract_id != null && r.line_id != null) {
          const c = contracts.get(r.contract_id) ?? { lines: [], group: r.kind === "GROUP_DEAL" };
          c.lines.push(r.line_id);
          contracts.set(r.contract_id, c);
        }
      }),
    );
    return { listItems, contracts: [...contracts.entries()] };
  }, [res, ticked]);
  const tickAllCharged = () => {
    const keys: string[] = [];
    shownItems.forEach((it) => it.rows.forEach((r) => r.status === "CHARGED" && tickable(r) && keys.push(rowKey(it.stock_id, r))));
    set({ ticked: [...new Set([...state.ticked, ...keys])] });
  };

  return (
    <>
      <div className="rounded border border-gray-200 bg-white px-3 py-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <div className="shrink-0" style={{ width: 260 }}>
            <CustomerPicker
              value={state.account}
              onSelect={(a) => set({ account: a, codes: [], result: null })}
              placeholder="Customer"
            />
          </div>
          <ItemsPicker items={picker?.items ?? []} codes={state.codes} onChange={(codes) => set({ codes })} disabled={!state.account} />
          <label className="flex shrink-0 items-center gap-1 text-xs text-gray-600">
            Delivery
            <span style={{ width: 150 }}>
              <DateInput value={state.date} onChange={(d) => set({ date: d })} />
            </span>
          </label>
          <IncExToggle value={state.vat} onChange={(m) => set({ vat: m })} />
          {busy && <span className="text-xs text-gray-500">Checking…</span>}
        </div>
        {picker && (
          <div className="mt-1 text-xs text-gray-500">
            {picker.customer}
            {picker.group ? ` · group ${picker.group}` : ""} · price list {picker.price_list ?? "none"}
          </div>
        )}
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}

      {res && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="text-gray-700">
              <b>{res.account}</b> · delivery <b>{shortDate(res.date)}</b> · {res.items.length} item{res.items.length === 1 ? "" : "s"}
            </span>
            <SearchBox value={search} onChange={setSearch} />
            <GroupFilter groups={res.items.map((i) => i.item_group)} value={state.groups} onChange={(g) => set({ groups: g })} />
            {/* Optional: every warehouse is loaded; this only hides some. */}
            <WhseTicks value={state.whses} onChange={(w) => set({ whses: w })} />
            <label className="flex items-center gap-1 text-xs text-gray-700">
              <input type="checkbox" checked={chargedOnly} onChange={(e) => setChargedOnly(e.target.checked)} />
              Only the charged price
            </label>
          </div>
          {/* One row of matching buttons (2026-12-10): tick, then where the
              ticked rows go — the price list or each contract. */}
          <div className="flex flex-wrap items-center gap-2 rounded border border-gray-200 bg-white px-3 py-1.5 text-xs">
            <button className={`${ACTION_BTN} border-blue-300 bg-white text-blue-700 hover:bg-blue-50`} onClick={tickAllCharged}>
              <CheckSquare className="w-3.5 h-3.5" /> Tick all charged
            </button>
            {state.ticked.length > 0 && (
              <>
                <span className="text-gray-500">{state.ticked.length} ticked →</span>
                {actions.listItems.length > 0 && res.price_list_id != null && (
                  <button
                    className={`${ACTION_BTN} border-gray-300 bg-gray-50 text-gray-800 hover:bg-gray-100`}
                    onClick={() => setListChange(actions.listItems.map((i) => i.stock_id))}
                    title="A draft price batch for these items, approved as usual"
                  >
                    Change on price list {res.price_list} ({actions.listItems.length})
                  </button>
                )}
                {onOpenContract &&
                  actions.contracts.map(([cid, c]) => (
                    <button
                      key={cid}
                      className={`${ACTION_BTN} ${c.group ? DEAL_STYLE.GROUP.chip : DEAL_STYLE.CUSTOMER.chip} hover:brightness-95`}
                      onClick={() => onOpenContract(cid, c.lines)}
                      title={c.group ? "A group deal: changing it changes it for every customer in the group" : "This customer's own deal"}
                    >
                      Edit {c.group ? "group" : "customer"} deal{c.lines.length === 1 ? "" : "s"} on contract #{cid} ({c.lines.length})
                    </button>
                  ))}
                <button className="ml-auto text-gray-500 hover:text-gray-800 hover:underline" onClick={() => set({ ticked: [] })}>
                  Clear ticks
                </button>
              </>
            )}
            {state.ticked.length === 0 && <span className="text-gray-400">Tick rows to change them on the price list or their contract.</span>}
          </div>
          <table className="w-full text-xs border-collapse">
            <thead className="bg-gray-100">
              <tr className="text-gray-700 border-b border-gray-300 text-left whitespace-nowrap">
                <th className="px-2 py-1.5 w-6"></th>
                <th className="px-2 py-1.5">Code</th>
                <th className="px-2 py-1.5">Description</th>
                <th className="px-2 py-1.5">Category</th>
                <th className="px-2 py-1.5">Source</th>
                <th className="px-2 py-1.5">Whse</th>
                <th className="px-2 py-1.5 text-right">Unit Price ({state.vat === "E" ? "Excl" : "Incl"})</th>
                <th className="px-2 py-1.5 text-right" title="Units in a pack">Pack Size</th>
                <th className="px-2 py-1.5 text-right">Pack Price ({state.vat === "E" ? "Excl" : "Incl"})</th>
                <th className="px-2 py-1.5">From</th>
                <th className="px-2 py-1.5">To</th>
                <th className="px-2 py-1.5">Status</th>
                <th className="px-2 py-1.5">Why</th>
                <th className="px-2 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {shownItems.length === 0 && (
                <tr>
                  <td colSpan={14} className="px-2 py-6 text-center text-gray-500">No items.</td>
                </tr>
              )}
              {shownItems.map((it) => (
                <Fragment key={it.stock_id}>
                  {it.rows.map((r, i) => {
                    const chip = KIND_CHIP[r.kind];
                    const st = STATUS_TEXT[r.status];
                    const last = i === it.rows.length - 1;
                    return (
                      <tr
                        key={i}
                        className={`row-hl ${last ? "border-b border-gray-300" : "border-b border-gray-100"} ${
                          r.status === "CHARGED" ? "font-semibold" : "text-gray-700"
                        } ${r.whseDiff ? "bg-amber-50" : ""}`}
                      >
                        <td className="px-2 py-1">
                          {tickable(r) && (
                            <input
                              type="checkbox"
                              checked={ticked.has(rowKey(it.stock_id, r))}
                              onChange={() => toggle(rowKey(it.stock_id, r))}
                            />
                          )}
                        </td>
                        <td className="px-2 py-1 font-mono">{i === 0 ? it.code : ""}</td>
                        <td className="px-2 py-1 whitespace-nowrap">{i === 0 ? it.description : ""}</td>
                        <td className="px-2 py-1 font-normal text-gray-600 whitespace-nowrap">{i === 0 ? it.item_group : ""}</td>
                        <td className="px-2 py-1 whitespace-nowrap">
                          <span className={`rounded border px-1.5 text-[11px] font-normal ${chip.cls}`}>{chip.label}</span>
                        </td>
                        <td className="px-2 py-1 font-normal whitespace-nowrap">
                          <WhseCell r={r} />
                        </td>
                        <td className="px-2 py-1 text-right font-mono">
                          <SidePrice incl={r.incl} excl={r.excl} packSize={it.pack_size} vat={state.vat} pack={false} />
                        </td>
                        <td className="px-2 py-1 text-right font-normal">{i === 0 ? it.pack_size : ""}</td>
                        <td className="px-2 py-1 text-right font-mono">
                          <SidePrice incl={r.incl} excl={r.excl} packSize={it.pack_size} vat={state.vat} pack />
                        </td>
                        <td className="px-2 py-1 font-normal whitespace-nowrap">{r.from ? shortDate(r.from) : ""}</td>
                        <td className="px-2 py-1 font-normal whitespace-nowrap">{r.to ? shortDate(r.to) : ""}</td>
                        <td className="px-2 py-1 whitespace-nowrap">
                          <span className={`rounded px-1.5 text-[11px] ${st.cls}`}>{st.label}</span>
                        </td>
                        <td className={`px-2 py-1 font-normal whitespace-nowrap ${r.broken ? "text-amber-700" : "text-gray-500"}`} title={WHY_HELP[r.note ?? ""]}>
                          {r.note ?? ""}
                        </td>
                        <td className="px-2 py-1 font-normal whitespace-nowrap">
                          {r.contract_id != null && onOpenContract && (
                            <LinkBtn onClick={() => onOpenContract(r.contract_id!)}>Contract #{r.contract_id}</LinkBtn>
                          )}
                          {r.contract_id != null && !onOpenContract && <span className="text-gray-500">Contract #{r.contract_id}</span>}
                          {r.batch_id != null && <LinkBtn onClick={() => onOpenBatch(r.batch_id!)}>Batch #{r.batch_id}</LinkBtn>}
                          {r.kind === "PRICE_LIST" && res.price_list_id != null && (
                            <LinkBtn onClick={() => onOpenList(res.price_list_id!, it.code)}>{res.price_list}</LinkBtn>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        </>
      )}
      {listChange && res?.price_list_id != null && (
        <ListChangeModal
          listId={res.price_list_id}
          listName={res.price_list ?? ""}
          codes={actions.listItems.map((i) => i.code)}
          stockIds={listChange}
          onClose={() => setListChange(null)}
          onCreated={(id) => {
            setListChange(null);
            onOpenBatch(id);
          }}
        />
      )}
      {!res && !error && (
        <div className="rounded border border-dashed border-gray-300 px-3 py-6 text-center text-sm text-gray-500">
          Pick a customer: their prices show straight away. Change the items, delivery date or warehouses to narrow it down.
        </div>
      )}
    </>
  );
}

/** A price-list row with the warehouses it stands for (2026-12-12): one
 *  line ("MAK + POL") when every shown warehouse has the same price, status
 *  and reason; otherwise a line per warehouse, kept together, `whseDiff`
 *  when the PRICE differs (highlighted). Deal / scheduled rows: all
 *  warehouses, unchanged. */
type ShownRow = PriceCheckRow & { whses?: string[]; whseDiff?: boolean };

function byWarehouse(rows: PriceCheckRow[], show: string[]): ShownRow[] {
  const lists = rows.filter((r) => r.kind === "PRICE_LIST" && (!r.whse || show.includes(r.whse)));
  const allSame =
    lists.length > 1 &&
    lists.every((r) => samePrice(r, lists[0]) && r.status === lists[0].status && (r.note ?? "") === (lists[0].note ?? ""));
  const group: ShownRow[] = allSame
    ? [{ ...lists[0], whses: lists.map((r) => r.whse ?? "") }]
    : lists.map((r) => ({ ...r, whses: r.whse ? [r.whse] : [], whseDiff: lists.some((o) => !samePrice(o, r)) }));
  const out: ShownRow[] = [];
  let placed = false;
  for (const r of rows) {
    if (r.kind !== "PRICE_LIST") out.push(r);
    else if (!placed) {
      out.push(...group);
      placed = true;
    }
  }
  return out;
}

/** A unit or pack price on the toggled VAT side; a click shows the same
 *  price on the other side (2026-12-11). */
function SidePrice({
  incl,
  excl,
  packSize,
  vat,
  pack,
}: {
  incl: number | null | undefined;
  excl: number | null | undefined;
  packSize: number;
  vat: VatMode;
  pack: boolean;
}) {
  const v = vat === "E" ? excl : incl;
  if (v == null) return <>—</>;
  return (
    <VatHover incl={incl} excl={excl} packSize={packSize} show={{ side: vat === "E" ? "I" : "E", pack }}>
      {fmtPrice(pack ? inMode("P", v, packSize) : v)}
    </VatHover>
  );
}

/** The warehouse(s) a row stands for: "MAK + POL", one code, or All for
 *  deals / scheduled prices (2026-12-12). */
function WhseCell({ r }: { r: ShownRow }) {
  if (!r.whse) return <span className="text-gray-500" title="Deals and scheduled prices apply in every warehouse">All</span>;
  const codes = r.whses?.length ? r.whses : [r.whse];
  return (
    <span className={`inline-flex items-center gap-1 ${r.whseDiff ? "font-semibold text-amber-800" : ""}`} title={codes.join(", ")}>
      {whseLabel(codes)}
      {r.whseDiff && <DiffChip />}
    </span>
  );
}

function DiffChip() {
  return (
    <span className="rounded bg-amber-100 px-1 text-[10px] font-semibold text-amber-800" title="Another warehouse has a different price for this item">
      ≠ differs
    </span>
  );
}

/** Ticked price-list rows → a draft batch for the customer's price list. */
function ListChangeModal({
  listId,
  listName,
  codes,
  stockIds,
  onClose,
  onCreated,
}: {
  listId: number;
  listName: string;
  codes: string[];
  stockIds: number[];
  onClose: () => void;
  onCreated: (batchId: number) => void;
}) {
  const [eff, setEff] = useState(nextBusinessDay());
  const [customers, setCustomers] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .listPriceLists()
      .then((ls) => setCustomers(ls.find((l) => l.id === listId)?.customers ?? null))
      .catch(() => setCustomers(null));
  }, [listId]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.createPriceListChangeDraft(listId, stockIds, eff);
      onCreated(r.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the draft"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal text-left" style={{ minWidth: 440, maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">Change Price on {listName}</h2>
        <p className="text-sm text-gray-700">
          Creates a draft price batch for <b>{listName}</b> with {codes.length === 1 ? "item" : "items"}{" "}
          <span className="font-mono">{codes.join(", ")}</span> at today's price. Type the new prices over them, then send it for
          approval as usual.
        </p>
        {customers != null && customers > 1 && (
          <p className="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
            {listName} is shared by <b>{customers} customers</b>: they all get the new price.
          </p>
        )}
        <div className="mt-3 flex flex-col gap-1 text-sm">
          <span className="text-xs font-semibold text-gray-600">Effective date (first DELIVERY date at the new price)</span>
          <div style={{ width: 160 }}>
            <DateInput value={eff} onChange={setEff} />
          </div>
          {eff < today() && <span className="text-xs text-red-700">Can't be in the past.</span>}
        </div>
        {error && <div className="mt-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={create} disabled={busy || !eff || eff < today()}>
            {busy ? "Creating…" : "Create Draft"}
          </button>
        </div>
      </div>
    </div>
  );
}

function LinkBtn({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button className="mr-2 inline-flex items-center gap-1 text-blue-700 hover:underline" onClick={onClick}>
      <ExternalLink className="w-3 h-3" /> {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// One price list (Price Batches → Price Lists, or a link in Price Enquiry)
// ---------------------------------------------------------------------------

export function PriceListScreen({
  state,
  setState,
  onBack,
  backLabel,
  onOpenBatch,
}: {
  state: PriceListState;
  setState: (fn: (s: PriceListState) => PriceListState) => void;
  onBack: () => void;
  /** Where Back goes, e.g. "Price Lists" or "Price Enquiry". */
  backLabel: string;
  onOpenBatch: (id: number) => void;
}) {
  const set = (patch: Partial<PriceListState>) => setState((s) => ({ ...s, ...patch }));
  const [view, setView] = useState<PriceListView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [changing, setChanging] = useState(false);
  // Link a Prop Doc to the ticked items' current prices (2026-12-10).
  const [linkingDoc, setLinkingDoc] = useState(false);
  // Add Lines (2026-12-11, as a contract's): a new price batch for this list.
  const [addingLines, setAddingLines] = useState(false);
  const [reload, setReload] = useState(0);
  const { listId, search, whses, filter, groups, vat } = state;
  const vatWord = vat === "E" ? "Excl" : "Incl";

  useEffect(() => {
    setPicked(new Set());
    setLoading(true);
    setError(null);
    api
      .getPriceListView(listId)
      .then(setView)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the price list")))
      .finally(() => setLoading(false));
  }, [listId, reload]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (view?.items ?? []).filter(
      (it) =>
        (groups.size === 0 || groups.has(it.item_group)) &&
        (!q || it.code.toLowerCase().includes(q) || it.description.toLowerCase().includes(q)) &&
        (filter === "all" ||
          (filter === "scheduled" && it.scheduled.length > 0) ||
          (filter === "problems" && it.problems.length > 0)),
    );
  }, [view, search, filter, groups]);
  const schedCount = view?.items.filter((i) => i.scheduled.length).length ?? 0;
  const problemCount = view?.items.filter((i) => i.problems.length).length ?? 0;
  const allTicked = shown.length > 0 && shown.every((i) => picked.has(i.stock_id));

  return (
    <div className="screen h-full overflow-y-auto">
      <div className="screen-header">
        <div className="screen-header-title">
          <button className="btn btn-ghost" onClick={onBack} title={`Back to ${backLabel}`}>
            <ArrowLeft className="w-4 h-4" /> Back
          </button>
          <h1>
            <span className="mr-2 rounded bg-gray-100 px-1.5 py-0.5 align-middle text-xs font-semibold uppercase text-gray-600">Price list</span>
            {view?.name ?? "…"}
          </h1>
        </div>
        {view && (
          <div className="ml-auto flex items-center gap-1.5">
            <PrintMenu
              title={`This price list, excl and incl VAT, grouped by category${groups.size ? " (the categories picked)" : ""}`}
              onPick={(f) =>
                api
                  .printPriceList(view.id, view.name, [...groups], f)
                  .catch((e) => setError(extractErrorMsg(e, "Could not print the price list")))
              }
            />
            <button
              className="btn btn-secondary py-0.5 px-2 text-xs"
              onClick={() => setAddingLines(true)}
              title="A new draft price batch for this list: type the prices of the items to add (e.g. those at 0,00), approved as usual"
            >
              <Plus className="w-3.5 h-3.5" /> Add Lines
            </button>
            <button
              className="btn btn-secondary py-0.5 px-2 text-xs"
              disabled={picked.size === 0}
              onClick={() => setLinkingDoc(true)}
              title="File the customer's proposal against the ticked items' prices (they don't change)"
            >
              Link Proposal Document{picked.size ? ` (${picked.size})` : ""}
            </button>
            <button className="btn btn-primary py-0.5 px-2 text-xs" disabled={picked.size === 0} onClick={() => setChanging(true)}>
              Change Price{picked.size ? ` (${picked.size})` : ""}
            </button>
          </div>
        )}
      </div>
      {view && (
        <div className="text-xs text-gray-600">
          {view.description && view.description !== view.name ? `${view.description} · ` : ""}
          {view.customers} customers · {view.items.length} items
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <IncExToggle value={vat} onChange={(m) => set({ vat: m })} />
        <WhseTicks value={whses} onChange={(w) => set({ whses: w })} />
        {view && (
          <>
            <GroupFilter groups={view.items.map((i) => i.item_group)} value={groups} onChange={(g) => set({ groups: g })} />
            <SearchBox value={search} onChange={(v) => set({ search: v })} />
            <div className="flex gap-1">
              {(
                [
                  ["all", `All (${view.items.length})`],
                  ["scheduled", `Scheduled Changes (${schedCount})`],
                  ["problems", `Problems (${problemCount})`],
                ] as [ListFilter, string][]
              ).map(([f, label]) => (
                <button
                  key={f}
                  className={`rounded border px-2 py-0.5 text-xs ${filter === f ? "bg-blue-600 text-white border-blue-600" : "bg-white border-gray-300"}`}
                  onClick={() => set({ filter: f })}
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}

      {(
        <table className="w-full text-xs border-collapse">
          <thead className="bg-gray-100">
            <tr className="text-gray-700 border-b border-gray-300 text-left">
              <th className="px-2 py-1.5 w-6">
                <input
                  type="checkbox"
                  checked={allTicked}
                  onChange={() =>
                    setPicked((p) => {
                      const n = new Set(p);
                      shown.forEach((i) => (allTicked ? n.delete(i.stock_id) : n.add(i.stock_id)));
                      return n;
                    })
                  }
                />
              </th>
              <th className="px-2 py-1.5">Code</th>
              <th className="px-2 py-1.5">Description</th>
              <th className="px-2 py-1.5">Category</th>
              <th className="px-2 py-1.5">Whse</th>
              <th className="px-2 py-1.5 text-right">Unit Price ({vatWord})</th>
              <th className="px-2 py-1.5 text-right" title="Units in a pack">Pack Size</th>
              <th className="px-2 py-1.5 text-right">Pack Price ({vatWord})</th>
              <th className="px-2 py-1.5">Problems</th>
              <th className="px-2 py-1.5">Scheduled Changes</th>
              <th className="px-2 py-1.5">Last Changed</th>
              <th className="px-2 py-1.5">Proposal Doc</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={12} className="px-2 py-6 text-center text-gray-500">Loading…</td>
              </tr>
            ) : shown.length === 0 ? (
              <tr>
                <td colSpan={12} className="px-2 py-6 text-center text-gray-500">No items here.</td>
              </tr>
            ) : (
              shown.map((it) => (
                <ListRow
                  key={it.stock_id}
                  it={it}
                  whses={whses}
                  vat={vat}
                  ticked={picked.has(it.stock_id)}
                  onTick={() =>
                    setPicked((p) => {
                      const n = new Set(p);
                      n.has(it.stock_id) ? n.delete(it.stock_id) : n.add(it.stock_id);
                      return n;
                    })
                  }
                  onOpenBatch={onOpenBatch}
                  onChanged={() => setReload((k) => k + 1)}
                />
              ))
            )}
          </tbody>
        </table>
      )}

      {linkingDoc && view && (
        <PickPropDocModal
          hint={`File the customer's proposal against the current price of the ${picked.size} ticked item${picked.size === 1 ? "" : "s"} on ${view.name}. The prices themselves don't change.`}
          newDefaults={{ target_code: view.name }}
          onClose={() => setLinkingDoc(false)}
          onPick={async (p) => {
            await proposalsApi.linkListPrices(p.id, view.id, [...picked]);
            setLinkingDoc(false);
            setReload((k) => k + 1);
          }}
        />
      )}
      {addingLines && view && (
        <NewBatchModal
          initialLists={[view.id]}
          onClose={() => setAddingLines(false)}
          onCreated={(id) => {
            setAddingLines(false);
            onOpenBatch(id);
          }}
        />
      )}
      {changing && view && (
        <ChangePriceModal
          view={view}
          items={view.items.filter((i) => picked.has(i.stock_id))}
          onClose={() => setChanging(false)}
          onCreated={(id) => {
            setChanging(false);
            onOpenBatch(id);
          }}
        />
      )}
    </div>
  );
}

/** The shown warehouses' prices of one item (none ticked = all), main first. */
function tickedPrices(it: PriceListViewItem, whses: Whse[]) {
  return (it.whse_prices ?? []).filter((w) => !whses.length || whses.includes(w.key));
}

type ListGroup = ReturnType<typeof groupByPrice<PriceListViewItem["whse_prices"][number]>>[number];

/** The warehouse(s) of one price line (2026-12-12): "MAK + POL" when they
 *  agree, else one per line, amber and marked "differs". */
function ListWhseCell({ g }: { g: ListGroup | undefined }) {
  if (!g) return <td className="px-2 py-1 text-gray-400" title="No price in the shown warehouses">—</td>;
  return (
    <td className={`px-2 py-1 whitespace-nowrap ${g.differs ? "font-semibold text-amber-800" : ""}`} title={g.codes.join(", ")}>
      <span className="inline-flex items-center gap-1">
        {whseLabel(g.codes)}
        {g.differs && <DiffChip />}
      </span>
    </td>
  );
}

/** The unit and pack price of one price line, incl or excl as toggled;
 *  click either for the other side (2026-12-11). */
function PriceCells({ g, packSize, vat }: { g: ListGroup | undefined; packSize: number; vat: VatMode }) {
  const p = g?.price;
  const other = vat === "E" ? "I" : "E";
  const cell = (pack: boolean) => (
    <td className="px-2 py-1 text-right font-mono whitespace-nowrap">
      {p ? (
        <VatHover incl={p.incl} excl={p.excl} packSize={packSize} show={{ side: other, pack }}>
          {fmtPrice(inMode(pack ? "P" : "U", vat === "E" ? p.excl : p.incl, packSize))}
        </VatHover>
      ) : (
        <span className="text-gray-400" title="No price in the shown warehouses">—</span>
      )}
    </td>
  );
  return (
    <>
      {cell(false)}
      <td className="px-2 py-1 text-right">{packSize}</td>
      {cell(true)}
    </>
  );
}

function ListRow({
  it,
  whses,
  vat,
  ticked,
  onTick,
  onOpenBatch,
  onChanged,
}: {
  it: PriceListViewItem;
  whses: Whse[];
  vat: VatMode;
  ticked: boolean;
  onTick: () => void;
  onOpenBatch: (id: number) => void;
  /** A Proposal Document was unlinked: load the list again. */
  onChanged?: () => void;
}) {
  // One line when the shown warehouses agree; a line per warehouse (amber)
  // when they don't (2026-12-12). The item's other cells span them.
  const groups = groupByPrice(tickedPrices(it, whses));
  const n = Math.max(1, groups.length);
  return (
    <>
    <tr className="row-hl border-b border-gray-100 align-top">
      <td className="px-2 py-1" rowSpan={n}>
        <input type="checkbox" checked={ticked} onChange={onTick} disabled={!it.mak && !it.pol} />
      </td>
      <td className="px-2 py-1 font-mono" rowSpan={n}>{it.code}</td>
      <td className="px-2 py-1" rowSpan={n}>{it.description}</td>
      <td className="px-2 py-1 text-gray-600" rowSpan={n}>{it.item_group}</td>
      <ListWhseCell g={groups[0]} />
      <PriceCells g={groups[0]} packSize={it.pack_size} vat={vat} />
      <td className="px-2 py-1 whitespace-nowrap" rowSpan={n}>

        {it.problems.map((p, i) => (
          <MenuPopover
            key={i}
            ariaLabel="Problem details"
            width={300}
            triggerClass="mr-1 rounded border border-amber-300 bg-amber-50 px-1.5 text-[11px] text-amber-800 hover:bg-amber-100"
            trigger={p.kind === "WHSE_DIFF" ? "MAK ≠ POL" : `Incl / excl (${(p.whse ?? "").replace("01.HOF_", "")})`}
          >
            {p.kind === "WHSE_DIFF" ? (
              <>
                <div className="font-semibold text-gray-800">Warehouses have different prices</div>
                <div className="mt-1 font-mono">
                  01.HOF_MAK {it.mak ? fmtPrice(it.mak.incl) : "—"} · 01.HOF_POL {it.pol ? fmtPrice(it.pol.incl) : "—"}
                </div>
                <div className="mt-1 text-gray-600">Fix on Price Alerts → Warehouse Prices, or tick it and Change Price (sets both).</div>
              </>
            ) : (
              <>
                <div className="font-semibold text-gray-800">Incl and excl don't match in {p.whse}</div>
                <div className="mt-1 text-gray-600">
                  Evolution's incl isn't the excl plus VAT, so orders keyed in Evolution can be charged the wrong price. Fix on
                  Price Alerts → Broken Price-List Rows.
                </div>
              </>
            )}
          </MenuPopover>
        ))}
      </td>
      <td className="px-2 py-1" rowSpan={n}>
        {it.scheduled.map((o) => (
          <button
            key={o.batch_id}
            className={`mr-1 mb-0.5 inline-flex items-center gap-1 rounded border px-1.5 text-[11px] hover:underline ${
              o.status === "SCHEDULED" ? "border-blue-200 bg-blue-50 text-blue-800" : "border-gray-300 bg-gray-50 text-gray-700"
            }`}
            onClick={() => onOpenBatch(o.batch_id)}
            title={`Batch #${o.batch_id}${o.description ? ` · ${o.description}` : ""}`}
          >
            <span className="font-mono">{fmtPrice(o.new_incl)}</span> from {shortDate(o.effective_date)}
            <span className="text-[10px] opacity-75">
              #{o.batch_id} · {o.status === "SCHEDULED" ? "approved" : o.status === "SUBMITTED" ? "to approve" : "draft"}
            </span>
          </button>
        ))}
      </td>
      <td className="px-2 py-1 whitespace-nowrap text-gray-600" rowSpan={n}>
        {it.last_change ? (
          <button className="hover:underline" onClick={() => onOpenBatch(it.last_change!.batch_id)} title="Open the batch">
            {shortDate(it.last_change.effective_date)} · #{it.last_change.batch_id}
          </button>
        ) : (
          <span className="text-gray-400" title="Not changed through a price batch in this app">—</span>
        )}
      </td>
      <td className="px-2 py-1" rowSpan={n}>
        <PropDocChips refs={it.prop_docs} onChanged={onChanged} />
      </td>
    </tr>
    {groups.slice(1).map((g) => (
      <tr key={g.codes.join(",")} className="border-b border-gray-100 bg-amber-50 align-top">
        <ListWhseCell g={g} />
        <PriceCells g={g} packSize={it.pack_size} vat={vat} />
      </tr>
    ))}
    </>
  );
}

function ChangePriceModal({
  view,
  items,
  onClose,
  onCreated,
}: {
  view: PriceListView;
  items: PriceListViewItem[];
  onClose: () => void;
  onCreated: (id: number) => void;
}) {
  const [eff, setEff] = useState(nextBusinessDay());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = items.filter((i) => i.scheduled.length);

  async function create() {
    if (waiting.length) {
      const ok = await confirmDialog({
        title: "Some Items Already Have a New Price Waiting",
        message: `${waiting.map((i) => i.code).join(", ")} already ${waiting.length === 1 ? "has" : "have"} a new price in another batch. On the same date the batch approved last wins. Create this draft anyway?`,
        confirmLabel: "Create draft",
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.createPriceListChangeDraft(view.id, items.map((i) => i.stock_id), eff);
      onCreated(r.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the draft"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal text-left" style={{ minWidth: 440, maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">Change Price on {view.name}</h2>
        <p className="text-sm text-gray-700">
          Creates a draft price batch for <b>{view.name}</b> with the {items.length} ticked item
          {items.length === 1 ? "" : "s"} at today's price. Type the new prices over them, then send it for approval as usual.
        </p>
        <div className="mt-3 flex flex-col gap-1 text-sm">
          <span className="text-xs font-semibold text-gray-600">Effective date (first DELIVERY date at the new price)</span>
          <div style={{ width: 160 }}>
            <DateInput value={eff} onChange={setEff} />
          </div>
          {eff < today() && <span className="text-xs text-red-700">Can't be in the past.</span>}
        </div>
        {error && <div className="mt-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={create} disabled={busy || !eff || eff < today()}>
            {busy ? "Creating…" : "Create Draft"}
          </button>
        </div>
      </div>
    </div>
  );
}
