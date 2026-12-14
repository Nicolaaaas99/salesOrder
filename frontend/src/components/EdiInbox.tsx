import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangle, ChevronDown, ChevronRight, Download, ExternalLink, Info, RefreshCw, Search, Wrench, X,
  XCircle,
} from "lucide-react";
import { api } from "../api/client";
import type {
  EdiCheck, EdiInbox as EdiInboxData, EdiOrder, EdiSearchResult, ImportLineResult,
} from "../api/types";
import { useAuth } from "../context/AuthContext";
import { extractErrorMsg, fmtCurrency, fmtNumber, fmtQty } from "../utils/format";
import { fmtPrice } from "../utils/price";
import { LineStatusCell } from "./OrderImportScreen";
import { MenuPopover } from "./PriceBatchEditor";
import { backdropClose } from "../utils/backdrop";
import { today } from "../utils/date";
import { confirmDialog } from "./ConfirmDialog";
import { DateInput } from "./DateInput";
import { Toast } from "./Toast";

/**
 * The EDI inbox (EDI Orders screen; Shoprite today).
 *
 * Open orders: every order that isn't created or dismissed, each with what
 * checking it found (run at fetch and on "Re-check", stored): its order
 * problems and the lines needing attention, so nothing has to be opened to
 * see what's wrong. "Fix here" opens the order right in the list showing
 * only those lines, with the same fixes, review and create as the full
 * order; "Open full order" opens it as before.
 *
 * Find orders: older / finished orders, searched by date range, status and
 * text (the open list never grows with history).
 *
 * We run alongside the current Checkers EDI, so an order it already created
 * in Evolution is blocked as a duplicate. Acknowledging (admins, QA only)
 * tells Shoprite we have the order; it's never done automatically.
 */
const RECHECK_BATCH = 25;

