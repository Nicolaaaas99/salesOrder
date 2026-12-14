import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw, X } from "lucide-react";
import { Toast } from "./Toast";
import { api } from "../api/client";
import type {
  IntendedWhseDiff,
  ItemWhseCheck,
  ItemWhseRemoval,
  PriceAlertLine,
  WarehouseFixChoice,
  WarehousePriceDiff,
} from "../api/types";
import { useAuth } from "../context/AuthContext";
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

const toLine = (l: PriceAlertLine): Line => ({ ...l, compare: l.expected, compare_excl: l.expected_excl });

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
  const [closing, setClosing] = useState<{ order: AlertOrder<Line>; status: "CREDITED" | "CLOSED" } | null>(null);
  const orders = useMemo(() => groupAlertLines(byDiff(lines ?? [], filter)), [lines, filter]);

  // The action applies to the whole invoice: one credit note covers all its
  // lines (2026-12-12, no ticking lines).
  function targetLines(o: AlertOrder<Line>): Line[] {
    return o.lines.filter((l) => !l.status);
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
        <span>Overcharged needs a credit note (one per invoice).</span>
      </div>
      {orders.length === 0 ? (
        <div className="border border-gray-200 rounded">
          <Empty loading={loading || lines == null} text="No invoices at a wrong price." />
        </div>
      ) : (
        <CorpCustomerInvoices
          orders={orders}
          renderTable={(custOrders) => (
          <AlertOrdersTable
            orders={custOrders}
            expanded={expanded}
            onToggleExpand={(k) => setExpanded((p) => toggle(p, k))}
            onView={onView}
            compareLabel="Expected (Incl)"
            alert
            showInvoice
            hideCustomer
            renderLines={(o) => (
              <AlertLinesTable
                lines={o.lines}
                compareLabel="Expected (Incl)"
                alert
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
                      title="The whole invoice: one credit note for all its lines"
                      onClick={() => setClosing({ order: o, status: "CREDITED" })}
                    >
                      Mark credited
                    </button>
                  )}
                  <button
                    className="btn btn-secondary py-0.5 text-xs ml-1"
                    title="The whole invoice"
                    onClick={() => setClosing({ order: o, status: "CLOSED" })}
                  >
                    Close
                  </button>
                </>
              );
            }}
          />
          )}
        />
      )}
      {closing && (
        <CloseDialog
          order={closing.order}
          status={closing.status}
          lines={targetLines(closing.order)}
          onClose={() => setClosing(null)}
          onDone={(msg) => {
            setClosing(null);
            onChanged(msg);
          }}
          onError={onError}
        />
      )}
    </>
  );
}

type OverUnder = { over: number; under: number; invoices: number };

/** Open lines only (not credited / closed): what still needs action. */
function overUnder(orders: AlertOrder<Line>[]): OverUnder {
  let over = 0;
  let under = 0;
  for (const o of orders)
    for (const l of o.lines) {
      if (l.status) continue;
      const d = l.line_difference ?? 0;
      if (d > 0) over += d;
      else under += d;
    }
  return { over: Math.round(over * 100) / 100, under: Math.round(under * 100) / 100, invoices: orders.length };
}

/** Grouped and sorted: most overcharged first (that needs a credit note), then by name. */
function branches(orders: AlertOrder<Line>[], key: (o: AlertOrder<Line>) => string) {
  const m = new Map<string, AlertOrder<Line>[]>();
  for (const o of orders) {
    const k = key(o);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(o);
  }
  return [...m.entries()]
    .map(([k, v]) => ({ k, v, t: overUnder(v) }))
    .sort((a, b) => b.t.over - a.t.over || a.t.under - b.t.under || a.k.localeCompare(b.k));
}

function OverUnderText({ t }: { t: OverUnder }) {
  return (
    <span className="text-gray-500 whitespace-nowrap">
      {t.invoices} invoice{t.invoices === 1 ? "" : "s"}
      {t.over !== 0 && <span className="ml-2 text-red-700">overcharged {fmtNumber(t.over)}</span>}
      {t.under !== 0 && <span className="ml-2 text-amber-700">undercharged {fmtNumber(-t.under)}</span>}
    </span>
  );
}

