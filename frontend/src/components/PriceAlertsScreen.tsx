import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw, X } from "lucide-react";
import { Toast } from "./Toast";
import { api } from "../api/client";
import type { PriceAlertLine, WarehouseFixChoice, WarehousePriceDiff } from "../api/types";
import { extractErrorMsg, fmtNumber } from "../utils/format";
import { fmtPrice } from "../utils/price";
import { backdropClose } from "../utils/backdrop";
import { notifyReviewsChanged } from "../utils/usePendingReviewCount";
import { OrderSummaryModal } from "./OrderSummaryModal";
import { confirmDialog } from "./ConfirmDialog";
import { BrokenRowsTab, PoDifferencesTab } from "./PriceReviewScreen";
import {
  AlertLinesTable,
  AlertOrdersTable,
  groupAlertLines,
  type AlertLineLike,
  type AlertOrder,
} from "./PriceAlertParts";

/**
 * Price Alerts (Pricing tab, supervisors + admins): everything charged or set
 * up at the wrong price, each with its fix.
 *
 *  - Open orders      — Unprocessed orders not on the right price → View / Edit.
 *  - Invoiced         — invoiced orders at the wrong price (over AND under) →
 *                       mark credited (credit note no.) or close (reason).
 *  - Warehouse prices — MAK vs POL differ → Fix creates a draft price batch.
 *  - Broken Price-List Rows (fixed straight in Evolution) / PO vs Our Prices
 *    (fixed through a price batch or deal load) — moved from Price review.
 *
 * PERFORMANCE: loads when opened / Refresh only — no timers.
 */

export type PriceAlertsTab = "open" | "invoiced" | "warehouse" | "broken" | "po";
type Tab = PriceAlertsTab;
type Line = PriceAlertLine & AlertLineLike;
type DiffFilter = "all" | "over" | "under";

const toLine = (l: PriceAlertLine): Line => ({ ...l, compare: l.expected });