export function EdiInbox({
  onOpen, busy, hidden = false, renderFix,
}: {
  onOpen: (id: number) => void;
  busy: boolean;
  /** An order is open: kept (search / filters stay) but not shown;
   *  reloaded when it's shown again (Back / Close). */
  hidden?: boolean;
  /** The order screen, embedded, for "Fix here" (line: the problem line
   *  clicked, scrolled to). */
  renderFix: (id: number, done: () => void, line?: number | null) => ReactNode;
}) {
  const { role, can } = useAuth();
  const isAdmin = role === "ADMIN";
  const isSupervisor = can("pricereview.approve");

  const [tab, setTab] = useState<"open" | "find">("open");
  const [inbox, setInbox] = useState<EdiInboxData | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<null | "fetch" | "ack" | "clear" | "recheck">(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [dismissing, setDismissing] = useState<EdiOrder | null>(null);
  // "Dismiss all" (admins): every open order in the list as shown.
  const [dismissingAll, setDismissingAll] = useState(false);
  const [dismissNote, setDismissNote] = useState("");
  const [search, setSearch] = useState("");
  // Rows opened (arrow) to show their problems; the order open in the
  // "Fix here" window.
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [fixing, setFixing] = useState<{ order: EdiOrder; line: number | null } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setInbox(await api.getEdiInbox());
    } catch (e) {
      setError(extractErrorMsg(e, "Could not load the EDI inbox"));
    } finally {
      setLoading(false);
    }
  }, []);

  // On open, and again each time the list comes back into view (an order
  // may have been created or dismissed meanwhile).
  useEffect(() => { if (!hidden) load(); }, [load, hidden]);

  async function onFetch() {
    setWorking("fetch");
    setError(null);
    try {
      const r = await api.fetchShopriteOrders();
      setNotice(
        r.orders === 0
          ? "No new Shoprite orders."
          : `${r.orders} order${r.orders === 1 ? "" : "s"} downloaded: ${r.new} new` +
            (r.seen_again ? `, ${r.seen_again} seen before` : "") +
            (r.changed ? ` (${r.changed} changed)` : "") +
            `. ${r.checked ?? 0} checked` + (r.failed ? `, ${r.failed} couldn't be checked` : "") + ".",
      );
      await load();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not fetch Shoprite orders"));
      await load();
    } finally {
      setWorking(null);
    }
  }

  /** Check the open orders in the list again, in batches (progress shown). */
  async function onRecheck() {
    const ids = orders.map((o) => o.id);
    if (!ids.length) return;
    setWorking("recheck");
    setError(null);
    setProgress({ done: 0, total: ids.length });
    let failed = 0;
    try {
      for (let i = 0; i < ids.length; i += RECHECK_BATCH) {
        const r = await api.recheckEdiOrders({ ids: ids.slice(i, i + RECHECK_BATCH) });
        failed += r.failed;
        setProgress({ done: Math.min(i + RECHECK_BATCH, ids.length), total: ids.length });
      }
      setNotice(`${ids.length} order${ids.length === 1 ? "" : "s"} checked again` +
        (failed ? ` (${failed} couldn't be checked).` : "."));
    } catch (e) {
      setError(extractErrorMsg(e, "Could not check the orders again"));
    } finally {
      setProgress(null);
      setWorking(null);
      await load();
    }
  }

  async function onAcknowledge() {
    const ids = [...selected];
    if (!ids.length || !inbox) return;
    const ok = await confirmDialog({
      title: `Acknowledge ${ids.length} Order${ids.length === 1 ? "" : "s"} on Shoprite ${inbox.env}?`,
      message: "Tells Shoprite we have them, so they stop being sent. They stay in the inbox.",
      confirmLabel: "Acknowledge",
    });
    if (!ok) return;
    setWorking("ack");
    setError(null);
    try {
      const r = await api.acknowledgeEdiOrders(ids);
      setNotice(`Acknowledged ${r.acknowledged.length}: ${r.response}`);
      setSelected(new Set());
      await load();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not acknowledge the orders"));
      await load();
    } finally {
      setWorking(null);
    }
  }

  async function onClearBlock() {
    const ok = await confirmDialog({
      title: "Clear the Shoprite Login Block?",
      message:
        "Only after the account and the password in backend/.env have been fixed. The next fetch " +
        "logs in again, and every wrong password counts towards locking the account.",
      confirmLabel: "Clear block",
      tone: "danger",
    });
    if (!ok) return;
    setWorking("clear");
    try {
      await api.clearEdiLoginBlock();
      setNotice("Login block cleared.");
      await load();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not clear the login block"));
    } finally {
      setWorking(null);
    }
  }

  async function onDismiss() {
    if ((!dismissing && !dismissingAll) || !dismissNote.trim()) return;
    try {
      if (dismissingAll) {
        const r = await api.dismissEdiOrders(orders.map((o) => o.id), dismissNote.trim());
        setNotice(`${r.dismissed.length} order${r.dismissed.length === 1 ? "" : "s"} dismissed.`);
      } else if (dismissing) {
        await api.dismissEdiOrder(dismissing.id, dismissNote.trim());
      }
      closeDismiss();
      await load();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not dismiss"));
    }
  }

  function closeDismiss() {
    setDismissing(null);
    setDismissingAll(false);
    setDismissNote("");
  }

  function toggle(id: number) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Search: order no., store code / name, customer.
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const orders = (inbox?.orders ?? []).filter((o) => {
    if (!terms.length) return true;
    const hay = [o.order_number, o.store_code, o.store_name, o.check_account, o.check?.name ?? ""]
      .join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  const canAck = isAdmin && !!inbox?.ack_allowed;
  const ackable = orders.filter((o) => !o.acknowledged_at);
  const withProblems = orders.filter((o) => (o.problem_lines ?? 0) > 0 || o.check?.issues?.some((i) => i.blocking));

  return (
    <section className={`panel mt-3 ${hidden ? "hidden" : ""}`}>
      <Toast message={notice} onClose={() => setNotice(null)} />
      <header className="panel-header flex items-center gap-2">
        <span>Shoprite EDI Inbox</span>
        {inbox && (
          <span
            className={`px-1.5 rounded ${
              inbox.env === "PROD" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"
            }`}
            title="Which Shoprite environment the app talks to (SHOPRITE_ENV)"
          >
            {inbox.env}
          </span>
        )}
      </header>

      {/* Tabs, the same style as Price Batches (Open / Applied / ...). */}
      <div className="flex gap-1 border-b border-gray-200 px-2">
        {(
          [
            ["open", `Open Orders${inbox ? ` (${inbox.orders.length})` : ""}`],
            ["find", "Find Orders"],
          ] as ["open" | "find", string][]
        ).map(([t, label]) => (
          <button
            key={t}
            className={`px-3 py-1.5 text-sm border-b-2 -mb-px ${
              tab === t ? "border-blue-600 text-blue-700 font-semibold" : "border-transparent text-gray-600 hover:text-gray-900"
            }`}
            onClick={() => setTab(t)}
            title={t === "find" ? "Older and finished orders: search by date" : "Orders not created or dismissed yet"}
          >
            {label}
          </button>
        ))}
      </div>

      {inbox && !inbox.ready && (
        <div className="p-3 text-sm text-amber-800">
          The Shoprite EDI tables aren't set up yet: run backend/sql/soassistant_setup.sql.
        </div>
      )}
      {inbox?.login_blocked && (
        <div className="m-3 p-2 rounded border border-red-300 bg-red-50 text-sm text-red-800 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <div className="flex-1">
            <strong>Shoprite calls are blocked after a login error.</strong> {inbox.block_reason}
            <div className="text-xs mt-1">
              A wrong password can lock the account, so nothing is retried. Fix the account or
              backend/.env first.
            </div>
          </div>
          {isAdmin && (
            <button className="btn btn-secondary btn-sm" disabled={!!working} onClick={onClearBlock}>
              Clear block
            </button>
          )}
        </div>
      )}
      {error && (
        <div className="m-3 p-2 rounded border border-red-300 bg-red-50 text-sm text-red-800 whitespace-pre-wrap">
          {error}
        </div>
      )}

      {tab === "find" ? (
        <EdiFind onOpen={onOpen} busy={busy} isSupervisor={isSupervisor} onChanged={load} />
      ) : (
        <>
          {/* Toolbar: find / filter on the left, actions on the right. */}
          <div className="edi-toolbar">
            <input
              className="input edi-search"
              type="search"
              placeholder="Search order no., store, customer…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn btn-secondary btn-sm" disabled={loading} onClick={load} title="Reload the list">
              <RefreshCw /> {loading ? "Loading…" : "Refresh"}
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={!!working || orders.length === 0}
              onClick={onRecheck}
              title="Run the checks again on the open orders in the list (e.g. after prices were fixed in Evolution)"
            >
              {working === "recheck" && progress
                ? `Checking ${progress.done} / ${progress.total}…`
                : "Re-check open orders"}
            </button>
            <span className="text-xs text-gray-600">
              {orders.length} open · {withProblems.length} need attention
            </span>

            <div className="ml-auto flex items-center gap-1.5 flex-wrap">
              {canAck && (
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!!working || selected.size === 0}
                  onClick={onAcknowledge}
                  title="Tell Shoprite we have these orders (QA only)"
                >
                  {working === "ack" ? "Acknowledging…" : `Acknowledge (${selected.size})`}
                </button>
              )}
              {isAdmin && orders.length > 0 && (
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!!working}
                  onClick={() => { setDismissingAll(true); setDismissNote(""); }}
                  title="Dismiss every open order in the list as shown (use the search to narrow it). Nothing is sent to Shoprite."
                >
                  Dismiss all ({orders.length})
                </button>
              )}
              {isAdmin && inbox?.ready && (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={!!working || !inbox.fetch_allowed || inbox.login_blocked}
                  title={
                    inbox.login_blocked ? "Blocked after a login error: clear the block first"
                      : !inbox.fetch_allowed ? "Shoprite PROD is switched off" : "Download new orders from Shoprite and check them"
                  }
                  onClick={onFetch}
                >
                  <Download />
                  {working === "fetch" ? "Fetching and checking… (can take minutes)" : "Fetch orders"}
                </button>
              )}
            </div>
          </div>

          {inbox?.ready && (
            orders.length === 0 ? (
              <div className="p-3 text-sm text-gray-500">
                No open orders{terms.length ? " match your search" : ""}.
                {isAdmin && !terms.length && " Use Fetch orders to download new ones."}
                {" "}Older orders are under Find orders.
              </div>
            ) : (
              <div className="overflow-auto max-h-[70vh]">
                <table className="w-full text-xs border-collapse">
                  <thead className="bg-gray-100 sticky top-0 z-10">
                    <tr className="text-left text-gray-700 border-b border-gray-300">
                      {canAck && (
                        <th className="px-2 py-1.5 w-6">
                          <input
                            type="checkbox"
                            title="Select all not yet acknowledged"
                            checked={ackable.length > 0 && ackable.every((o) => selected.has(o.id))}
                            onChange={(e) =>
                              setSelected(e.target.checked ? new Set(ackable.map((o) => o.id)) : new Set())
                            }
                          />
                        </th>
                      )}
                      <th className="px-2 py-1.5 font-semibold">Order No.</th>
                      <th className="px-2 py-1.5 font-semibold" title="Shoprite's branch (ship-to) number and name">
                        Their Store
                      </th>
                      <th className="px-2 py-1.5 font-semibold" title="Our customer with that store code">
                        Our Customer
                      </th>
                      <th className="px-2 py-1.5 font-semibold">Delivery</th>
                      <th className="px-2 py-1.5 font-semibold text-right">Lines</th>
                      <th className="px-2 py-1.5 font-semibold text-right">Total Incl</th>
                      <th className="px-2 py-1.5 font-semibold">Status</th>
                      <th className="px-2 py-1.5 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  {orders.map((o) => (
                  <OpenOrder
                    key={o.id}
                    o={o}
                    busy={busy}
                    canAck={canAck}
                    selected={selected.has(o.id)}
                    onToggle={() => toggle(o.id)}
                    expanded={expanded.has(o.id)}
                    onExpand={() => setExpanded((s) => {
                      const next = new Set(s);
                      if (next.has(o.id)) next.delete(o.id);
                      else next.add(o.id);
                      return next;
                    })}
                    onFix={(line) => setFixing({ order: o, line: line ?? null })}
                    onOpen={() => onOpen(o.id)}
                    onDismiss={isSupervisor ? () => { setDismissing(o); setDismissNote(""); } : undefined}
                  />
                  ))}
                </table>
              </div>
            )
          )}
        </>
      )}

      {/* Fix here: the order screen, showing the lines needing attention,
          in a window over the inbox (same fixes, review and create). */}
      {fixing && (
        <div className="modal-backdrop modal-backdrop--sheet">
          <div className="modal-sheet flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-200 text-sm">
              <span className="font-semibold">Shoprite order {fixing.order.order_number}</span>
              <span className="text-gray-600">
                <span className="font-mono">{fixing.order.store_code}</span> {fixing.order.store_name}
                {" · "}deliver {dmy(fixing.order.delivery_date)} · {fixing.order.lines} lines
              </span>
              <button
                className="btn btn-secondary btn-sm ml-auto"
                onClick={() => { const id = fixing.order.id; setFixing(null); onOpen(id); }}
                title="Close this window and open the whole order"
              >
                Open full order
              </button>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => { setFixing(null); load(); }}
                title="Close"
              >
                <X className="w-4 h-4" /> Close
              </button>
            </div>
            <div className="flex-1 overflow-auto p-3">
              {renderFix(fixing.order.id, () => { setFixing(null); load(); }, fixing.line)}
            </div>
          </div>
        </div>
      )}

      {(dismissing || dismissingAll) && (
        <div className="modal-backdrop" {...backdropClose(closeDismiss)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">
              {dismissingAll
                ? `Dismiss ${orders.length} Open Shoprite Order${orders.length === 1 ? "" : "s"}`
                : `Dismiss Shoprite Order ${dismissing?.order_number}`}
            </h2>
            <p className="modal-body">
              {dismissingAll
                ? `Every open order in the list as shown${terms.length ? " (matching your search)" : ""} leaves the open list. `
                : "It leaves the open list. "}
              Nothing is sent to Shoprite, and dismissed orders can be reopened from Find orders.
            </p>
            <textarea
              className="input w-full"
              rows={3}
              maxLength={400}
              placeholder="Reason (required)"
              value={dismissNote}
              onChange={(e) => setDismissNote(e.target.value)}
            />
            <div className="flex gap-2 justify-end mt-3">
              <button className="btn btn-secondary" onClick={closeDismiss}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={!dismissNote.trim()} onClick={onDismiss}>
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** One open order: a single summary line; the arrow opens what checking it
 *  found (order problems, Fix here / Open full order) and its problem lines
 *  in the order screen's columns. */
function OpenOrder({
  o, busy, canAck, selected, onToggle, expanded, onExpand, onFix, onOpen, onDismiss,
}: {
  o: EdiOrder;
  busy: boolean;
  canAck: boolean;
  selected: boolean;
  onToggle: () => void;
  expanded: boolean;
  onExpand: () => void;
  /** Fix here; `line` = the problem line clicked (scrolled to). */
  onFix: (line?: number) => void;
  onOpen: () => void;
  onDismiss?: () => void;
}) {
  const c = o.check;
  const lines = c?.lines ?? [];
  const issues = [
    ...(c?.error ? [{ message: c.error, blocking: true }] : []),
    ...(c?.issues ?? []),
  ];
  const inReview = (c?.pending_reviews ?? []).length > 0;
  const cols = canAck ? 9 : 8;
  const icon = "inline-flex h-6 w-6 items-center justify-center rounded border transition-colors disabled:opacity-50";
  return (
    // One tbody per order: its summary row and (opened) its details row.
    <tbody className={`border-b border-gray-200 ${expanded ? "bg-gray-50" : ""}`}>
      <tr className="align-top">
        {canAck && (
          <td className="px-2 py-1.5">
            <input type="checkbox" checked={selected} disabled={!!o.acknowledged_at} onChange={onToggle} />
          </td>
        )}
        <td className="px-2 py-1.5 whitespace-nowrap">
          <button
            className="flex items-center gap-1 font-mono font-semibold text-blue-800 hover:underline"
            onClick={onExpand}
            title={expanded ? "Hide the lines" : "Show the lines needing attention"}
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            {o.order_number}
          </button>
        </td>
        <td className="px-2 py-1.5">
          <span className="block max-w-[14rem] truncate" title={`${o.store_code} ${o.store_name}`}>
            <span className="font-mono">{o.store_code}</span> {o.store_name}
          </span>
        </td>
        <td className="px-2 py-1.5">
          {c?.account ? (
            <span className="block max-w-[16rem] truncate" title={`${c.account} ${c.name ?? ""}`}>
              <span className="font-mono font-semibold">{c.account}</span> {c.name}
            </span>
          ) : <span className="text-amber-700">—</span>}
        </td>
        <td className="px-2 py-1.5 whitespace-nowrap">{dmy(o.delivery_date)}</td>
        <td className="px-2 py-1.5 text-right">{o.lines}</td>
        <td className="px-2 py-1.5 text-right whitespace-nowrap">
          {o.total_incl != null ? fmtCurrency(o.total_incl) : "—"}
        </td>
        <td className="px-2 py-1.5">
          <OrderStatusCell o={o} inReview={inReview} issues={issues} />
        </td>
        {/* Actions: small icon buttons, always on the order's own row. */}
        <td className="px-2 py-1 text-right whitespace-nowrap">
          <span className="inline-flex items-center gap-1">
            <button
              className={`${icon} border-blue-600 bg-blue-600 text-white hover:bg-blue-700`}
              disabled={busy}
              onClick={() => onFix()}
              title="Fix the order"
              aria-label="Fix here"
            >
              <Wrench className="w-3.5 h-3.5" />
            </button>
            <button
              className={`${icon} border-gray-300 bg-white text-gray-700 hover:border-blue-400 hover:bg-blue-50`}
              disabled={busy}
              onClick={onOpen}
              title="Open the full order"
              aria-label="Open the full order"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
            {onDismiss && (
              <button
                className={`${icon} border-transparent text-gray-500 hover:border-gray-300 hover:bg-gray-50`}
                onClick={onDismiss}
                title="Dismiss the order"
                aria-label="Dismiss"
              >
                <XCircle className="w-3.5 h-3.5" />
              </button>
            )}
          </span>
        </td>
      </tr>

      {expanded && (
        <tr>
          <td colSpan={cols} className="pl-8 pr-3 py-1.5">
            {lines.length > 0 ? (
              <ProblemLines lines={lines} />
            ) : (
              <span className="text-xs text-gray-600">
                {!c ? "Not checked yet: use Re-check open orders." : "No lines need attention."}
              </span>
            )}
          </td>
        </tr>
      )}
    </tbody>
  );
}

/** The lines needing attention, in the order screen's columns (the
 *  essential ones; the price and pack choices are made in Fix here). Long
 *  texts are cut to one line (full text on hover) so rows don't grow. The
 *  Status cell is the order's: click it for the reasons. */
function ProblemLines({ lines }: { lines: NonNullable<EdiCheck["lines"]> }) {
  const cut = "block max-w-[16rem] truncate";
  return (
    // width 0 + min-width 100%: this table never widens the open-orders
    // table (which would push the Actions column out of view); it takes the
    // row's width and scrolls sideways itself when it's wider.
    <div
      className="overflow-x-auto rounded border border-gray-200 bg-white"
      style={{ width: 0, minWidth: "100%" }}
    >
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 whitespace-nowrap">
            <th className="text-left px-2 py-1 font-semibold">#</th>
            <th className="text-left px-2 py-1 font-semibold">Their Code / Item</th>
            <th className="text-left px-2 py-1 font-semibold">Their Description</th>
            <th className="text-left px-2 py-1 font-semibold">Our Item</th>
            <th className="text-right px-2 py-1 font-semibold">Qty</th>
            <th className="text-right px-2 py-1 font-semibold">Order Price Incl</th>
            <th className="text-right px-2 py-1 font-semibold">Evolution Incl</th>
            <th className="text-right px-2 py-1 font-semibold">Order Line Incl</th>
            <th className="text-right px-2 py-1 font-semibold">Our Line Incl</th>
            <th className="text-left px-2 py-1 font-semibold">Status</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const ours = l.stock_code ? `${l.stock_code} ${l.stock_description}` : "";
            return (
              <tr key={l.line_no} className="border-b border-gray-100 align-top">
                <td className="px-2 py-1 text-gray-500">{l.line_no}</td>
                <td className="px-2 py-1 font-mono whitespace-nowrap">
                  {l.item_code || "—"}
                  {l.barcode && <div className="text-gray-500">{l.barcode}</div>}
                </td>
                <td className="px-2 py-1">
                  <span className={cut} title={l.description}>{l.description}</span>
                </td>
                <td className="px-2 py-1">
                  {l.stock_code ? (
                    <span className={cut} title={ours}>
                      <span className="font-mono font-semibold">{l.stock_code}</span> {l.stock_description}
                    </span>
                  ) : <span className="text-gray-400">—</span>}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">
                  {fmtQty(l.qty)}
                  {l.doc_pack_size != null && l.doc_pack_qty != null && (
                    <div className="text-gray-500">{l.doc_pack_qty} × {l.doc_pack_size}</div>
                  )}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">
                  {fmtPrice(l.doc_unit_incl)}
                  {l.doc_unit_excl ? <div className="text-gray-500">{fmtPrice(l.doc_unit_excl)} ex</div> : null}
                </td>
                <td
                  className={`px-2 py-1 text-right whitespace-nowrap ${l.needs_review ? "text-red-700 font-semibold" : ""}`}
                  title={l.price_source ? `Our price: ${l.price_source}` : undefined}
                >
                  {l.evo_unit_incl != null ? fmtPrice(l.evo_unit_incl) : "—"}
                  {l.evo_unit_excl != null && (
                    <div className="text-gray-500 font-normal">{fmtPrice(l.evo_unit_excl)} ex</div>
                  )}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">
                  {l.doc_line_incl != null ? fmtNumber(l.doc_line_incl) : "—"}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">
                  {l.line_incl != null ? fmtNumber(l.line_incl) : "—"}
                </td>
                <td className="px-2 py-1 whitespace-nowrap">
                  <LineStatusCell
                    line={{
                      line_no: l.line_no, status: l.status, issues: l.issues, notes: l.notes ?? [],
                      price_differs: !!l.price_differs,
                    } as unknown as ImportLineResult}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The Status column: ONE chip with the order's main state (e.g. "4 lines
 *  need attention"). Everything else (what blocks it, already in Evolution,
 *  acknowledged, sent again, changed) is in the pop-up behind it: click the
 *  chip or the (i), like a line's Status on the order screen. */
function OrderStatusCell({
  o, inReview, issues,
}: {
  o: EdiOrder;
  inReview: boolean;
  issues: { message: string; blocking: boolean }[];
}) {
  const c = o.check;
  const lines = o.problem_lines ?? 0;
  const blocking = issues.filter((i) => i.blocking).length;
  const main: { text: string; cls: string } =
    !c ? { text: "Not checked", cls: "bg-gray-100 text-gray-600" }
      : c.error ? { text: "Check failed", cls: "bg-red-100 text-red-800" }
        : c.needs_customer ? { text: "Choose customer", cls: "bg-amber-100 text-amber-800" }
          : inReview ? { text: `In review #${c.pending_reviews![0]}`, cls: "bg-violet-100 text-violet-800" }
            : o.can_create ? { text: "Ready to create", cls: "bg-green-100 text-green-800" }
              : lines > 0 ? { text: `${lines} line${lines === 1 ? "" : "s"} need attention`, cls: "bg-red-100 text-red-800" }
                : blocking ? { text: "Can't be created", cls: "bg-red-100 text-red-800" }
                  : { text: "Not ready", cls: "bg-amber-100 text-amber-800" };

  // Facts about the order that aren't problems, shown in the pop-up.
  const facts: string[] = [];
  if (!c) facts.push("Not checked yet: use Re-check open orders.");
  if (o.acknowledged_at) facts.push(`Acknowledged to Shoprite${o.acknowledged_by ? ` by ${o.acknowledged_by}` : ""}.`);
  if (o.times_seen > 1) facts.push(`Shoprite sent it ${o.times_seen} times.`);
  if (o.changed) facts.push("Shoprite sent it again with different content.");
  if (o.checked_at) facts.push(`Checked ${o.checked_at.slice(0, 16).replace("T", " ")}.`);

  const chip = (
    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap ${main.cls}`}>
      {main.text}
    </span>
  );
  if (issues.length === 0 && facts.length === 0) return chip;
  return (
    <MenuPopover
      ariaLabel="About this order"
      triggerClass="inline-flex items-center gap-1 whitespace-nowrap rounded hover:opacity-80"
      width={460}
      fit
      trigger={
        <>
          {chip}
          <span className={`inline-flex items-center gap-0.5 text-[10px] font-semibold ${blocking ? "text-red-700" : "text-gray-500"}`}>
            <Info className="w-3.5 h-3.5" />
            {issues.length > 1 && issues.length}
          </span>
        </>
      }
    >
      <div className="font-semibold text-gray-800 mb-1">Order {o.order_number}</div>
      <ul className="space-y-1">
        {lines > 0 && (
          <li className="text-red-700">• {lines} line{lines === 1 ? "" : "s"} need attention (open the row to see them).</li>
        )}
        {issues.map((i, k) => (
          <li key={k} className={i.blocking ? "text-red-700" : "text-amber-700"}>• {i.message}</li>
        ))}
        {facts.map((f, k) => (
          <li key={`f${k}`} className="text-gray-600">• {f}</li>
        ))}
      </ul>
    </MenuPopover>
  );
}

/** Find orders: by order / delivery date range, status and text. */
function EdiFind({
  onOpen, busy, isSupervisor, onChanged,
}: {
  onOpen: (id: number) => void;
  busy: boolean;
  isSupervisor: boolean;
  onChanged: () => void;
}) {
  const weekAgo = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  })();
  const [dateField, setDateField] = useState<"order" | "delivery">("order");
  const [from, setFrom] = useState(weekAgo);
  const [to, setTo] = useState(today());
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<"ALL" | "OPEN" | "CREATED" | "DISMISSED">("ALL");
  const [offset, setOffset] = useState(0);
  const [found, setFound] = useState<EdiSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const PAGE = 200;

  async function run(at = 0) {
    setLoading(true);
    setError(null);
    try {
      setFound(await api.searchEdiOrders({ date_field: dateField, date_from: from, date_to: to, q, status, offset: at }));
      setOffset(at);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not search the orders"));
    } finally {
      setLoading(false);
    }
  }

  async function reopen(o: EdiOrder) {
    try {
      await api.reopenEdiOrder(o.id);
      await run(offset);
      onChanged();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not reopen the order"));
    }
  }

  return (
    <div>
      <form
        className="edi-toolbar"
        onSubmit={(e) => { e.preventDefault(); run(0); }}
      >
        <select
          className="input"
          value={dateField}
          onChange={(e) => setDateField(e.target.value as "order" | "delivery")}
        >
          <option value="order">Order date</option>
          <option value="delivery">Delivery date</option>
        </select>
        <span className="text-xs text-gray-600">from</span>
        <div className="edi-date"><DateInput value={from} onChange={setFrom} /></div>
        <span className="text-xs text-gray-600">to</span>
        <div className="edi-date"><DateInput value={to} onChange={setTo} /></div>
        <input
          className="input edi-search"
          type="search"
          placeholder="Order no., store, customer, our order…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          className="input"
          value={status}
          onChange={(e) => setStatus(e.target.value as typeof status)}
        >
          <option value="ALL">Any status</option>
          <option value="OPEN">Open</option>
          <option value="CREATED">Created</option>
          <option value="DISMISSED">Dismissed</option>
        </select>
        <button className="btn btn-primary btn-sm" type="submit" disabled={loading || !from || !to}>
          <Search /> {loading ? "Searching…" : "Search"}
        </button>
      </form>

      {error && (
        <div className="m-3 p-2 rounded border border-red-300 bg-red-50 text-sm text-red-800">{error}</div>
      )}
      {!found ? (
        <div className="p-3 text-sm text-gray-500">
          Choose the dates (and anything else) and press Search.
        </div>
      ) : found.orders.length === 0 ? (
        <div className="p-3 text-sm text-gray-500">No orders found.</div>
      ) : (
        <>
          <div className="overflow-auto max-h-[65vh]">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-gray-100 sticky top-0">
                <tr className="text-left">
                  <th className="p-1">Order No.</th>
                  <th className="p-1">Store</th>
                  <th className="p-1">Customer</th>
                  <th className="p-1">Order Date</th>
                  <th className="p-1">Delivery</th>
                  <th className="p-1 text-right">Lines</th>
                  <th className="p-1 text-right">Total Incl</th>
                  <th className="p-1">Status</th>
                  <th className="p-1" />
                </tr>
              </thead>
              <tbody>
                {found.orders.map((o) => (
                  <tr key={o.id} className="border-t border-gray-200">
                    <td className="p-1 font-mono">{o.order_number}</td>
                    <td className="p-1"><span className="font-mono">{o.store_code}</span> {o.store_name}</td>
                    <td className="p-1">{o.customer_account || o.check_account || "—"}</td>
                    <td className="p-1">{dmy(o.order_date)}</td>
                    <td className="p-1">{dmy(o.delivery_date)}</td>
                    <td className="p-1 text-right">{o.lines}</td>
                    <td className="p-1 text-right">{o.total_incl != null ? fmtCurrency(o.total_incl) : "—"}</td>
                    <td className="p-1">
                      {o.status === "CREATED" ? (
                        <span className="text-green-700 font-semibold">Created {o.order_num}</span>
                      ) : o.status === "DISMISSED" ? (
                        <span className="text-gray-500" title={`${o.status_by}: ${o.status_note}`}>Dismissed</span>
                      ) : (
                        <span className="text-blue-700 font-semibold">Open</span>
                      )}
                    </td>
                    <td className="p-1 whitespace-nowrap text-right">
                      {o.status !== "DISMISSED" && (
                        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onOpen(o.id)}>
                          Open
                        </button>
                      )}
                      {isSupervisor && o.status === "DISMISSED" && (
                        <button className="btn btn-ghost btn-sm ml-1" onClick={() => reopen(o)}>
                          Reopen
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-gray-600 border-t">
            Showing {offset + 1}–{offset + found.orders.length} of {found.total}
            <button
              className="btn btn-secondary btn-sm ml-auto"
              disabled={loading || offset === 0}
              onClick={() => run(Math.max(0, offset - PAGE))}
            >
              Previous
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={loading || offset + found.orders.length >= found.total}
              onClick={() => run(offset + PAGE)}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function dmy(iso: string | null | undefined): string {
  if (!iso) return "—";
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}