/** Invoiced (2026-12-14): Corp Group -> Customer -> invoices, like PO vs Our
 *  Prices. Everything starts collapsed; the headers show what's still open. */
function CorpCustomerInvoices({
  orders,
  renderTable,
}: {
  orders: AlertOrder<Line>[];
  renderTable: (orders: AlertOrder<Line>[]) => React.ReactNode;
}) {
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [openCustomers, setOpenCustomers] = useState<Set<string>>(new Set());
  const groups = branches(orders, (o) => o.lines[0]?.corp_group || "Non Corporate");
  const all = overUnder(orders);
  const caret = (open: boolean) => <span className="inline-block w-3 text-gray-500">{open ? "▾" : "▸"}</span>;
  return (
    <div className="text-xs">
      <div className="mb-2 flex items-center gap-2 text-gray-700">
        <span className="font-semibold">
          {groups.length} group{groups.length === 1 ? "" : "s"}, {new Set(orders.map((o) => o.account)).size} customers
        </span>
        <OverUnderText t={all} />
      </div>
      {groups.map(({ k: group, v: groupOrders, t }) => {
        const gOpen = openGroups.has(group);
        const customers = branches(groupOrders, (o) => o.account);
        return (
          <div key={group} className="border border-gray-200 rounded mb-2">
            <button
              className="w-full flex items-center gap-2 px-2 py-2 bg-gray-50 hover:bg-gray-100 text-left"
              onClick={() => setOpenGroups((s) => toggle(s, group))}
            >
              {caret(gOpen)}
              <span className="font-semibold text-sm">{group}</span>
              <span className="text-gray-500">
                {customers.length} customer{customers.length === 1 ? "" : "s"},
              </span>
              <OverUnderText t={t} />
            </button>
            {gOpen &&
              customers.map(({ k: account, v: custOrders, t: ct }) => {
                const cKey = `${group}|${account}`;
                const cOpen = openCustomers.has(cKey);
                return (
                  <div key={cKey} className="border-t border-gray-200">
                    <button
                      className="w-full flex items-center gap-2 pl-6 pr-2 py-1.5 hover:bg-gray-50 text-left"
                      onClick={() => setOpenCustomers((s) => toggle(s, cKey))}
                    >
                      {caret(cOpen)}
                      <span className="font-mono font-semibold">{account}</span>
                      <span className="text-gray-700 truncate">{custOrders[0].customer}</span>
                      <OverUnderText t={ct} />
                    </button>
                    {cOpen && <div className="pb-2 pl-12 pr-2">{renderTable(custOrders)}</div>}
                  </div>
                );
              })}
          </div>
        );
      })}
    </div>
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
            placeholder={credited ? "e.g. 01.HOFCRN001234" : "e.g. undercharged, not recovering it / price agreed with the buyer"}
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

/** "MAK" = the main pricing warehouse, "POL" = the other one (2026-12-12:
 *  the codes come from the rows, i.e. the setting). */
const fixLabels = (main: string, other: string): Record<WarehouseFixChoice, string> => ({
  MAK: `Use the ${main} price`,
  POL: `Use the ${other} price`,
  HIGHER: "Use the higher price",
  LOWER: "Use the lower price",
});

/** One item to take a warehouse off: its code and the two warehouses it can lose. */
type RemoveTarget = {
  stock_id: number;
  stock_code: string;
  description: string;
  options: { id: number; code: string }[];
};

/** "Remove Warehouse From Item" (2026-12-14): pick, per item, the warehouse
 *  it isn't sold from. Each pick is checked on the server (prices that go,
 *  and why it can't: stock, open documents, ...); removing needs a reason
 *  and does all the items or none. Writes to Evolution as its own "remove
 *  warehouse" does: the item's warehouse record and its prices there. */
function RemoveWhseModal({
  targets,
  onClose,
  onDone,
}: {
  targets: RemoveTarget[];
  onClose: () => void;
  onDone: (n: number) => void;
}) {
  // Default: the other (non-main) warehouse, the usual one to drop.
  const [pick, setPick] = useState<Record<number, number>>(() =>
    Object.fromEntries(targets.map((t) => [t.stock_id, t.options[t.options.length - 1].id])),
  );
  const [checks, setChecks] = useState<Record<number, ItemWhseCheck> | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = useMemo(() => targets.map((t) => ({ stock_id: t.stock_id, whse_id: pick[t.stock_id] })), [targets, pick]);

  useEffect(() => {
    let live = true;
    setChecks(null);
    api
      .checkItemWarehouses(items)
      .then((r) => live && setChecks(Object.fromEntries(r.map((c) => [c.stock_id, c]))))
      .catch((e) => live && setError(extractErrorMsg(e, "Could not check the items")));
    return () => {
      live = false;
    };
  }, [items]);

  const blocked = checks ? Object.values(checks).filter((c) => c.blockers.length).length : 0;
  const priceRows = checks ? Object.values(checks).reduce((s, c) => s + c.price_rows, 0) : 0;

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.removeItemWarehouses(items, reason.trim());
      onDone(r.removed.length);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not remove the warehouses"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 560, maxWidth: 720 }}>
        <div className="modal-header">
          <h2 className="modal-title">Remove Warehouse From Item</h2>
        </div>
        <p className="text-left text-xs text-gray-600 mb-2">
          Unlinks the warehouse from the item in Evolution and deletes its prices there. A copy is kept.
        </p>
        <div className="max-h-[45vh] overflow-auto rounded border border-gray-200 text-left">
          <table className="w-full table-fixed text-xs border-collapse">
            <colgroup>
              <col style={{ width: 64 }} />
              <col />
              <col style={{ width: 130 }} />
              <col style={{ width: 200 }} />
            </colgroup>
            <thead className="bg-gray-50 text-left text-gray-600 sticky top-0">
              <tr className="border-b border-gray-200">
                <th className="px-2 py-1">Code</th>
                <th className="px-2 py-1">Description</th>
                <th className="px-2 py-1">Remove</th>
                <th className="px-2 py-1">Result</th>
              </tr>
            </thead>
            <tbody>
              {targets.map((t) => {
                const c = checks?.[t.stock_id];
                return (
                  <tr key={t.stock_id} className="border-b border-gray-100 align-middle">
                    <td className="px-2 py-1 font-mono">{t.stock_code}</td>
                    <td className="px-2 py-1 truncate" title={t.description}>
                      {t.description}
                    </td>
                    <td className="px-2 py-1">
                      <select
                        className="input text-xs py-0.5"
                        style={{ width: "100%" }}
                        value={pick[t.stock_id]}
                        onChange={(e) => setPick((p) => ({ ...p, [t.stock_id]: Number(e.target.value) }))}
                      >
                        {t.options.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.code}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1">
                      {c == null ? (
                        <span className="text-gray-400">Checking…</span>
                      ) : c.blockers.length ? (
                        <span className="text-red-700">Can't: {c.blockers.join("; ")}</span>
                      ) : (
                        <span className="text-gray-700">
                          {c.price_rows} price{c.price_rows === 1 ? "" : "s"} deleted
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <label className="mt-3 flex flex-col gap-1 text-left text-xs font-semibold text-gray-600">
          Reason
          <textarea
            className="input text-xs font-normal"
            rows={2}
            maxLength={400}
            value={reason}
            placeholder="e.g. only sold out of Makhado"
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        {error && <p className="mt-2 text-xs text-red-700">{error}</p>}
        <div className="flex items-center justify-end gap-2 mt-4">
          {blocked > 0 && (
            <span className="mr-auto text-xs text-red-700">
              {blocked} item{blocked === 1 ? "" : "s"} can't be removed: change the warehouse or untick {blocked === 1 ? "it" : "them"}.
            </span>
          )}
          <button className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-danger"
            disabled={busy || checks == null || blocked > 0 || !reason.trim()}
            onClick={remove}
            title="Deletes the item's link to the warehouse and its prices there in Evolution"
          >
            {busy ? "Removing…" : `Remove From ${targets.length} Item${targets.length === 1 ? "" : "s"}${checks ? ` (${priceRows} prices)` : ""}`}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Warehouses removed from items (history, newest first). */
function RemovedPanel({ rows }: { rows: ItemWhseRemoval[] | null }) {
  return (
    <div className="rounded border border-gray-200 bg-white">
      <div className="border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs font-semibold text-gray-700">
        Warehouses Removed From Items {rows ? `(${rows.length})` : ""}
      </div>
      {rows == null ? (
        <div className="px-3 py-3 text-xs text-gray-500">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="px-3 py-3 text-xs text-gray-500">None removed.</div>
      ) : (
        <table className="w-full text-xs border-collapse">
          <thead className="text-left text-gray-600">
            <tr className="border-b border-gray-200">
              <th className="px-3 py-1">Code</th>
              <th className="px-3 py-1">Warehouse</th>
              <th className="px-3 py-1 text-right">Prices Deleted</th>
              <th className="px-3 py-1">Why</th>
              <th className="px-3 py-1">By</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-gray-100">
                <td className="px-3 py-1 font-mono">{r.stock_code}</td>
                <td className="px-3 py-1">{r.whse}</td>
                <td className="px-3 py-1 text-right">
                  {r.price_rows} ({r.price_lists} list{r.price_lists === 1 ? "" : "s"})
                </td>
                <td className="px-3 py-1">{r.reason}</td>
                <td className="px-3 py-1 whitespace-nowrap text-gray-600">
                  {r.by}
                  {r.at ? ` · ${r.at.slice(0, 10)}` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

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
  const [showIntended, setShowIntended] = useState(false);
  const [intended, setIntended] = useState<IntendedWhseDiff[] | null>(null);
  const [removing, setRemoving] = useState<RemoveTarget[] | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);
  const [removed, setRemoved] = useState<ItemWhseRemoval[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { can } = useAuth();
  const canApprove = can("pricing.approve");
  const k = (r: WarehousePriceDiff) => `${r.price_list_id}:${r.stock_id}:${r.other_whse_id ?? ""}`;
  // Warehouse names from the rows (the setting); today 01.HOF_MAK / 01.HOF_POL.
  const mainCode = rows?.[0]?.main_whse ?? "01.HOF_MAK";
  const otherCodes = [...new Set((rows ?? []).map((r) => r.other_whse ?? "01.HOF_POL"))];
  const otherCode = otherCodes.length === 1 ? otherCodes[0] : otherCodes.length ? "Other Warehouse" : "01.HOF_POL";
  const loadIntended = useCallback(
    () => api.listIntendedWhseDiffs().then(setIntended).catch((e) => onError(extractErrorMsg(e, "Could not load"))),
    [onError],
  );
  useEffect(() => {
    if (showIntended) loadIntended();
  }, [showIntended, loadIntended]);
  const loadRemoved = useCallback(
    () => api.listRemovedItemWarehouses().then(setRemoved).catch((e) => onError(extractErrorMsg(e, "Could not load"))),
    [onError],
  );
  useEffect(() => {
    if (showRemoved) loadRemoved();
  }, [showRemoved, loadRemoved]);

  /** The ticked rows' items (once each), with the two warehouses each can lose. */
  function openRemove() {
    const byItem = new Map<number, RemoveTarget>();
    for (const p of picked) {
      if (byItem.has(p.stock_id)) continue;
      const options = [
        { id: p.main_whse_id ?? 49, code: p.main_whse ?? mainCode },
        { id: p.other_whse_id ?? 48, code: p.other_whse ?? otherCode },
      ];
      byItem.set(p.stock_id, { stock_id: p.stock_id, stock_code: p.stock_code, description: p.description, options });
    }
    setRemoving([...byItem.values()]);
  }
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
      message: (
        <UsePicker count={picked.length} lists={lists} labels={fixLabels(mainCode, otherCode)} onChange={(u) => (choice.use = u)} />
      ),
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

  /** "The difference is intended" (2026-12-12): a reason, then the alert stays
   *  quiet until either price changes. Approvers only. */
  async function markIntended() {
    const box = { reason: "" };
    const ok = await confirmDialog({
      title: "Is This Difference Intended?",
      message: (
        <div className="space-y-2 text-left">
          <p>
            {picked.length} price{picked.length === 1 ? "" : "s"} stay different. The alert is hidden until either warehouse's
            price changes; the list of intended differences shows them and can undo it.
          </p>
          <textarea
            className="input w-full text-xs"
            rows={3}
            maxLength={400}
            placeholder="Why (e.g. POL includes the delivery to Polokwane)"
            autoFocus
            onChange={(e) => (box.reason = e.target.value)}
          />
        </div>
      ),
      confirmLabel: "Mark as intended",
    });
    if (!ok) return;
    if (!box.reason.trim()) {
      onError("Say why the difference is intended.");
      return;
    }
    setBusy(true);
    try {
      await api.markWhseDiffsIntended(
        picked.map((p) => ({ price_list_id: p.price_list_id, stock_id: p.stock_id, other_whse_id: p.other_whse_id })),
        box.reason.trim(),
      );
      setSelected(new Set());
      onRefresh();
      if (showIntended) loadIntended();
    } catch (e) {
      onError(extractErrorMsg(e, "Could not save"));
    } finally {
      setBusy(false);
    }
  }

  async function undoIntended(id: number) {
    try {
      await api.undoWhseDiffIntended(id);
      loadIntended();
      onRefresh();
    } catch (e) {
      onError(extractErrorMsg(e, "Could not undo"));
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
          {shown.length} of {rows?.length ?? 0} · same price list and item, different price in {mainCode} and{" "}
          {otherCodes.length > 1 ? "another pricing warehouse" : otherCode}.
        </span>
        <button
          className={`rounded border px-2 py-0.5 ${showIntended ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300 bg-white"}`}
          onClick={() => setShowIntended((v) => !v)}
          title="Differences marked as intended: hidden from the list while their prices stay the same"
        >
          Intended{intended ? ` (${intended.length})` : ""}
        </button>
        <button
          className={`rounded border px-2 py-0.5 ${showRemoved ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300 bg-white"}`}
          onClick={() => setShowRemoved((v) => !v)}
          title="Warehouses removed from items here: who, when, why"
        >
          Removed{removed ? ` (${removed.length})` : ""}
        </button>
        <span className="ml-auto">{picked.length} ticked</span>
        {canApprove && (
          <button
            className="btn btn-secondary py-0.5 px-2 text-xs"
            disabled={busy || picked.length === 0}
            onClick={openRemove}
            title="The item is only sold out of one warehouse: remove the other warehouse from the item (and its prices there) in Evolution"
          >
            Remove Warehouse
          </button>
        )}
        {canApprove && (
          <button
            className="btn btn-secondary py-0.5 px-2 text-xs"
            disabled={busy || picked.length === 0}
            onClick={markIntended}
            title="These prices are meant to differ: hide the alert until a price changes (with a reason)"
          >
            Mark Intended
          </button>
        )}
        <button
          className="btn btn-primary py-0.5 px-2 text-xs"
          disabled={busy || picked.length === 0}
          onClick={fix}
          title="A draft price batch that gives both warehouses the same price"
        >
          {busy ? "Creating" : "Fix in Batch"}
        </button>
        <button className="btn btn-secondary py-0.5 px-2 text-xs" onClick={onRefresh} disabled={loading}>
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>
      {showIntended && (
        <IntendedPanel rows={intended} canUndo={canApprove} onUndo={undoIntended} />
      )}
      {showRemoved && <RemovedPanel rows={removed} />}
      {removing && (
        <RemoveWhseModal
          targets={removing}
          onClose={() => setRemoving(null)}
          onDone={(n) => {
            setRemoving(null);
            setSelected(new Set());
            setNotice(`Warehouse removed from ${n} item${n === 1 ? "" : "s"} in Evolution`);
            onRefresh();
            if (showRemoved) loadRemoved();
          }}
        />
      )}
      {notice && <Toast message={notice} onClose={() => setNotice(null)} />}
      <div className="border border-gray-200 rounded overflow-auto">
        {shown.length === 0 ? (
          <Empty
            loading={loading || rows == null}
            text={rows?.length ? "Nothing matches the search." : "The pricing warehouses' prices are the same everywhere (or the differences are intended)."}
          />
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
                <th className="px-3 py-1.5">Category</th>
                <th className="px-3 py-1.5 text-right">Pack</th>
                <th className="px-3 py-1.5 text-right">{mainCode} (Incl)</th>
                <th className="px-3 py-1.5 text-right">{otherCode} (Incl)</th>
                <th className="px-3 py-1.5 text-right">{otherCodes.length > 1 ? "Other" : otherCode} − {mainCode}</th>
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
                    {otherCodes.length > 1 && <span className="mr-1 font-sans text-[10px] text-gray-500">{r.other_whse}</span>}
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
/** Differences marked intended (2026-12-12): who, why, and whether the
 *  prices are still the same (QUIET) or the alert is back. */
function IntendedPanel({
  rows,
  canUndo,
  onUndo,
}: {
  rows: IntendedWhseDiff[] | null;
  canUndo: boolean;
  onUndo: (id: number) => void;
}) {
  const STATE: Record<IntendedWhseDiff["state"], { label: string; cls: string; title: string }> = {
    QUIET: { label: "Hidden", cls: "bg-gray-100 text-gray-700", title: "Prices unchanged: not in the list above" },
    CHANGED: { label: "Price changed", cls: "bg-amber-100 text-amber-800", title: "A price changed since: it's in the list above again" },
    SAME_NOW: { label: "Same now", cls: "bg-emerald-100 text-emerald-800", title: "The warehouses have the same price now" },
  };
  return (
    <div className="rounded border border-gray-200 bg-white">
      <div className="border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs font-semibold text-gray-700">
        Intended Differences {rows ? `(${rows.length})` : ""}
      </div>
      {rows == null ? (
        <div className="px-3 py-3 text-xs text-gray-500">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="px-3 py-3 text-xs text-gray-500">None marked.</div>
      ) : (
        <table className="w-full text-xs border-collapse">
          <thead className="text-left text-gray-600">
            <tr className="border-b border-gray-200">
              <th className="px-3 py-1">Price List</th>
              <th className="px-3 py-1">Code</th>
              <th className="px-3 py-1 text-right">Prices Then</th>
              <th className="px-3 py-1 text-right">Prices Now</th>
              <th className="px-3 py-1">Why</th>
              <th className="px-3 py-1">By</th>
              <th className="px-3 py-1">State</th>
              <th className="px-3 py-1"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-gray-100">
                <td className="px-3 py-1 whitespace-nowrap">{r.price_list}</td>
                <td className="px-3 py-1 font-mono">{r.stock_code}</td>
                <td className="px-3 py-1 text-right font-mono whitespace-nowrap" title={`${r.main_whse} / ${r.other_whse}`}>
                  {fmtPrice(r.main_incl)} / {fmtPrice(r.other_incl)}
                </td>
                <td className="px-3 py-1 text-right font-mono whitespace-nowrap">
                  {r.now_main_incl != null ? `${fmtPrice(r.now_main_incl)} / ${fmtPrice(r.now_other_incl ?? 0)}` : "same"}
                </td>
                <td className="px-3 py-1">{r.reason}</td>
                <td className="px-3 py-1 whitespace-nowrap text-gray-600">
                  {r.by}
                  {r.at ? ` · ${r.at.slice(0, 10)}` : ""}
                </td>
                <td className="px-3 py-1">
                  <span className={`rounded px-1.5 ${STATE[r.state].cls}`} title={STATE[r.state].title}>
                    {STATE[r.state].label}
                  </span>
                </td>
                <td className="px-3 py-1 text-right">
                  {canUndo && (
                    <button className="text-blue-600 hover:underline" onClick={() => onUndo(r.id)} title="Show the alert again">
                      Undo
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function UsePicker({
  count,
  lists,
  labels,
  onChange,
}: {
  count: number;
  lists: number;
  labels: Record<WarehouseFixChoice, string>;
  onChange: (u: WarehouseFixChoice) => void;
}) {
  const FIX_LABELS = labels;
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