export function PriceAlertsScreen({
  onBack,
  onOpenOrder,
  onOpenBatch,
  onOpenBatches,
  onOpenDealLoad,
  tab: tabProp,
  onTabChange,
}: {
  onBack: () => void;
  onOpenOrder?: (orderNo: string) => void;
  onOpenBatch: (batchId: number) => void;
  /** Open a deal load (e.g. the one "Fix Our Price" just drafted). */
  onOpenDealLoad?: (loadId: number) => void;
  /** Go to Price Batches (several draft batches were just created). */
  onOpenBatches?: () => void;
  /** The tab to show; kept by the parent so Back from a batch opened here
   *  returns to the same tab. */
  tab?: Tab;
  onTabChange?: (tab: Tab) => void;
}) {
  const [ownTab, setOwnTab] = useState<Tab>(tabProp ?? "open");
  const tab = tabProp ?? ownTab;
  const setTab = (t: Tab) => {
    setOwnTab(t);
    onTabChange?.(t);
  };
  // Counts for the Broken Price-List Rows / Import Price Differences tabs,
  // reported by the tabs (both load once when this page opens).
  const [brokenCount, setBrokenCount] = useState<number | null>(null);
  const [poCount, setPoCount] = useState<number | null>(null);
  const [open, setOpen] = useState<Line[] | null>(null);
  const [invoiced, setInvoiced] = useState<Line[] | null>(null);
  const [whse, setWhse] = useState<WarehousePriceDiff[] | null>(null);
  const [days, setDays] = useState(90);
  const [showClosed, setShowClosed] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The notice is about draft batches: clicking it opens Price Batches.
  const [noticeToBatches, setNoticeToBatches] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);

  const track = useCallback(async (what: string, fn: () => Promise<void>) => {
    setBusy((b) => new Set(b).add(what));
    try {
      await fn();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not load the price alerts"));
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(what);
        return n;
      });
    }
  }, []);

  const loadOpen = useCallback(
    () => track("open", async () => setOpen((await api.getAlertOpenOrders()).map(toLine))),
    [track],
  );
  const loadInvoiced = useCallback(
    () =>
      track("invoiced", async () =>
        setInvoiced((await api.getAlertInvoiced({ days, includeClosed: showClosed })).map(toLine)),
      ),
    [track, days, showClosed],
  );
  const loadWhse = useCallback(() => track("warehouse", async () => setWhse(await api.getWarehousePriceDiffs())), [track]);

  // An order saved / edited / cancelled anywhere in the app (e.g. fixed from
  // here with Update Prices): reload Open Orders so it drops off the list.
  useEffect(() => {
    const onMutated = () => loadOpen();
    window.addEventListener("orders:mutated", onMutated);
    return () => window.removeEventListener("orders:mutated", onMutated);
  }, [loadOpen]);

  // One load of the three lists when the page opens (a click got us here).
  useEffect(() => {
    loadOpen();
    loadWhse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    loadInvoiced();
  }, [loadInvoiced]);

  function refresh() {
    setError(null);
    if (tab === "open") loadOpen();
    else if (tab === "invoiced") loadInvoiced();
    else if (tab === "warehouse") loadWhse();
  }

  const openOrders = open ? groupAlertLines(open).length : null;
  const invoices = invoiced ? groupAlertLines(invoiced.filter((l) => !l.status)).length : null;

  // The server remembers each list's count as it loads (services/
  // alert_counts.py); re-read the badges once the loads settle so the
  // Price Alerts card and the Pricing tab show the new total at once.
  // One cheap /me/badges read, not a query per list.
  const whseCount = whse?.length ?? null;
  useEffect(() => {
    if (openOrders == null && invoices == null && whseCount == null && brokenCount == null && poCount == null) return;
    const t = window.setTimeout(notifyReviewsChanged, 800);
    return () => window.clearTimeout(t);
  }, [openOrders, invoices, whseCount, brokenCount, poCount]);
  const count = (n: number | null) => (n == null ? "…" : String(n));

  return (
    <div className="screen h-full overflow-y-auto">
      <div className="screen-header">
        <div className="screen-header-title">
          <button className="btn btn-ghost" onClick={onBack} title="Back to Pricing">
            <ArrowLeft className="w-4 h-4" /> Back
          </button>
          <h1>Price Alerts</h1>
        </div>
        {(tab === "open" || tab === "invoiced") && (
          <button className="btn btn-secondary" onClick={refresh} disabled={busy.has(tab)}>
            <RefreshCw className="w-4 h-4" /> {busy.has(tab) ? "Loading…" : "Refresh"}
          </button>
        )}
      </div>

      <div className="flex gap-1 border-b border-gray-200">
        <TabButton active={tab === "open"} onClick={() => setTab("open")}>
          Open Orders <Count n={count(openOrders)} warn={!!openOrders} />
        </TabButton>
        <TabButton active={tab === "invoiced"} onClick={() => setTab("invoiced")}>
          Invoiced <Count n={count(invoices)} warn={!!invoices} />
        </TabButton>
        <TabButton active={tab === "warehouse"} onClick={() => setTab("warehouse")}>
          Warehouse Prices <Count n={count(whseCount)} warn={!!whseCount} />
        </TabButton>
        <TabButton active={tab === "broken"} onClick={() => setTab("broken")}>
          Broken Price-List Rows <Count n={count(brokenCount)} warn={!!brokenCount} />
        </TabButton>
        <TabButton active={tab === "po"} onClick={() => setTab("po")}>
          PO vs Our Prices <Count n={count(poCount)} warn={!!poCount} />
        </TabButton>
      </div>

      {error && (
        <div className="inline-flex max-w-xl items-start gap-2 self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">
          <span>{error}</span>
          <button onClick={() => setError(null)} title="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      <Toast
        message={notice}
        onClose={() => {
          setNotice(null);
          setNoticeToBatches(false);
        }}
        onClick={noticeToBatches && onOpenBatches ? onOpenBatches : undefined}
        action={noticeToBatches && onOpenBatches ? { label: "Open Price Batches", onClick: onOpenBatches } : undefined}
      />

      {tab === "open" && (
        <OpenOrdersTab lines={open} loading={busy.has("open")} onView={setViewing} />
      )}
      {tab === "invoiced" && (
        <InvoicedTab
          lines={invoiced}
          loading={busy.has("invoiced")}
          days={days}
          setDays={setDays}
          showClosed={showClosed}
          setShowClosed={setShowClosed}
          onView={setViewing}
          onChanged={(msg) => {
            setNotice(msg);
            loadInvoiced();
          }}
          onError={setError}
        />
      )}
      {tab === "warehouse" && (
        <WarehouseTab
          rows={whse}
          loading={busy.has("warehouse")}
          onRefresh={() => {
            setError(null);
            loadWhse();
          }}
          onOpenBatch={onOpenBatch}
          onCreated={(ids) => {
            loadWhse();
            if (ids.length === 1) onOpenBatch(ids[0]);
            else {
              setNoticeToBatches(true);
              setNotice(`${ids.length} draft batches created (#${ids.join(", #")}).`);
            }
          }}
          onError={setError}
        />
      )}
      <div className={tab === "broken" ? "contents" : "hidden"}>
        <BrokenRowsTab onCount={setBrokenCount} />
      </div>
      <div className={tab === "po" ? "contents" : "hidden"}>
        <PoDifferencesTab
          onCount={setPoCount}
          onOpenBatch={onOpenBatch}
          onOpenBatches={onOpenBatches}
          onOpenDealLoad={onOpenDealLoad}
        />
      </div>

      {viewing && (
        <OrderSummaryModal
          orderNo={viewing}
          onClose={() => setViewing(null)}
          onEdit={
            onOpenOrder
              ? (no) => {
                  setViewing(null);
                  onOpenOrder(no);
                }
              : undefined
          }
          onCancel={() => {
            setViewing(null);
            loadOpen();
          }}
          onDeliveryDateChanged={() => loadOpen()}
        />
      )}
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm border-b-2 -mb-px ${
        active ? "border-blue-600 text-blue-700 font-semibold" : "border-transparent text-gray-600 hover:text-gray-900"
      }`}
    >
      {children}
    </button>
  );
}

function Count({ n, warn }: { n: string; warn: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-1.5 text-[10px] font-semibold ${
        warn ? "bg-red-600 text-white" : "bg-gray-200 text-gray-700"
      }`}
    >
      {n}
    </span>
  );
}

