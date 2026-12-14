import { DEAL_STYLE } from "../utils/dealStyle";
import { Fragment, useEffect, useState } from "react";
import { FileText, RefreshCw } from "lucide-react";
import { api } from "../api/client";
import { confirmDialog } from "./ConfirmDialog";
import { MenuPopover } from "./PriceBatchEditor";
import { Toast } from "./Toast";
import type {
  BrokenPriceRow,
  ImportReviewSummary,
  PoDiffLine,
  PoDiffPo,
} from "../api/types";
import { useAuth } from "../context/AuthContext";
import { extractErrorMsg, fmtCurrency, fmtNumber, fmtQty } from "../utils/format";
import { fmtPrice } from "../utils/price";
import { SOURCE_DOC_BTN } from "../utils/styles";

/**
 * Price Review (Pricing → Price review): orders for review — imported POs
 * an agent handed to a supervisor because a PO price is too far from ours.
 * Supervisors see all and open them to set prices / create / reject; agents
 * see their own.
 *
 * Also exported for Price Alerts (Pricing → Price alerts, supervisors):
 *  - PoDifferencesTab — imported PO lines whose PO price disagreed with
 *    ours, as group → customer → PO. Settled lines are archived.
 *  - BrokenRowsTab — price-list rows whose incl doesn't match excl + VAT.
 *
 * PERFORMANCE: every list loads only when its tab is opened or Refresh is
 * clicked — no timers.
 */

type Props = {
  /** "← Back" to the Pricing tab's landing page. */
  onBack?: () => void;
  onOpenReview: (id: number) => void;
};

export function PriceReviewScreen({ onBack, onOpenReview }: Props) {
  const { can } = useAuth();
  // Every import awaiting review (and act on it): "pricereview.approve".
  const isSupervisor = can("pricereview.approve");

  return (
    <div className="screen">
      <div className="screen-header">
        <div className="screen-header-title">
          {onBack && (
            <button className="btn btn-ghost" onClick={onBack} title="Back to Pricing">
              ← Back
            </button>
          )}
          <h1>Price Review</h1>
        </div>
      </div>
      <ReviewsTab isSupervisor={isSupervisor} onOpenReview={onOpenReview} />
    </div>
  );
}

function useOnDemand<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    load()
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(extractErrorMsg(e, "Could not load")))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, ...deps]);
  return { data, error, loading, refresh: () => setNonce((n) => n + 1) };
}

function Toolbar({
  loading, refresh, children, right,
}: { loading: boolean; refresh: () => void; children?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 p-3">
      {children}
      <span className="flex-1" />
      {right}
      <button className="btn btn-secondary" onClick={refresh} disabled={loading}>
        <RefreshCw className="w-4 h-4" /> {loading ? "Loading…" : "Refresh"}
      </button>
    </div>
  );
}

function fmtWhen(iso: string | null): string {
  return iso ? iso.slice(0, 16).replace("T", " ") : "—";
}

async function openPo(id: number | null) {
  if (id) await api.openImportDocument(id);
}

// ---------------------------------------------------------------------------

function ReviewsTab({
  isSupervisor, onOpenReview,
}: { isSupervisor: boolean; onOpenReview: (id: number) => void }) {
  // Waiting (the landing: only what needs a decision) or History (decided
  // reviews, found by a deliberate search) — 2026-12-14, replaces the status
  // dropdown, as PO vs Our Prices.
  const [view, setView] = useState<"waiting" | "history">("waiting");
  const { data, error, loading, refresh } = useOnDemand(() => api.listImportReviews("PENDING"), []);
  const rows: ImportReviewSummary[] = data ?? [];
  const viewSwitch = (
    <div className="inline-flex overflow-hidden rounded border border-gray-300 text-xs">
      {(
        [
          ["waiting", `Waiting${data ? ` (${rows.length})` : ""}`, "Orders waiting for a supervisor's prices"],
          ["history", "History", "Created or rejected: search by date, customer, PO or person"],
        ] as const
      ).map(([k, label, title]) => (
        <button
          key={k}
          className={`border-r border-gray-300 px-2.5 py-1 last:border-r-0 ${
            view === k ? "bg-blue-600 font-semibold text-white" : "bg-white hover:bg-gray-50"
          }`}
          onClick={() => setView(k)}
          title={title}
        >
          {label}
        </button>
      ))}
    </div>
  );
  if (view === "history") {
    return (
      <div className="flex-1 overflow-auto">
        <div className="p-3">{viewSwitch}</div>
        <ReviewHistory onOpenReview={onOpenReview} />
      </div>
    );
  }
  return (
    <div className="flex-1 overflow-auto">
      <Toolbar loading={loading} refresh={refresh}>
        {viewSwitch}
        <span className="text-xs text-gray-600">
          {isSupervisor
            ? "Open an order to set its prices, then create or reject it."
            : "Orders you submitted for review."}
        </span>
      </Toolbar>
      {error && <div className="px-3 text-sm text-red-700">{error}</div>}
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left">
            <th className="px-2 py-1.5">#</th>
            <th className="px-2 py-1.5">Submitted</th>
            <th className="px-2 py-1.5">By</th>
            <th className="px-2 py-1.5">Customer</th>
            <th className="px-2 py-1.5">PO</th>
            <th className="px-2 py-1.5">Delivery</th>
            <th className="px-2 py-1.5 text-right">PO Total</th>
            <th className="px-2 py-1.5 text-right">Lines</th>
            <th className="px-2 py-1.5">Note</th>
            <th className="px-2 py-1.5">Status</th>
            <th className="px-2 py-1.5" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.id}
              className="border-b border-gray-200 align-top cursor-pointer hover:bg-blue-50"
              onClick={() => onOpenReview(r.id)}
              title="Open this order"
            >
              <td className="px-2 py-1.5">{r.id}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">{fmtWhen(r.submitted_at)}</td>
              <td className="px-2 py-1.5">{r.submitted_by}</td>
              <td className="px-2 py-1.5">
                <span className="font-mono">{r.customer_account}</span> {r.customer_name}
              </td>
              <td className="px-2 py-1.5 font-mono">{r.po_number}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">{r.delivery_date ?? "—"}</td>
              <td className="px-2 py-1.5 text-right">
                {r.po_total_incl != null ? fmtCurrency(r.po_total_incl) : "—"}
              </td>
              <td className="px-2 py-1.5 text-right">{r.review_lines}</td>
              <td className="px-2 py-1.5 max-w-xs">
                {r.submit_note}
                {r.review_note && (
                  <div className="text-gray-600">{r.reviewed_by}: {r.review_note}</div>
                )}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {r.status === "CREATED" ? `Created ${r.order_num}` : r.status === "PENDING" ? "Waiting" : "Rejected"}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap text-right">
                {r.document_id && (
                  <button
                    className={`${SOURCE_DOC_BTN} mr-2`}
                    onClick={(e) => {
                      e.stopPropagation();
                      openPo(r.document_id);
                    }}
                    title="Open the document the order was imported from"
                  >
                    <FileText className="w-3.5 h-3.5" /> Source Document
                  </button>
                )}
                <span className="text-blue-700">
                  {isSupervisor && r.status === "PENDING" ? "Review ›" : "Open ›"}
                </span>
              </td>
            </tr>
          ))}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={11} className="px-2 py-6 text-center text-gray-500">
                Nothing here.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PO price differences: corporate group → customer → PO → lines.
//
// Opening the tab (or Refresh) re-prices the OPEN lines on the server and
// archives the settled ones (fixed / within 5c),
// so only what still needs fixing is loaded. Archived lines load per PO,
// only when one of those filters is opened inside a PO.
// ---------------------------------------------------------------------------

type DiffFilter = "PROBLEM" | "TOLERANCE" | "FIXED" | "DISMISSED" | "CANCELLED" | "ALL";