function DiffFilterButtons({ value, onChange }: { value: DiffFilter; onChange: (v: DiffFilter) => void }) {
  return (
    <span className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
      {(
        [
          ["all", "All"],
          ["over", "Overcharged"],
          ["under", "Undercharged"],
        ] as [DiffFilter, string][]
      ).map(([v, label]) => (
        <button
          key={v}
          className={`px-2 py-0.5 ${value === v ? "bg-blue-600 text-white" : "bg-white text-gray-700"}`}
          onClick={() => onChange(v)}
        >
          {label}
        </button>
      ))}
    </span>
  );
}

function byDiff<L extends AlertLineLike>(lines: L[], f: DiffFilter): L[] {
  if (f === "over") return lines.filter((l) => (l.line_difference ?? 0) > 0);
  if (f === "under") return lines.filter((l) => (l.line_difference ?? 0) < 0);
  return lines;
}

function Empty({ loading, text }: { loading: boolean; text: string }) {
  return <div className="h-24 flex items-center justify-center text-sm text-gray-500">{loading ? "Loading…" : text}</div>;
}

// -- Open orders --------------------------------------------------------------

function OpenOrdersTab({
  lines,
  loading,
  onView,
}: {
  lines: Line[] | null;
  loading: boolean;
  onView: (orderNum: string) => void;
}) {
  const [filter, setFilter] = useState<DiffFilter>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const orders = useMemo(() => groupAlertLines(byDiff(lines ?? [], filter)), [lines, filter]);
  return (
    <>
      <div className="flex items-center gap-3 text-xs text-gray-600">
        <DiffFilterButtons value={filter} onChange={setFilter} />
        <span>
          Unprocessed orders not on the right price for their delivery date (price batch or deal). Fix them in the order.
        </span>
      </div>
      <div className="border border-gray-200 rounded overflow-auto">
        {orders.length === 0 ? (
          <Empty loading={loading || lines == null} text="No open orders on a wrong price." />
        ) : (
          <AlertOrdersTable
            orders={orders}
            expanded={expanded}
            onToggleExpand={(k) => setExpanded((p) => toggle(p, k))}
            onView={onView}
            compareLabel="Expected (Incl)"
            alert
          />
        )}
      </div>
    </>
  );
}

function toggle<T>(set: Set<T>, v: T): Set<T> {
  const n = new Set(set);
  if (n.has(v)) n.delete(v);
  else n.add(v);
  return n;
}

// -- Invoiced -----------------------------------------------------------------

function InvoicedTab({
  lines,
  loading,
  days,
  setDays,
  showClosed,
  setShowClosed,
  onView,
  onChanged,
  onError,
}: {
  lines: Line[] | null;
  loading: boolean;
  days: number;
  setDays: (d: number) => void;
  showClosed: boolean;
  setShowClosed: (v: boolean) => void;
  onView: (orderNum: string) => void;
  onChanged: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [filter, setFilter] = useState<DiffFilter>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [closing, setClosing] = useState<{ order: AlertOrder<Line>; status: "CREDITED" | "CLOSED" } | null>(null);
  const orders = useMemo(() => groupAlertLines(byDiff(lines ?? [], filter)), [lines, filter]);

  // Lines the action applies to: the ticked ones of that invoice, or all its open lines.
  function targetLines(o: AlertOrder<Line>): Line[] {
    const openLines = o.lines.filter((l) => !l.status);
    const ticked = openLines.filter((l) => selected.has(l.line_id));
    return ticked.length > 0 ? ticked : openLines;
  }

  async function reopen(o: AlertOrder<Line>) {
    try {
      const ids = o.lines.filter((l) => l.status).map((l) => l.line_id);
      const r = await api.reopenAlertLines(ids);
      onChanged(`${r.reopened} line${r.reopened === 1 ? "" : "s"} re-opened.`);
    } catch (e) {
      onError(extractErrorMsg(e, "Could not re-open the lines"));
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
        <DiffFilterButtons value={filter} onChange={setFilter} />
        <label className="inline-flex items-center gap-1">
          Delivered in the last
          <select className="input text-xs py-0.5" style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[30, 60, 90, 180, 365].map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />
          Show credited / closed
        </label>
        <span>Overcharged needs a credit note. Tick lines to act on some of an invoice only.</span>
      </div>
      <div className="border border-gray-200 rounded overflow-auto">
        {orders.length === 0 ? (
          <Empty loading={loading || lines == null} text="No invoices at a wrong price." />
        ) : (
          <AlertOrdersTable
            orders={orders}
            expanded={expanded}
            onToggleExpand={(k) => setExpanded((p) => toggle(p, k))}
            onView={onView}
            compareLabel="Expected (Incl)"
            alert
            showInvoice
            renderLines={(o) => (
              <AlertLinesTable
                lines={o.lines}
                compareLabel="Expected (Incl)"
                alert
                selectable={(l) => !l.status}
                selected={selected}
                onToggle={(id) => setSelected((p) => toggle(p, id))}
              />
            )}
            renderActions={(o) => {
              const openLines = o.lines.filter((l) => !l.status);
              if (openLines.length === 0)
                return (
                  <button className="text-xs text-gray-600 underline" onClick={() => reopen(o)}>
                    Re-open
                  </button>
                );
              const over = openLines.some((l) => l.line_difference > 0);
              return (
                <>
                  {over && (
                    <button
                      className="btn btn-secondary py-0.5 text-xs"
                      onClick={() => setClosing({ order: o, status: "CREDITED" })}
                    >
                      Mark credited
                    </button>
                  )}
                  <button
                    className="btn btn-secondary py-0.5 text-xs ml-1"
                    onClick={() => setClosing({ order: o, status: "CLOSED" })}
                  >
                    Close
                  </button>
                </>
              );
            }}
          />
        )}
      </div>
      {closing && (
        <CloseDialog
          order={closing.order}
          status={closing.status}
          lines={targetLines(closing.order)}
          onClose={() => setClosing(null)}
          onDone={(msg) => {
            setClosing(null);
            setSelected(new Set());
            onChanged(msg);
          }}
          onError={onError}
        />
      )}
    </>
  );
}

function CloseDialog({
  order,
  status,
  lines,
  onClose,
  onDone,
  onError,
}: {
  order: AlertOrder<Line>;
  status: "CREDITED" | "CLOSED";
  lines: Line[];
  onClose: () => void;
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const total = Math.round(lines.reduce((s, l) => s + l.line_difference, 0) * 100) / 100;
  const credited = status === "CREDITED";

  async function save() {
    setBusy(true);
    try {
      const r = await api.closeAlertLines({
        order_ids: [order.order_id!],
        line_ids: lines.map((l) => l.line_id),
        status,
        credit_note_no: credited ? value.trim() : null,
        note: credited ? null : value.trim(),
      });
      onDone(`${order.invoice_num}: ${r.closed} line${r.closed === 1 ? "" : "s"} ${credited ? "marked credited" : "closed"}.`);
    } catch (e) {
      onError(extractErrorMsg(e, "Could not save"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 460, maxWidth: 560 }}>
        <div className="modal-header">
          <h2 className="modal-title">
            {credited ? "Mark credited" : "Close"} · {order.invoice_num}
          </h2>
        </div>
        <p className="text-xs text-gray-600 mb-2">
          {lines.length} line{lines.length === 1 ? "" : "s"} · {order.account} {order.customer} · difference{" "}
          <b className={total > 0 ? "text-red-700" : "text-amber-700"}>
            {total > 0 ? "+" : ""}
            {fmtNumber(total)}
          </b>
        </p>
        <label className="flex flex-col gap-1 text-xs font-semibold text-gray-600">
          {credited ? "Credit note number" : "Reason"}
          <input
            className="input"
            autoFocus
            value={value}
            maxLength={credited ? 50 : 400}
            placeholder={credited ? "e.g. 01.HOFCRN001234" : "e.g. customer accepted, debit note raised"}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !value.trim()} onClick={save}>
            {busy ? "Saving…" : credited ? "Mark credited" : "Close lines"}
          </button>
        </div>
      </div>
    </div>
  );
}

// -- Warehouse prices -------------------------------------------------------------

const FIX_LABELS: Record<WarehouseFixChoice, string> = {
  MAK: "Use the 01.HOF_MAK price",
  POL: "Use the 01.HOF_POL price",
  HIGHER: "Use the higher price",
  LOWER: "Use the lower price",
};

/** Search: every word typed must match. A word matches a code from its
 *  start ("15" finds 150, 152 — not 015), a price list or group from the
 *  start of any of its words, or anywhere in the description. */
function matchesSearch(r: WarehousePriceDiff, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const wordStarts = (text: string, w: string) => text.toLowerCase().split(/[\s\-/()]+/).some((t) => t.startsWith(w));
  return words.every(
    (w) =>
      r.stock_code.toLowerCase().startsWith(w) ||
      wordStarts(r.price_list, w) ||
      wordStarts(r.item_group ?? "", w) ||
      r.description.toLowerCase().includes(w),
  );
}

function WarehouseTab({
  rows,
  loading,
  onRefresh,
  onOpenBatch,
  onCreated,
  onError,
}: {
  rows: WarehousePriceDiff[] | null;
  loading: boolean;
  onRefresh: () => void;
  onOpenBatch: (id: number) => void;
  onCreated: (batchIds: number[]) => void;
  onError: (msg: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [list, setList] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const k = (r: WarehousePriceDiff) => `${r.price_list_id}:${r.stock_id}`;
  const q = search.trim();
  const lists = [...new Set((rows ?? []).map((r) => r.price_list))].sort();
  const shown = (rows ?? []).filter((r) => (!list || r.price_list === list) && (!q || matchesSearch(r, q)));
  const pickable = shown.filter((r) => r.pending_batch_id == null);
  const allPicked = pickable.length > 0 && pickable.every((r) => selected.has(k(r)));
  const picked = (rows ?? []).filter((r) => selected.has(k(r)));

  async function fix() {
    // Which price to use is chosen in the confirmation (2026-12-03).
    const choice = { use: "MAK" as WarehouseFixChoice };
    const lists = new Set(picked.map((p) => p.price_list_id)).size;
    const ok = await confirmDialog({
      title: "Fix These Prices in a Price Batch?",
      message: <UsePicker count={picked.length} lists={lists} onChange={(u) => (choice.use = u)} />,
      confirmLabel: "Fix in a price batch",
    });
    if (!ok) return;
    const use = choice.use;
    setBusy(true);
    try {
      const r = await api.fixWarehousePriceDiffs(
        picked.map((p) => ({ price_list_id: p.price_list_id, stock_id: p.stock_id })),
        use,
      );
      setSelected(new Set());
      onCreated(r.batch_ids);
    } catch (e) {
      onError(extractErrorMsg(e, "Could not create the batch"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
        <input
          className="input"
          style={{ width: 220 }}
          placeholder="Search code / description / list…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select className="input text-xs py-0.5" style={{ width: "auto" }} value={list} onChange={(e) => setList(e.target.value)}>
          <option value="">All price lists</option>
          {lists.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <span>
          {shown.length} of {rows?.length ?? 0} · same price list and item, different price in 01.HOF_MAK and 01.HOF_POL.
        </span>
        <span className="ml-auto">{picked.length} ticked</span>
        <button className="btn btn-primary py-1" disabled={busy || picked.length === 0} onClick={fix}>
          {busy ? "Creating…" : "Fix in a price batch"}
        </button>
        <button className="btn btn-secondary py-1" onClick={onRefresh} disabled={loading}>
          <RefreshCw className="w-4 h-4" /> {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      <div className="border border-gray-200 rounded overflow-auto">
        {shown.length === 0 ? (
          <Empty loading={loading || rows == null} text={rows?.length ? "Nothing matches the search." : "01.HOF_MAK and 01.HOF_POL prices are the same everywhere."} />
        ) : (
          <table className="w-full text-xs border-collapse">
            <thead className="bg-gray-100 sticky top-0 z-10">
              <tr className="text-gray-700 border-b border-gray-300 text-left">
                <th className="px-2 py-1.5 w-6">
                  <input
                    type="checkbox"
                    checked={allPicked}
                    onChange={() =>
                      setSelected(allPicked ? new Set() : new Set([...selected, ...pickable.map(k)]))
                    }
                  />
                </th>
                <th className="px-3 py-1.5">Price List</th>
                <th className="px-3 py-1.5">Code</th>
                <th className="px-3 py-1.5">Description</th>
                <th className="px-3 py-1.5">Group</th>
                <th className="px-3 py-1.5 text-right">Pack</th>
                <th className="px-3 py-1.5 text-right">01.HOF_MAK (Incl)</th>
                <th className="px-3 py-1.5 text-right">01.HOF_POL (Incl)</th>
                <th className="px-3 py-1.5 text-right">01.HOF_POL − 01.HOF_MAK</th>
                <th className="px-3 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={k(r)} className="border-b border-gray-100 hover:bg-blue-50">
                  <td className="px-2 py-1">
                    {r.pending_batch_id == null && (
                      <input type="checkbox" checked={selected.has(k(r))} onChange={() => setSelected((p) => toggle(p, k(r)))} />
                    )}
                  </td>
                  <td className="px-3 py-1 whitespace-nowrap">{r.price_list}</td>
                  <td className="px-3 py-1 font-mono">{r.stock_code}</td>
                  <td className="px-3 py-1 whitespace-nowrap">{r.description}</td>
                  <td className="px-3 py-1 text-gray-600">{r.item_group}</td>
                  <td className="px-3 py-1 text-right">{fmtNumber(r.pack_size).replace(/[.,]00$/, "")}</td>
                  <td className={`px-3 py-1 text-right font-mono ${r.mak_incl === 0 ? "text-red-700 font-semibold" : ""}`}>
                    {fmtPrice(r.mak_incl)}
                    {r.mak_also != null && (
                      <span
                        className="ml-1 text-[10px] text-amber-700 font-sans"
                        title="This warehouse has duplicate price rows for this item, with this price too. The newest row's price is shown."
                      >
                        also {fmtPrice(r.mak_also)}
                      </span>
                    )}
                  </td>
                  <td className={`px-3 py-1 text-right font-mono ${r.pol_incl === 0 ? "text-red-700 font-semibold" : ""}`}>
                    {fmtPrice(r.pol_incl)}
                    {r.pol_also != null && (
                      <span
                        className="ml-1 text-[10px] text-amber-700 font-sans"
                        title="This warehouse has duplicate price rows for this item, with this price too. The newest row's price is shown."
                      >
                        also {fmtPrice(r.pol_also)}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-1 text-right font-mono">
                    {r.difference > 0 ? "+" : ""}
                    {fmtPrice(r.difference)}
                  </td>
                  <td className="px-3 py-1 whitespace-nowrap">
                    {r.pending_batch_id != null && (
                      <button className="text-blue-600 underline" onClick={() => onOpenBatch(r.pending_batch_id!)}>
                        fix in batch #{r.pending_batch_id}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

/** Warehouse Prices: which price both warehouses get, chosen in the
 *  confirmation. */
function UsePicker({ count, lists, onChange }: { count: number; lists: number; onChange: (u: WarehouseFixChoice) => void }) {
  const [use, setUse] = useState<WarehouseFixChoice>("MAK");
  const batches = Math.ceil(lists / 8);
  return (
    <div className="text-left space-y-2">
      <select
        className="input text-xs py-1 w-full"
        value={use}
        onChange={(e) => {
          const u = e.target.value as WarehouseFixChoice;
          setUse(u);
          onChange(u);
        }}
      >
        {(Object.keys(FIX_LABELS) as WarehouseFixChoice[]).map((u) => (
          <option key={u} value={u}>
            {FIX_LABELS[u]}
          </option>
        ))}
      </select>
      <p>
        {count} price{count === 1 ? "" : "s"}: both warehouses get {FIX_LABELS[use].replace(/^Use /, "")}.{" "}
        {batches > 1 ? `${batches} draft price batches are` : "A draft price batch is"} created, effective today. Nothing
        changes until it's approved.
      </p>
    </div>
  );
}