const DIFF_FILTERS: { key: DiffFilter; label: string; hint: string }[] = [
  { key: "PROBLEM", label: "To fix", hint: "Ours is above the PO, or the PO is more than 5c above ours" },
  { key: "TOLERANCE", label: "Within 5c", hint: "Was already within 5c when imported (charged ours automatically). A difference, not a problem (archived)" },
  { key: "FIXED", label: "Fixed", hint: "Was a problem when imported; ours has since been fixed in Evolution to match the PO or sit up to 5c below it (archived)" },
  { key: "DISMISSED", label: "Dismissed", hint: "A supervisor decided not to fix it, with a reason" },
  { key: "CANCELLED", label: "Cancelled", hint: "Settled by itself: the order was cancelled in Evolution (or no longer exists)" },
  { key: "ALL", label: "All", hint: "Every line of this PO" },
];

const poKey = (p: { customer_account: string; po_number: string; order_num: string }) =>
  `${p.customer_account}|${p.po_number}|${p.order_num}`;

function matchesFilter(l: PoDiffLine, f: DiffFilter) {
  if (f === "ALL") return true;
  return l.status === f;
}

export function PoDifferencesTab({
  onCount,
  onOpenBatch,
  onOpenBatches,
  onOpenDealLoad,
}: {
  onCount?: (n: number) => void;
  onOpenBatch?: (id: number) => void;
  onOpenBatches?: () => void;
  onOpenDealLoad?: (id: number) => void;
} = {}) {
  // To Fix (the landing: only what needs attention) or History (settled
  // lines, found by a deliberate search) — 2026-12-14, replaces "Show
  // Settled POs", which put everything in one ever-growing tree.
  const [view, setView] = useState<"open" | "history">("open");
  const { data, error, loading, refresh } = useOnDemand(() => api.getPoPriceDifferences(false), []);
  // Lines still to fix (the open lines), for the tab's count.
  useEffect(() => {
    if (data) onCount?.(data.lines.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const pos = data?.pos ?? [];
  const lines = data?.lines ?? [];
  const openPoRow = openKey ? pos.find((p) => poKey(p) === openKey) ?? null : null;

  if (openPoRow) {
    return (
      <PoDetail
        po={openPoRow}
        openLines={lines.filter((l) => poKey(l) === openKey)}
        onBack={() => setOpenKey(null)}
        onChanged={refresh}
        onOpenBatch={onOpenBatch}
        onOpenBatches={onOpenBatches}
        onOpenDealLoad={onOpenDealLoad}
      />
    );
  }

  const viewSwitch = (
    <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
      {(
        [
          ["open", `To Fix${data ? ` (${data.lines.length})` : ""}`, "PO lines that still need fixing"],
          ["history", "History", "Settled lines (fixed, within 5c, dismissed): search by date, customer, PO or item"],
        ] as const
      ).map(([k, label, title]) => (
        <button
          key={k}
          className={`px-2.5 py-1 border-r last:border-r-0 border-gray-300 ${
            view === k ? "bg-blue-600 text-white font-semibold" : "bg-white hover:bg-gray-50"
          }`}
          onClick={() => setView(k)}
          title={title}
        >
          {label}
        </button>
      ))}
    </div>
  );

  if (view === "history") {
    return (
      <div className="flex-1 overflow-auto">
        <div className="flex items-center gap-3 p-3">{viewSwitch}</div>
        <PoHistory />
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-auto">
      <Toolbar loading={loading} refresh={refresh}>
        {viewSwitch}
        <span className="text-xs text-gray-600">
          A line stays here until our price is fixed (or within 5c) or it's dismissed with a reason. Settled lines are
          under History.
        </span>
      </Toolbar>
      {error && <div className="px-3 text-sm text-red-700">{error}</div>}
      <PoTree pos={pos} onOpen={(p) => setOpenKey(poKey(p))} />
      {!loading && pos.length === 0 && !error && (
        <div className="px-3 py-6 text-center text-xs text-gray-500">Nothing to fix.</div>
      )}
    </div>
  );
}

const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const dmy = (iso: string | null | undefined) => (iso ? iso.slice(0, 10).split("-").reverse().join("/") : "");

/** The History search state shared by Price Review and PO vs Our Prices:
 *  the last 30 days by default. */
function useHistorySearch<T>(run: (p: { dateFrom: string; dateTo: string; q: string; status: string }) => Promise<T>) {
  const today = new Date();
  const monthAgo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 30);
  const [from, setFrom] = useState(isoDay(monthAgo));
  const [to, setTo] = useState(isoDay(today));
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("ALL");
  const [result, setResult] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function search() {
    setBusy(true);
    setErr(null);
    try {
      setResult(await run({ dateFrom: from, dateTo: to, q: q.trim(), status }));
    } catch (e) {
      setErr(extractErrorMsg(e, "Could not search"));
    } finally {
      setBusy(false);
    }
  }
  return { from, setFrom, to, setTo, q, setQ, status, setStatus, result, busy, err, search };
}

/** One compact line (2026-12-14): dates, status, a small search box, Search. */
function HistoryBar({
  s,
  dateLabel,
  statuses,
  placeholder,
}: {
  s: ReturnType<typeof useHistorySearch<unknown>>;
  dateLabel: string;
  statuses: [string, string][];
  placeholder: string;
}) {
  return (
    <form
      className="inline-flex flex-wrap items-center gap-1.5 rounded border border-gray-200 bg-gray-50 px-2 py-1 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        s.search();
      }}
    >
      <span className="text-gray-600">{dateLabel}</span>
      <input type="date" className="input text-xs py-0.5" style={{ width: 122 }} value={s.from} onChange={(e) => s.setFrom(e.target.value)} />
      <span className="text-gray-500">to</span>
      <input type="date" className="input text-xs py-0.5" style={{ width: 122 }} value={s.to} onChange={(e) => s.setTo(e.target.value)} />
      <select className="input text-xs py-0.5" style={{ width: "auto" }} value={s.status} onChange={(e) => s.setStatus(e.target.value)}>
        {statuses.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <input
        className="input text-xs py-0.5"
        style={{ width: 170 }}
        value={s.q}
        placeholder={placeholder}
        title={placeholder}
        onChange={(e) => s.setQ(e.target.value)}
      />
      <button type="submit" className="btn btn-primary py-0.5 px-2.5 text-xs" disabled={s.busy}>
        {s.busy ? "Searching…" : "Search"}
      </button>
    </form>
  );
}

/** A leaf of a history tree: one order (PO / review) under its customer. */
type TreeLeaf = { key: string; group: string; account: string; name: string; node: React.ReactNode };

/** Corp Group -> Customer -> orders (2026-12-14), as the To Fix tree.
 *  Collapsed; a single group opens by itself. Each customer's orders are a
 *  table under `header` (a <tr> of headings); each leaf's node is its <tr>s. */
function CorpCustomerTree({ leaves, unit, header }: { leaves: TreeLeaf[]; unit: [string, string]; header: React.ReactNode }) {
  const groups = groupBy(leaves, (l) => l.group).sort((a, b) => a[0].localeCompare(b[0]));
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set(groups.length === 1 ? [groups[0][0]] : []));
  const [openCustomers, setOpenCustomers] = useState<Set<string>>(new Set());
  const toggle = (set: Set<string>, k: string) => {
    const n = new Set(set);
    n.has(k) ? n.delete(k) : n.add(k);
    return n;
  };
  const many = (n: number) => `${n} ${n === 1 ? unit[0] : unit[1]}`;
  return (
    <div className="mt-2 text-xs">
      {groups.map(([group, gLeaves]) => {
        const gOpen = openGroups.has(group);
        const customers = groupBy(gLeaves, (l) => l.account).sort((a, b) => a[0].localeCompare(b[0]));
        return (
          <div key={group} className="mb-2 rounded border border-gray-200">
            <button
              className="flex w-full items-center gap-2 bg-gray-50 px-2 py-1.5 text-left hover:bg-gray-100"
              onClick={() => setOpenGroups((s) => toggle(s, group))}
            >
              <Caret open={gOpen} />
              <span className="text-sm font-semibold">{group}</span>
              <span className="text-gray-500">
                {customers.length} customer{customers.length === 1 ? "" : "s"}, {many(gLeaves.length)}
              </span>
            </button>
            {gOpen &&
              customers.map(([account, cLeaves]) => {
                const cKey = `${group}|${account}`;
                const cOpen = openCustomers.has(cKey);
                return (
                  <div key={cKey} className="border-t border-gray-200">
                    <button
                      className="flex w-full items-center gap-2 py-1 pl-6 pr-2 text-left hover:bg-gray-50"
                      onClick={() => setOpenCustomers((s) => toggle(s, cKey))}
                    >
                      <Caret open={cOpen} />
                      <span className="font-mono font-semibold">{account}</span>
                      <span className="truncate text-gray-700">{cLeaves[0].name}</span>
                      <span className="ml-auto whitespace-nowrap text-gray-500">{many(cLeaves.length)}</span>
                    </button>
                    {cOpen && (
                      <div className="pb-2 pl-12 pr-2">
                        <table className="w-full border-collapse">
                          <thead className="bg-gray-100 text-left text-gray-700">{header}</thead>
                          <tbody>
                            {cLeaves.map((l) => (
                              <Fragment key={l.key}>{l.node}</Fragment>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        );
      })}
    </div>
  );
}

/** The result line under the search. A search lists at most the newest 200
 *  (the server's limit, 2026-12-14); when more match it says how many. */
function HistoryNote({
  n,
  unit,
  more,
  total,
  noun,
  empty,
}: {
  n: number | null;
  unit: string;
  more: boolean;
  total: number;
  noun: string;
  empty: string;
}) {
  if (n == null) return <div className="py-6 text-center text-xs text-gray-500">Pick the dates (and a search if you know it), then Search.</div>;
  if (n === 0) return <div className="py-6 text-center text-xs text-gray-500">{empty}</div>;
  if (more)
    return (
      <div className="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
        Showing the newest {n} of {total.toLocaleString("en-ZA")} {noun} ({unit}). Narrow the dates or search to see
        the rest.
      </div>
    );
  return (
    <div className="mt-2 text-xs text-gray-600">
      {n} {noun} ({unit})
    </div>
  );
}

/** History (2026-12-14): settled PO price differences, found on purpose by
 *  the date they were settled, a status and a customer / PO / order / item.
 *  Corp Group -> Customer -> PO; a PO opens to its lines. */
function PoHistory() {
  const s = useHistorySearch((p) => api.getPoDiffHistory(p));
  const r = s.result;
  const leaves: TreeLeaf[] = r
    ? groupBy(r.lines, (l) => `${l.customer_account}|${l.po_number}|${l.order_num}`).map(([k, lines]) => ({
        key: k,
        group: r.customer_groups[lines[0].customer_account] || "Non Corporate",
        account: lines[0].customer_account,
        name: r.customer_names[lines[0].customer_account] ?? "",
        node: <PoHistoryPo lines={lines} />,
      }))
    : [];
  return (
    <div className="px-3 pb-4">
      <HistoryBar
        s={s as ReturnType<typeof useHistorySearch<unknown>>}
        dateLabel="Settled"
        statuses={[
          ["ALL", "All settled"],
          ["FIXED", "Fixed"],
          ["TOLERANCE", "Within 5c"],
          ["DISMISSED", "Dismissed"],
          ["CANCELLED", "Order cancelled"],
        ]}
        placeholder="Customer, PO, order or item"
      />
      {s.err && <div className="mt-2 text-sm text-red-700">{s.err}</div>}
      <HistoryNote
        n={r ? r.lines.length : null}
        noun={`settled line${r?.lines.length === 1 && !r.more ? "" : "s"}`}
        unit={`${leaves.length} PO${leaves.length === 1 ? "" : "s"}`}
        more={!!r?.more}
        total={r?.total ?? 0}
        empty="Nothing settled matches."
      />
      {leaves.length > 0 && (
        <CorpCustomerTree
          leaves={leaves}
          unit={["PO", "POs"]}
          header={
            <tr className="border-b border-gray-300">
              <th className="w-5 px-1 py-1" />
              <th className="px-2 py-1">Settled</th>
              <th className="px-2 py-1">PO</th>
              <th className="px-2 py-1">Order</th>
              <th className="px-2 py-1 text-right">Lines</th>
              <th className="px-2 py-1 text-right" title="The PO was up to 5c above ours: charged ours automatically">
                Within 5c
              </th>
              <th className="px-2 py-1 text-right" title="Ours was fixed in Evolution to match the PO">
                Fixed
              </th>
              <th className="px-2 py-1 text-right" title="A supervisor chose not to fix it, with a reason">
                Dismissed
              </th>
              <th className="px-2 py-1 text-right" title="Settled by itself: the order was cancelled in Evolution">
                Cancelled
              </th>
            </tr>
          }
        />
      )}
    </div>
  );
}

/** One settled PO in the history tree: a table row with its counts; click
 *  it to open its lines (a table with its own headings). */
function PoHistoryPo({ lines }: { lines: PoDiffLine[] }) {
  const [open, setOpen] = useState(false);
  const l0 = lines[0];
  const n = (st: string) => lines.filter((l) => l.status === st).length;
  const last = lines.reduce((m, l) => ((l.archived_at ?? "") > m ? l.archived_at ?? "" : m), "");
  const count = (x: number) => (x ? x : <span className="text-gray-300">0</span>);
  return (
    <>
      <tr
        className={`cursor-pointer border-b border-gray-100 hover:bg-blue-50 ${open ? "bg-blue-50" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={open ? "Hide the lines" : "Show the lines"}
      >
        <td className="px-1 py-1">
          <Caret open={open} />
        </td>
        <td className="px-2 py-1 whitespace-nowrap">{dmy(last)}</td>
        <td className="px-2 py-1 font-mono font-semibold">{l0.po_number}</td>
        <td className="px-2 py-1 font-mono">{l0.order_num}</td>
        <td className="px-2 py-1 text-right">{lines.length}</td>
        <td className="px-2 py-1 text-right">{count(n("TOLERANCE"))}</td>
        <td className="px-2 py-1 text-right">{count(n("FIXED"))}</td>
        <td className="px-2 py-1 text-right">{count(n("DISMISSED"))}</td>
        <td className="px-2 py-1 text-right">{count(n("CANCELLED"))}</td>
      </tr>
      {open && (
        <tr className="border-b border-gray-200">
          <td />
          <td colSpan={8} className="px-2 pb-2 pt-1">
            <table className="w-full border-collapse rounded border border-gray-200">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr className="border-b border-gray-200">
                  <th className="px-2 py-1">Settled</th>
                  <th className="px-2 py-1">Status</th>
                  <th className="px-2 py-1">Code</th>
                  <th className="px-2 py-1">Description</th>
                  <th className="px-2 py-1 text-right">Qty</th>
                  <th className="px-2 py-1 text-right">PO Price</th>
                  <th className="px-2 py-1 text-right" title="Ours when it was settled">
                    Our Price
                  </th>
                  <th className="px-2 py-1">Reason</th>
                  <th className="px-2 py-1">By</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((r) => (
                  <tr key={r.id} className="border-t border-gray-100">
                    <td className="px-2 py-1 whitespace-nowrap">{dmy(r.archived_at)}</td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      <DiffStatusChip row={r} />
                    </td>
                    <td className="px-2 py-1 font-mono font-semibold">{r.stock_code}</td>
                    <td className="max-w-[18rem] truncate px-2 py-1" title={r.description}>
                      {r.description}
                    </td>
                    <td className="px-2 py-1 text-right">{fmtQty(r.qty)}</td>
                    <td className="px-2 py-1 text-right">{fmtPrice(r.po_price)}</td>
                    <td className="px-2 py-1 text-right">{r.our_price_now != null ? fmtPrice(r.our_price_now) : "—"}</td>
                    <td className="max-w-[16rem] truncate px-2 py-1 text-gray-600" title={r.archive_note || ""}>
                      {r.archive_note || ""}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap text-gray-600">
                      {r.archived_by === "system" ? "automatic" : r.archived_by}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  );
}

/** Price Review History (2026-12-14): decided reviews (created / rejected),
 *  by the date a supervisor decided them. Corp Group -> Customer -> orders;
 *  an order opens the review. */
function ReviewHistory({ onOpenReview }: { onOpenReview: (id: number) => void }) {
  const s = useHistorySearch((p) => api.getImportReviewHistory(p));
  const r = s.result;
  const leaves: TreeLeaf[] = (r?.reviews ?? []).map((v) => ({
    key: String(v.id),
    group: r!.groups[v.customer_account] || "Non Corporate",
    account: v.customer_account,
    name: v.customer_name,
    node: (
      <tr
        className="cursor-pointer border-b border-gray-100 hover:bg-blue-50"
        onClick={() => onOpenReview(v.id)}
        title="Open this review"
      >
        <td className="px-2 py-1 whitespace-nowrap">{dmy(v.reviewed_at)}</td>
        <td className="px-2 py-1 font-mono font-semibold">{v.po_number}</td>
        <td className="px-2 py-1 whitespace-nowrap">
          <span
            className={`rounded border px-1.5 text-[10px] font-semibold ${
              v.status === "CREATED" ? "border-green-200 bg-green-100 text-green-800" : "border-gray-300 bg-white text-gray-700"
            }`}
          >
            {v.status === "CREATED" ? "Created" : "Rejected"}
          </span>
        </td>
        <td className="px-2 py-1 font-mono">{v.status === "CREATED" ? v.order_num : ""}</td>
        <td className="px-2 py-1 text-right">{v.review_lines}</td>
        <td className="px-2 py-1 text-right whitespace-nowrap">{v.po_total_incl != null ? fmtCurrency(v.po_total_incl) : "—"}</td>
        <td className="px-2 py-1 whitespace-nowrap">{v.submitted_by}</td>
        <td className="px-2 py-1 whitespace-nowrap">{v.reviewed_by}</td>
        <td
          className="max-w-[22rem] truncate px-2 py-1 text-gray-600"
          title={[v.submit_note && `Submitted: ${v.submit_note}`, v.review_note && `Decided: ${v.review_note}`]
            .filter(Boolean)
            .join("\n")}
        >
          {v.review_note || v.submit_note}
        </td>
        <td className="px-2 py-1 text-right whitespace-nowrap">
          {v.document_id && (
            <button
              className={`${SOURCE_DOC_BTN} mr-2`}
              onClick={(e) => {
                e.stopPropagation();
                openPo(v.document_id);
              }}
              title="Open the document the order was imported from"
            >
              <FileText className="w-3.5 h-3.5" /> Source
            </button>
          )}
          <span className="text-blue-700">Open ›</span>
        </td>
      </tr>
    ),
  }));
  return (
    <div className="px-3 pb-4">
      <HistoryBar
        s={s as ReturnType<typeof useHistorySearch<unknown>>}
        dateLabel="Decided"
        statuses={[["ALL", "Created or rejected"], ["CREATED", "Created"], ["REJECTED", "Rejected"]]}
        placeholder="Customer, PO, order or person"
      />
      {s.err && <div className="mt-2 text-sm text-red-700">{s.err}</div>}
      <HistoryNote
        n={r ? r.reviews.length : null}
        noun={`decided order${r?.reviews.length === 1 && !r.more ? "" : "s"}`}
        unit={`${new Set(r?.reviews.map((v) => v.customer_account)).size} customers`}
        more={!!r?.more}
        total={r?.total ?? 0}
        empty="No decided reviews match."
      />
      {leaves.length > 0 && (
        <CorpCustomerTree
          leaves={leaves}
          unit={["order", "orders"]}
          header={
            <tr className="border-b border-gray-300">
              <th className="px-2 py-1">Decided</th>
              <th className="px-2 py-1">PO</th>
              <th className="px-2 py-1">Result</th>
              <th className="px-2 py-1">Order</th>
              <th className="px-2 py-1 text-right" title="Lines that needed a price decision">
                Lines
              </th>
              <th className="px-2 py-1 text-right">PO Total</th>
              <th className="px-2 py-1">Submitted By</th>
              <th className="px-2 py-1">Decided By</th>
              <th className="px-2 py-1">Note</th>
              <th className="px-2 py-1" />
            </tr>
          }
        />
      )}
    </div>
  );
}

type Counts = { to_fix: number; tolerance: number; fixed: number; dismissed: number; pos: number };

function sumCounts(list: PoDiffPo[]): Counts {
  return list.reduce(
    (c, p) => ({
      to_fix: c.to_fix + p.to_fix,
      tolerance: c.tolerance + p.tolerance,
      fixed: c.fixed + p.fixed,
      dismissed: c.dismissed + p.dismissed,
      pos: c.pos + 1,
    }),
    { to_fix: 0, tolerance: 0, fixed: 0, dismissed: 0, pos: 0 },
  );
}

function groupBy<T>(list: T[], key: (t: T) => string): [string, T[]][] {
  const m = new Map<string, T[]>();
  for (const t of list) {
    const k = key(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(t);
  }
  return [...m.entries()];
}

/** Most to fix first, then by name. */
function byToFix<T>(entries: [string, T[]][], counts: (v: T[]) => Counts) {
  return entries
    .map(([k, v]) => ({ k, v, c: counts(v) }))
    .sort((a, b) => b.c.to_fix - a.c.to_fix || a.k.localeCompare(b.k));
}

function PoTree({ pos, onOpen }: { pos: PoDiffPo[]; onOpen: (p: PoDiffPo) => void }) {
  // Everything starts collapsed: groups show their counts, click to drill in.
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [openCustomers, setOpenCustomers] = useState<Set<string>>(new Set());
  const toggle = (set: Set<string>, k: string) => {
    const n = new Set(set);
    n.has(k) ? n.delete(k) : n.add(k);
    return n;
  };
  const groups = byToFix(groupBy(pos, (p) => p.customer_group || "Non Corporate"), sumCounts);

  return (
    <div className="px-3 pb-4 text-xs">
      {groups.map(({ k: group, v: groupPos, c }) => {
        const gOpen = openGroups.has(group);
        const customers = byToFix(groupBy(groupPos, (p) => p.customer_account), sumCounts);
        return (
          <div key={group} className="border border-gray-200 rounded mb-2">
            <button
              className="w-full flex items-center gap-2 px-2 py-2 bg-gray-50 hover:bg-gray-100 text-left"
              onClick={() => setOpenGroups((s) => toggle(s, group))}
            >
              <Caret open={gOpen} />
              <span className="font-semibold text-sm">{group}</span>
              <span className="text-gray-500">
                {customers.length} customer{customers.length === 1 ? "" : "s"}, {c.pos} PO{c.pos === 1 ? "" : "s"}
              </span>
              <CountChips c={c} />
            </button>
            {gOpen &&
              customers.map(({ k: account, v: custPos, c: cc }) => {
                const cKey = `${group}|${account}`;
                const cOpen = openCustomers.has(cKey);
                const sorted = [...custPos].sort(
                  (a, b) => b.to_fix - a.to_fix || (b.imported_on ?? "").localeCompare(a.imported_on ?? ""),
                );
                return (
                  <div key={cKey} className="border-t border-gray-200">
                    <button
                      className="w-full flex items-center gap-2 pl-6 pr-2 py-1.5 hover:bg-gray-50 text-left"
                      onClick={() => setOpenCustomers((s) => toggle(s, cKey))}
                    >
                      <Caret open={cOpen} />
                      <span className="font-mono font-semibold">{account}</span>
                      <span className="text-gray-700 truncate">{custPos[0].customer_name}</span>
                      <span className="text-gray-500 whitespace-nowrap">
                        {cc.pos} PO{cc.pos === 1 ? "" : "s"}
                      </span>
                      <CountChips c={cc} />
                    </button>
                    {cOpen && (
                      <div className="pb-2 pl-12 pr-2">
                        <table className="w-full border-collapse">
                          <thead className="bg-gray-100 text-left text-gray-700">
                            <tr className="border-b border-gray-300">
                              <th className="px-2 py-1">PO</th>
                              <th className="px-2 py-1">Order</th>
                              <th className="px-2 py-1" title="The order in Evolution now">
                                Order State
                              </th>
                              <th className="px-2 py-1">Imported</th>
                              <th className="px-2 py-1 text-right" title="Lines that still need fixing">
                                To Fix
                              </th>
                              <th className="px-2 py-1 text-right" title="The PO was up to 5c above ours (settled)">
                                Within 5c
                              </th>
                              <th className="px-2 py-1 text-right" title="Fixed in Evolution since the import (settled)">
                                Fixed
                              </th>
                              <th className="px-2 py-1 text-right" title="A supervisor chose not to fix it (settled)">
                                Dismissed
                              </th>
                              <th className="px-2 py-1" />
                            </tr>
                          </thead>
                          <tbody>
                            {sorted.map((p) => (
                              <tr
                                key={poKey(p)}
                                className="border-b border-gray-100 cursor-pointer hover:bg-blue-50"
                                onClick={() => onOpen(p)}
                                title="Open this PO"
                              >
                                <td className="px-2 py-1.5 font-mono font-semibold">{p.po_number}</td>
                                <td className="px-2 py-1.5 font-mono">{p.order_num}</td>
                                <td className="px-2 py-1.5">
                                  <OrderStateChip state={p.order_state} />
                                </td>
                                <td className="px-2 py-1.5 whitespace-nowrap">
                                  {p.imported_on ? p.imported_on.split("-").reverse().join("/") : ""}
                                </td>
                                <td className="px-2 py-1.5 text-right font-semibold text-amber-800">{p.to_fix || ""}</td>
                                <td className="px-2 py-1.5 text-right">{p.tolerance || <span className="text-gray-300">0</span>}</td>
                                <td className="px-2 py-1.5 text-right">{p.fixed || <span className="text-gray-300">0</span>}</td>
                                <td className="px-2 py-1.5 text-right">{p.dismissed || <span className="text-gray-300">0</span>}</td>
                                <td className="px-2 py-1.5 whitespace-nowrap text-right text-blue-700">Open ›</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        );
      })}
    </div>
  );
}

function Caret({ open }: { open: boolean }) {
  return <span className="inline-block w-3 text-gray-500">{open ? "▾" : "▸"}</span>;
}

function CountChips({ c }: { c: Counts }) {
  const chip = (n: number, label: string, cls: string, title: string) =>
    n > 0 && (
      <span
        className={`inline-block whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}
        title={title}
      >
        {n} {label}
      </span>
    );
  return (
    <span className="ml-auto inline-flex gap-1">
      {chip(c.to_fix, "to fix", "bg-amber-100 text-amber-800 border-amber-200", "Lines that still need fixing")}
      {chip(c.tolerance, "within 5c", "bg-gray-100 text-gray-700 border-gray-300", "Archived: was already within 5c at import")}
      {chip(c.fixed, "fixed", "bg-green-100 text-green-800 border-green-200", "Archived: fixed in Evolution since the import")}
      {chip(c.dismissed, "dismissed", "bg-white text-gray-700 border-gray-400", "Archived: a supervisor decided not to fix it")}
    </span>
  );
}

function PoDetail({
  po, openLines, onBack, onChanged, onOpenBatch, onOpenBatches, onOpenDealLoad,
}: {
  po: PoDiffPo;
  openLines: PoDiffLine[];
  onBack: () => void;
  onChanged: () => void;
  onOpenBatch?: (id: number) => void;
  onOpenBatches?: () => void;
  onOpenDealLoad?: (id: number) => void;
}) {
  // "Our price is wrong": ticked lines -> a draft price batch (price-list
  // prices) / deal load (deal prices) at the PO price, approved as usual.
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [fixing, setFixing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The notice names several price batches: clicking it opens Price Batches.
  const [noticeToBatches, setNoticeToBatches] = useState(false);
  // Any line still to fix can be ticked (2026-12-14): Fix Our Price and
  // Dismiss both work on the ticked lines. Fix skips lines whose fix is
  // already on its way (a draft batch / load has them).
  const tickable = (l: PoDiffLine) => l.status === "PROBLEM";
  const fixable = (l: PoDiffLine) => tickable(l) && l.pending_batch_id == null && l.pending_load_id == null;
  const tickedLines = openLines.filter((l) => picked.has(l.id) && tickable(l));
  async function fixPicked() {
    const lines = tickedLines.filter(fixable);
    const already = tickedLines.length - lines.length;
    if (!lines.length) {
      setMsg("The ticked lines already have a fix on its way (see the batch / deal load on each line).");
      return;
    }
    const deals = lines.filter((l) => (l.source_now ?? "").includes("Deal")).length;
    const ok = await confirmDialog({
      title: "Fix Our Price?",
      message:
        `Our price becomes the PO price for ${lines.length} item${lines.length === 1 ? "" : "s"}. ` +
        (lines.length - deals ? `Price-list prices go into a draft price batch (effective today, for everyone on that price list). ` : "") +
        (deals ? `Deal prices go into a draft deal load for that customer / group. ` : "") +
        (already ? `${already} ticked line${already === 1 ? " is" : "s are"} skipped: a fix is already on its way. ` : "") +
        "Nothing changes until it's approved.",
      confirmLabel: "Create the draft",
    });
    if (!ok) return;
    setFixing(true);
    setMsg(null);
    try {
      const r = await api.fixPoDiffLines(lines.map((l) => l.id));
      setPicked(new Set());
      const parts: string[] = [];
      if (r.batch_ids.length) parts.push(`price batch ${r.batch_ids.map((b) => "#" + b).join(", ")}`);
      if (r.load_ids.length) parts.push(`deal load ${r.load_ids.map((b) => "#" + b).join(", ")} (Volume Discount Contracts → Deal Loads)`);
      const skipped = r.skipped.length ? ` Not fixed: ${r.skipped.map((x) => `${x.stock_code} (${x.reason})`).join(", ")}.` : "";
      setNoticeToBatches(r.batch_ids.length > 1);
      setNotice(`Draft ${parts.join(" and ") || "nothing"} created. Approve it to fix our price.${skipped}`);
      onChanged();
      // One draft created: open it straight away to check and send it on
      // (2026-12-08: deal loads too, not only price batches).
      if (r.batch_ids.length === 1 && !r.load_ids.length && onOpenBatch) onOpenBatch(r.batch_ids[0]);
      else if (r.load_ids.length === 1 && !r.batch_ids.length && onOpenDealLoad) onOpenDealLoad(r.load_ids[0]);
    } catch (e) {
      setMsg(extractErrorMsg(e, "Could not create the fix"));
    } finally {
      setFixing(false);
    }
  }
  const [filter, setFilter] = useState<DiffFilter>(po.to_fix > 0 ? "PROBLEM" : "ALL");
  const [archived, setArchived] = useState<PoDiffLine[] | null>(null);
  const [archivedErr, setArchivedErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const totalArchived = po.tolerance + po.fixed + po.dismissed + (po.cancelled ?? 0);
  // The ticked lines being dismissed: one reason, typed in a small modal.
  const [dismissing, setDismissing] = useState<{ lines: PoDiffLine[]; reason: string } | null>(null);
  const [dismissErr, setDismissErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function confirmDismiss() {
    if (!dismissing || dismissing.reason.trim().length < 3) return;
    setSaving(true);
    setDismissErr(null);
    try {
      const r = await api.dismissPoDiffLines(dismissing.lines.map((l) => l.id), dismissing.reason.trim());
      setDismissing(null);
      setPicked(new Set());
      const n = r.dismissed.length;
      const parts = [`${n} line${n === 1 ? "" : "s"} dismissed.`];
      if (r.skipped) parts.push(`${r.skipped} no longer open (refreshed).`);
      if (r.fix_note) parts.push(r.fix_note);
      setNoticeToBatches(false);
      setNotice(parts.join(" "));
      onChanged();
    } catch (e) {
      setDismissErr(extractErrorMsg(e, "Could not dismiss the line"));
    } finally {
      setSaving(false);
    }
  }

  // Archived lines: loaded once, the first time a filter needs them.
  const needArchived = filter !== "PROBLEM" && totalArchived > 0;
  useEffect(() => {
    if (!needArchived || archived) return;
    let alive = true;
    api
      .getArchivedPoDiffLines(po.customer_account, po.po_number, po.order_num)
      .then((l) => alive && setArchived(l))
      .catch((e) => alive && setArchivedErr(extractErrorMsg(e, "Could not load the archived lines")));
    return () => { alive = false; };
  }, [needArchived, archived, po]);

  // Re-fetch archived lines after the report reloads (a line may have moved):
  // `po` is a new object on every reload.
  useEffect(() => { setArchived(null); }, [po]);

  const all = [...openLines, ...(archived ?? []).filter((a) => !openLines.some((o) => o.id === a.id))];
  const rows = all.filter((l) => matchesFilter(l, filter));
  const count = (f: DiffFilter) =>
    f === "PROBLEM" ? po.to_fix
      : f === "TOLERANCE" ? po.tolerance
      : f === "FIXED" ? po.fixed
      : f === "DISMISSED" ? po.dismissed
      : f === "CANCELLED" ? po.cancelled ?? 0
      : po.to_fix + totalArchived;

  return (
    <div className="flex-1 overflow-auto">
      <div className="flex items-center gap-2 px-3 pt-3 text-xs text-gray-600">
        <button className="text-blue-700 hover:underline" onClick={onBack}>
          ← All POs
        </button>
        <span>›</span>
        <span>{po.customer_group}</span>
        <span>›</span>
        <span>
          <span className="font-mono">{po.customer_account}</span> {po.customer_name}
        </span>
      </div>
      <div className="flex items-center gap-3 px-3 pt-1">
        <h2 className="text-base font-semibold">
          PO <span className="font-mono">{po.po_number}</span>
        </h2>
        <span className="text-xs text-gray-600">
          Order <span className="font-mono">{po.order_num}</span>
          {po.imported_on && <> · imported {po.imported_on.split("-").reverse().join("/")}</>}
        </span>
        <OrderStateChip state={po.order_state} />
        {po.document_id && (
          <button
            className={SOURCE_DOC_BTN}
            onClick={() =>
              api.openImportDocument(po.document_id!).catch((e) =>
                setMsg(extractErrorMsg(e, "Could not open the source document")),
              )
            }
            title="Open the document the order was imported from"
          >
            <FileText className="w-3.5 h-3.5" /> Source Document
          </button>
        )}
      </div>
      <div className="flex items-center gap-2 p-3">
        <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
          {DIFF_FILTERS.map((f) => (
            <button
              key={f.key}
              className={`px-2.5 py-1 border-r last:border-r-0 border-gray-300 ${
                filter === f.key ? "bg-blue-600 text-white font-semibold" : "bg-white hover:bg-gray-50"
              }`}
              onClick={() => setFilter(f.key)}
              title={f.hint}
            >
              {f.label} ({count(f.key)})
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <span className="text-xs text-gray-600">{tickedLines.length} ticked</span>
        <button
          className="btn btn-secondary"
          disabled={fixing || saving || tickedLines.length === 0}
          onClick={() => {
            setDismissErr(null);
            setDismissing({ lines: tickedLines, reason: "" });
          }}
          title="Don't fix these prices: you'll be asked for one reason for all the ticked lines"
        >
          Dismiss
        </button>
        <button
          className="btn btn-primary"
          disabled={fixing || saving || tickedLines.length === 0}
          onClick={fixPicked}
          title="Our price is wrong: set it to the PO price (draft price batch / deal load, approved as usual)"
        >
          {fixing ? "Creating…" : "Fix Our Price"}
        </button>
      </div>
      <Toast
        message={notice}
        onClose={() => {
          setNotice(null);
          setNoticeToBatches(false);
        }}
        onClick={noticeToBatches && onOpenBatches ? onOpenBatches : undefined}
        action={noticeToBatches && onOpenBatches ? { label: "Open Price Batches", onClick: onOpenBatches } : undefined}
      />
      {(msg || archivedErr) && <div className="px-3 pb-2 text-sm text-red-700">{msg || archivedErr}</div>}
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left">
            <th className="px-2 py-1.5 w-6">
              {/* Only when a line here still needs fixing (settled /
                  dismissed lines can't be ticked). */}
              {rows.some(tickable) && (
                <input
                  type="checkbox"
                  checked={rows.filter(tickable).every((l) => picked.has(l.id))}
                  onChange={(e) => setPicked(e.target.checked ? new Set(rows.filter(tickable).map((l) => l.id)) : new Set())}
                />
              )}
            </th>
            <th className="px-2 py-1.5">Status</th>
            <th className="px-2 py-1.5">Item</th>
            <th className="px-2 py-1.5 text-right">Qty</th>
            <th className="px-2 py-1.5">Pulling from</th>
            <th className="px-2 py-1.5 text-right">PO</th>
            <th className="px-2 py-1.5 text-right" title="Our price in Evolution right now, deals included">Ours</th>
            <th className="px-2 py-1.5 text-right" title="PO minus ours">Diff</th>
            <th className="px-2 py-1.5" title="The price this line was charged on the order">Charged</th>
            <th className="px-2 py-1.5" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.id}>
            <tr
              className={`border-b border-gray-200 align-top ${r.status === "PROBLEM" ? "bg-amber-50" : ""}`}
            >
              <td className="px-2 py-1.5">
                {tickable(r) && (
                  <input
                    type="checkbox"
                    checked={picked.has(r.id)}
                    onChange={() =>
                      setPicked((p) => {
                        const n = new Set(p);
                        n.has(r.id) ? n.delete(r.id) : n.add(r.id);
                        return n;
                      })
                    }
                  />
                )}
              </td>
              <td className="px-2 py-1.5">
                <DiffStatusChip row={r} />
                {r.status === "DISMISSED" && (
                  <div className="text-gray-600 mt-0.5 max-w-[14rem]" title={`Dismissed by ${r.archived_by}`}>
                    “{r.archive_note}” <span className="text-gray-500">· {r.archived_by}</span>
                  </div>
                )}
              </td>
              <td className="px-2 py-1.5">
                <span className="font-mono font-semibold">{r.stock_code}</span> {r.description}
                <div className="text-gray-500">{r.whse}</div>
              </td>
              <td className="px-2 py-1.5 text-right">{fmtQty(r.qty)}</td>
              <td className="px-2 py-1.5">
                <SourceCell row={r} />
              </td>
              <td className="px-2 py-1.5 text-right">{fmtPrice(r.po_price)}</td>
              <td className="px-2 py-1.5 text-right">
                {r.our_price_now != null ? fmtPrice(r.our_price_now) : "—"}
                {r.our_price_now != null && Math.abs(r.our_price_now - r.our_price_then) >= 0.005 && (
                  <div className="text-gray-500" title="Ours when the order was imported">
                    was {fmtPrice(r.our_price_then)}
                  </div>
                )}
                {r.our_price_now == null && (
                  <div className="text-gray-500" title="Ours when the order was imported">
                    was {fmtPrice(r.our_price_then)}
                  </div>
                )}
              </td>
              <td
                className={`px-2 py-1.5 text-right ${
                  r.status === "PROBLEM" ? "font-semibold text-red-700" : ""
                }`}
              >
                {r.diff_now != null ? fmtNumber(r.diff_now) : "—"}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                <ChargeChip row={r} />
              </td>
              <td className="px-2 py-1.5 text-right whitespace-nowrap">
                {r.pending_batch_id != null && (
                  <button
                    className="mr-2 text-blue-700 underline"
                    onClick={() => onOpenBatch?.(r.pending_batch_id!)}
                    title="A price batch changes this price: approve it to fix the line"
                  >
                    in batch #{r.pending_batch_id}
                  </button>
                )}
                {r.pending_load_id != null &&
                  (onOpenDealLoad ? (
                    <button
                      className="mr-2 text-blue-700 underline"
                      onClick={() => onOpenDealLoad(r.pending_load_id!)}
                      title="A deal load changes this price: approve it to fix the line"
                    >
                      in deal load #{r.pending_load_id}
                    </button>
                  ) : (
                    <span className="mr-2 text-blue-700" title="Open it under Volume Discount Contracts → Deal Loads">
                      in deal load #{r.pending_load_id}
                    </span>
                  ))}
              </td>
            </tr>
            </Fragment>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={10} className="px-2 py-6 text-center text-gray-500">
                {needArchived && !archived && !archivedErr ? "Loading…" : "Nothing in this list."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {dismissing && (
        <div
          className="fixed inset-0 z-50 bg-black bg-opacity-30 flex items-center justify-center p-4"
          onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setDismissing(null); }}
        >
          <div className="bg-white rounded shadow-lg w-full max-w-md text-sm">
            <div className="px-4 py-3 border-b bg-gray-50 font-semibold">
              Dismiss {dismissing.lines.length} Price Difference{dismissing.lines.length === 1 ? "" : "s"}
            </div>
            <div className="px-4 py-3 space-y-3">
              <div className="max-h-48 overflow-auto rounded border border-gray-200 text-xs text-gray-700">
                {dismissing.lines.map((l) => (
                  <div key={l.id} className="flex items-baseline gap-2 border-b border-gray-100 px-2 py-1 last:border-b-0">
                    <span className="font-mono font-semibold">{l.stock_code}</span>
                    <span className="flex-1 truncate" title={l.description}>
                      {l.description}
                    </span>
                    <span className="whitespace-nowrap text-gray-600">
                      PO {fmtPrice(l.po_price)} · ours {l.our_price_now != null ? fmtPrice(l.our_price_now) : "—"}
                    </span>
                  </div>
                ))}
              </div>
              <label className="block">
                <span className="text-xs text-gray-700">
                  Why not fix {dismissing.lines.length === 1 ? "it" : "them"}? (one reason for all)
                </span>
                <textarea
                  autoFocus
                  rows={2}
                  maxLength={200}
                  className="input w-full mt-1 text-xs"
                  placeholder="e.g. Customer error: PO price was never agreed"
                  value={dismissing.reason}
                  onChange={(e) => setDismissing({ ...dismissing, reason: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); confirmDismiss(); }
                    if (e.key === "Escape" && !saving) setDismissing(null);
                  }}
                />
              </label>
              {dismissing.lines.some((l) => l.pending_batch_id != null || l.pending_load_id != null) && (
                <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
                  {dismissing.lines.filter((l) => l.pending_batch_id != null || l.pending_load_id != null).length} of
                  these {dismissing.lines.length === 1 ? "has" : "have"} a fix on its way. If it's still a draft, the
                  price is taken out of it, and an empty draft is deleted.
                </div>
              )}
              {dismissErr && <div className="text-xs text-red-700">{dismissErr}</div>}
            </div>
            <div className="px-4 py-3 border-t flex justify-end gap-2">
              <button className="btn btn-secondary" onClick={() => setDismissing(null)} disabled={saving}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={confirmDismiss}
                disabled={saving || dismissing.reason.trim().length < 3}
              >
                {saving ? "Dismissing…" : "Dismiss"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The imported order as Evolution has it now (2026-12-14), so it's clear
 *  whether a To Fix line is on an order that's still open or long invoiced. */
function OrderStateChip({ state }: { state?: string }) {
  const map: Record<string, [string, string, string]> = {
    OPEN: ["Unprocessed", "border-blue-200 bg-blue-50 text-blue-800", "The order is still unprocessed: it can still be corrected in Evolution"],
    PARTLY: ["Partly Processed", "border-amber-200 bg-amber-50 text-amber-800", "Part of the order is invoiced; the rest is still open"],
    INVOICED: ["Invoiced", "border-green-200 bg-green-50 text-green-800",
      "The order is invoiced: Fix Our Price changes our price from today for later orders; it doesn't change this invoice"],
    CANCELLED: ["Cancelled", "border-gray-300 bg-gray-100 text-gray-600 line-through", "The order was cancelled in Evolution"],
    GONE: ["Not in Evolution", "border-gray-300 bg-gray-100 text-gray-600", "The order number no longer exists in Evolution"],
  };
  const m = state ? map[state] : undefined;
  if (!m) return null;
  return (
    <span className={`inline-block whitespace-nowrap rounded border px-1.5 text-[10px] font-semibold ${m[1]}`} title={m[2]}>
      {m[0]}
    </span>
  );
}

function DiffStatusChip({ row }: { row: PoDiffLine }) {
  const d = row.diff_now;
  const when = row.archived_at ? ` (${row.archived_at.slice(0, 10).split("-").reverse().join("/")})` : "";
  const [label, cls, title] =
    row.status === "CANCELLED"
      ? ["Order Cancelled", "bg-gray-100 text-gray-600 border-gray-300",
         `Settled by itself: the order was cancelled in Evolution (or no longer exists)${when}`]
      : row.status === "FIXED"
      ? ["Fixed", "bg-green-100 text-green-800 border-green-200", `Fixed in Evolution: ours now matches the PO or is up to 5c below it${when}`]
      : row.status === "TOLERANCE"
      ? ["Within 5c", "bg-gray-100 text-gray-700 border-gray-300",
         "The PO is up to 5c above ours: imports charge ours automatically"]
      : row.status === "DISMISSED"
      ? ["Dismissed", "bg-white text-gray-700 border-gray-400",
         `Not fixed: dismissed by ${row.archived_by}${when}. ${row.archive_note}`]
      : d == null
      ? ["No price", "bg-red-100 text-red-800 border-red-200", "No price for this customer today"]
      : d < 0
      ? ["Ours above PO", "bg-red-100 text-red-800 border-red-200",
         "We'd charge more than the PO: claim risk"]
      : ["PO > 5c above", "bg-amber-100 text-amber-800 border-amber-200",
         "The PO is more than 5c above ours"];
  return (
    <span
      className={`inline-block whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}
      title={title}
    >
      {label}
    </span>
  );
}

/** Where ours comes from: the price list, or the deal that beats it. */
function SourceCell({ row }: { row: PoDiffLine }) {
  const src = row.source_now;
  if (!src) {
    // Dismissed (archived without re-pricing): show the import's source.
    return row.source_then ? (
      <span className="text-gray-500" title="Where ours came from when the order was imported">
        {row.source_then}
      </span>
    ) : (
      <span className="text-gray-400">—</span>
    );
  }
  if (src === "None") return <span className="text-gray-500">No price</span>;
  const isDeal = src.includes("Deal");
  const fmtD = (iso: string | null) => (iso ? iso.split("-").reverse().join("/") : "?");
  const changed = !!row.source_then && row.source_then !== src;
  // One line (2026-12-14: the deal's group, dates and "was" stacked up and
  // made the row 4 lines tall). The chip opens the details; a short hint
  // sits beside it, cut off rather than wrapped.
  const short = isDeal ? row.deal_for : row.price_list;
  return (
    <span className="inline-flex max-w-[16rem] items-center gap-1.5 whitespace-nowrap">
      <MenuPopover
        ariaLabel={`${src}: details`}
        width={240}
        triggerClass={`inline-block flex-shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold hover:brightness-95 ${
          isDeal
            ? DEAL_STYLE[src === "Group Deal" ? "GROUP" : "CUSTOMER"].chip
            : "bg-sky-100 text-sky-800 border-sky-200"
        }`}
        trigger={
          <>
            {src}
            {changed && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-amber-500 align-middle" />}
          </>
        }
      >
        <div className="mb-1 font-semibold">{src}</div>
        {isDeal ? (
          <>
            <div>
              {src === "Customer Deal" ? "Customer " : "Customer group "}
              <span className="font-mono">{row.deal_for || "—"}</span>
            </div>
            <div className="text-gray-600">
              {fmtD(row.deal_from)} – {fmtD(row.deal_to)}
            </div>
          </>
        ) : (
          <div>Price list: {row.price_list || "—"}</div>
        )}
        {changed && <div className="mt-1 text-amber-800">When the order was imported: {row.source_then}</div>}
      </MenuPopover>
      {short && (
        <span className="truncate text-gray-500" title={isDeal ? `For ${short}` : `Price list ${short}`}>
          {short}
        </span>
      )}
    </span>
  );
}

const brokenKey = (r: BrokenPriceRow) => `${r.price_list_id}:${r.stock_id}:${r.whse_id}`;

export function BrokenRowsTab({ onCount }: { onCount?: (n: number) => void } = {}) {
  const { data, error, loading, refresh } = useOnDemand(() => api.getBrokenPriceRows());
  const rows: BrokenPriceRow[] = data ?? [];
  const { can } = useAuth();
  const canFix = can("pricing.approve");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [fixErr, setFixErr] = useState<string | null>(null);
  const allPicked = rows.length > 0 && rows.every((r) => picked.has(brokenKey(r)));
  async function fix() {
    const chosen = rows.filter((r) => picked.has(brokenKey(r)));
    if (!chosen.length) return;
    // The choice is made in the confirmation itself (2026-12-03).
    const choice = { keep: "EXCL" as KeepChoice };
    const ok = await confirmDialog({
      title: "Fix These Prices in Evolution?",
      message: <KeepPicker count={chosen.length} onChange={(k) => (choice.keep = k)} />,
      confirmLabel: "Fix in Evolution",
    });
    if (!ok) return;
    const keep = choice.keep;
    setBusy(true);
    setFixErr(null);
    try {
      const r = await api.fixBrokenPriceRows(
        chosen.map((x) => ({ price_list_id: x.price_list_id, stock_id: x.stock_id, whse_id: x.whse_id })),
        keep,
      );
      setPicked(new Set());
      setNotice(`${r.fixed} price${r.fixed === 1 ? "" : "s"} fixed in Evolution.${r.skipped ? ` ${r.skipped} skipped (already fixed, or no price to keep).` : ""}`);
      refresh();
    } catch (e) {
      setFixErr(extractErrorMsg(e, "Could not fix the prices"));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (data) onCount?.(data.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  return (
    <div className="flex-1 overflow-auto">
      <Toolbar
        loading={loading}
        refresh={refresh}
        right={
          canFix && (
            <>
              <span className="text-xs text-gray-600">{picked.size} ticked</span>
              <button className="btn btn-primary" disabled={busy || picked.size === 0} onClick={fix}>
                {busy ? "Fixing…" : "Fix in Evolution"}
              </button>
            </>
          )
        }
      >
        <span className="text-xs text-gray-600">
          01.HOF_MAK / 01.HOF_POL prices whose incl doesn't equal excl + VAT. Evolution charges the
          wrong incl; this app charges the right one. Customers with a deal aren't affected.
        </span>
      </Toolbar>
      {(error || fixErr) && <div className="px-3 text-sm text-red-700">{error || fixErr}</div>}
      <Toast message={notice} onClose={() => setNotice(null)} />
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left">
            {canFix && (
              <th className="px-2 py-1.5 w-6">
                <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map(brokenKey)))} />
              </th>
            )}
            <th className="px-2 py-1.5">Effect</th>
            <th className="px-2 py-1.5">Price List</th>
            <th className="px-2 py-1.5">Whse</th>
            <th className="px-2 py-1.5">Item</th>
            <th className="px-2 py-1.5 text-right">Excl</th>
            <th className="px-2 py-1.5 text-right">Stored Incl</th>
            <th className="px-2 py-1.5 text-right">VAT %</th>
            <th className="px-2 py-1.5 text-right">Correct Incl</th>
            <th className="px-2 py-1.5 text-right">Diff</th>
            <th className="px-2 py-1.5 text-right">Customers</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={brokenKey(r)}
              className={`border-b border-gray-200 ${r.diff > 0 ? "bg-red-50" : ""}`}
            >
              {canFix && (
                <td className="px-2 py-1.5">
                  <input
                    type="checkbox"
                    checked={picked.has(brokenKey(r))}
                    onChange={() =>
                      setPicked((p) => {
                        const n = new Set(p);
                        const k = brokenKey(r);
                        n.has(k) ? n.delete(k) : n.add(k);
                        return n;
                      })
                    }
                  />
                </td>
              )}
              <td className="px-2 py-1.5">{r.effect}</td>
              <td className="px-2 py-1.5">{r.price_list}</td>
              <td className="px-2 py-1.5">{r.whse}</td>
              <td className="px-2 py-1.5">
                <span className="font-mono font-semibold">{r.stock_code}</span> {r.description}
              </td>
              <td className="px-2 py-1.5 text-right">{fmtPrice(r.stored_excl)}</td>
              <td className="px-2 py-1.5 text-right">{fmtPrice(r.stored_incl)}</td>
              <td className="px-2 py-1.5 text-right">{r.vat_pct}</td>
              <td className="px-2 py-1.5 text-right">{fmtPrice(r.correct_incl)}</td>
              <td className="px-2 py-1.5 text-right">{fmtPrice(r.diff)}</td>
              <td className="px-2 py-1.5 text-right">{r.customers}</td>
            </tr>
          ))}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={10} className="px-2 py-6 text-center text-gray-500">
                No broken rows.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** The price a line was charged: PO / OURS / SET, and the amount. */
function ChargeChip({ row }: { row: PoDiffLine }) {
  const cls =
    row.charged === "PO"
      ? "bg-blue-100 text-blue-800 border-blue-200"
      : row.charged === "SET"
      ? "bg-violet-100 text-violet-800 border-violet-200"
      : "bg-gray-100 text-gray-700 border-gray-300";
  return (
    <span title={row.charged_auto ? "Charged ours automatically (PO at most 5c above ours)" : undefined}>
      <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}>
        {row.charged}
      </span>{" "}
      {fmtPrice(row.charged_price)}
      {row.charged_auto && <span className="text-gray-500"> auto</span>}
    </span>
  );
}

type KeepChoice = "EXCL" | "INCL";

/** Broken rows: which stored price to keep, chosen in the confirmation. */
function KeepPicker({ count, onChange }: { count: number; onChange: (k: KeepChoice) => void }) {
  const [keep, setKeep] = useState<KeepChoice>("EXCL");
  return (
    <div className="text-left space-y-2">
      <select
        className="input text-xs py-1 w-full"
        value={keep}
        onChange={(e) => {
          const k = e.target.value as KeepChoice;
          setKeep(k);
          onChange(k);
        }}
      >
        <option value="EXCL">Keep the excl, correct the incl</option>
        <option value="INCL">Keep the incl, correct the excl</option>
      </select>
      <p>
        {count} row{count === 1 ? "" : "s"}:{" "}
        {keep === "EXCL" ? "keep the excl and set the incl to excl + VAT." : "keep the incl and set the excl to incl less VAT."}{" "}
        Written to Evolution now and logged.
      </p>
    </div>
  );
}
