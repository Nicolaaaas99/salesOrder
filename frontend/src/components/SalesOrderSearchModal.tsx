import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { SalesOrderSearchResult } from "../api/types";
import { CustomerPicker } from "./CustomerPicker";
import { DateInput } from "./DateInput";
import { OrderSummaryModal } from "./OrderSummaryModal";
import { fmtCurrency } from "../utils/format";
import { useAuth } from "../context/AuthContext";

type Props = {
  onClose: () => void;
  onSelect: (order: SalesOrderSearchResult) => void;
};

const FILTERS_STORAGE_PREFIX = "salesOrderSearchFilters:";
const ANON_USER_KEY = "__anon__";

function storageKeyFor(username: string | null): string {
  return FILTERS_STORAGE_PREFIX + (username && username.trim() ? username : ANON_USER_KEY);
}

type StateFilter = "all" | "unprocessed" | "partial" | "archived" | "cancelled";

const STATE_FILTER_TO_IDS: Record<StateFilter, number[] | undefined> = {
  all:          undefined,  // backend default: Unprocessed + Partial + Archived + Cancelled
  unprocessed:  [1],
  partial:      [3],
  archived:     [4],
  cancelled:    [7],
};

/** One row per order AND state: a split order's archived original and its
 *  partly-processed copy share the order number (2026-12-14: clicking one
 *  selected both). */
const rowKey = (r: SalesOrderSearchResult) => `${r.order_no}|${r.doc_state}`;

type StoredFilters = {
  account: string;
  orderNo: string;
  extOrder: string;
  description: string;
  dateFrom: string;
  dateTo: string;
  state: StateFilter;
};

const EMPTY_FILTERS: StoredFilters = {
  account: "",
  orderNo: "",
  extOrder: "",
  description: "",
  dateFrom: "",
  dateTo: "",
  state: "all",
};

function loadStoredFilters(username: string | null): StoredFilters {
  try {
    const raw = localStorage.getItem(storageKeyFor(username));
    if (!raw) return EMPTY_FILTERS;
    const parsed = JSON.parse(raw);
    const state: StateFilter =
      parsed.state === "unprocessed" ||
      parsed.state === "partial" ||
      parsed.state === "archived" ||
      parsed.state === "cancelled"
        ? parsed.state
        : "all";
    return {
      account: typeof parsed.account === "string" ? parsed.account : "",
      orderNo: typeof parsed.orderNo === "string" ? parsed.orderNo : "",
      extOrder: typeof parsed.extOrder === "string" ? parsed.extOrder : "",
      description: typeof parsed.description === "string" ? parsed.description : "",
      dateFrom: typeof parsed.dateFrom === "string" ? parsed.dateFrom : "",
      dateTo: typeof parsed.dateTo === "string" ? parsed.dateTo : "",
      state,
    };
  } catch {
    return EMPTY_FILTERS;
  }
}

function fmtDmy(iso: string | null): string {
  if (!iso) return "";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

export function SalesOrderSearchModal({ onClose, onSelect }: Props) {
  const { username } = useAuth();
  const initial = loadStoredFilters(username);
  const [account, setAccount] = useState(initial.account);
  const [orderNo, setOrderNo] = useState(initial.orderNo);
  const [extOrder, setExtOrder] = useState(initial.extOrder);
  const [description, setDescription] = useState(initial.description);
  const [dateFrom, setDateFrom] = useState(initial.dateFrom);
  const [dateTo, setDateTo] = useState(initial.dateTo);
  const [state, setState] = useState<StateFilter>(initial.state);

  useEffect(() => {
    const filters: StoredFilters = { account, orderNo, extOrder, description, dateFrom, dateTo, state };
    try {
      localStorage.setItem(storageKeyFor(username), JSON.stringify(filters));
    } catch {
      // ignore storage errors (quota, private mode)
    }
  }, [username, account, orderNo, extOrder, description, dateFrom, dateTo, state]);

  const [results, setResults] = useState<SalesOrderSearchResult[] | null>(null);
  const [selected, setSelected] = useState<SalesOrderSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Monotonic request id so that if the user clicks Find rapidly with
  // different filters, only the LATEST response wins — any earlier in-flight
  // response is discarded instead of overwriting the newer results.
  const searchSeqRef = useRef(0);

  // Clear visible results whenever the Status filter changes so the rep can't
  // mistake stale rows (from a previous filter choice) for the new filter's
  // output. Other filter fields are text inputs that don't ambiguously
  // "redefine the scope"; only the status is swapped like this.
  useEffect(() => {
    setResults(null);
    setSelected(null);
    setErrorMsg(null);
  }, [state]);

  async function runSearch() {
    const seq = ++searchSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    setResults(null);        // blank out stale rows while fetching
    setSelected(null);
    try {
      const data = await api.searchSalesOrders({
        account: account || undefined,
        order_no: orderNo || undefined,
        ext_order: extOrder || undefined,
        description: description || undefined,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        states: STATE_FILTER_TO_IDS[state],
      });
      if (seq !== searchSeqRef.current) return;    // a newer search has started
      setResults(data);
    } catch (e: any) {
      if (seq !== searchSeqRef.current) return;
      setErrorMsg(e?.response?.data?.detail ?? e?.message ?? "Search failed");
      setResults([]);
    } finally {
      if (seq === searchSeqRef.current) setLoading(false);
    }
  }

  function clearFilters() {
    setAccount("");
    setOrderNo("");
    setExtOrder("");
    setDescription("");
    setDateFrom("");
    setDateTo("");
    setState("all");
    setResults(null);
    setSelected(null);
    setErrorMsg(null);
  }

  // Unprocessed: Open (to edit). Partly processed / archived / cancelled
  // (2026-12-14): View (read-only, the copy picked) or Load as Template.
  const readOnly = !!selected?.is_archived;
  const [viewing, setViewing] = useState<SalesOrderSearchResult | null>(null);
  const openRow = (r: SalesOrderSearchResult) => (r.is_archived ? setViewing(r) : onSelect(r));

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal modal--wide"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title" style={{ margin: 0 }}>Open Sales Order</h2>
          <button className="modal-close" onClick={onClose} title="Close">×</button>
        </div>

        <div className="search-filters">
          <label>Account</label>
          <CustomerPicker
            value={account}
            onChange={setAccount}
            onSelect={setAccount}
            placeholder="Account code or name"
            onEnter={runSearch}
          />

          <label>Order Number</label>
          <input
            className="input"
            value={orderNo}
            onChange={(e) => setOrderNo(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") runSearch(); }}
          />

          <label>External Order</label>
          <input
            className="input"
            value={extOrder}
            onChange={(e) => setExtOrder(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") runSearch(); }}
          />

          <label>Description</label>
          <input
            className="input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") runSearch(); }}
          />

          <label>Order Date From</label>
          <DateInput value={dateFrom} onChange={setDateFrom} />

          <label>Order Date To</label>
          <DateInput value={dateTo} onChange={setDateTo} />

          <label>Status</label>
          <select
            className="input"
            value={state}
            onChange={(e) => setState(e.target.value as StateFilter)}
          >
            <option value="all">All</option>
            <option value="unprocessed">Unprocessed</option>
            <option value="partial">Partially Processed</option>
            <option value="archived">Archived</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>

        <div className="search-actions">
          <button className="btn btn-secondary" onClick={clearFilters}>Clear</button>
          <button className="btn btn-primary" onClick={runSearch} disabled={loading}>
            {loading ? "Searching…" : "Find"}
          </button>
        </div>

        <div className="search-results">
          {errorMsg && <div className="banner banner-err">{errorMsg}</div>}
          {results === null && !loading && (
            <div className="search-empty">Enter filters (optional) and click Find.</div>
          )}
          {results !== null && results.length === 0 && !loading && (
            <div className="search-empty">No sales orders match.</div>
          )}
          {results !== null && results.length > 0 && (
            <table className="line-grid search-grid">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Customer</th>
                  <th>Order Date</th>
                  <th>Order Number</th>
                  <th>External Order</th>
                  <th>Description</th>
                  <th style={{ textAlign: "right" }}>Total Incl</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <tr
                    key={rowKey(r)}
                    className={
                      "search-row" + (selected && rowKey(selected) === rowKey(r) ? " search-row--selected" : "")
                    }
                    onClick={() => setSelected(r)}
                    onDoubleClick={() => openRow(r)}
                  >
                    <td>{r.customer_account}</td>
                    <td className="ellipsis" title={r.customer_name}>{r.customer_name}</td>
                    <td>{fmtDmy(r.order_date)}</td>
                    <td>{r.order_no}</td>
                    <td>{r.external_order}</td>
                    <td className="ellipsis" title={r.description}>{r.description}</td>
                    <td className="num">{fmtCurrency(r.total_incl)}</td>
                    <td>
                      <span
                        className={
                          "state-badge " +
                          (r.doc_state === 4
                            ? "state-badge--archived"
                            : r.doc_state === 3
                            ? "state-badge--partial"
                            : r.doc_state === 7
                            ? "state-badge--cancelled"
                            : "state-badge--unprocessed")
                        }
                      >
                        {r.doc_state_label}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="search-footer">
          <span className="muted">
            {selected
              ? `Selected: ${selected.order_no} (${selected.doc_state_label})`
              : "Select an order below, then click Open, View or Load as Template."}
          </span>
          <div className="search-footer-actions">
            <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
            {readOnly ? (
              <>
                <button
                  className="btn btn-secondary"
                  onClick={() => selected && setViewing(selected)}
                  title="See the order as it is, read-only"
                >
                  View
                </button>
                <button
                  className="btn btn-primary"
                  onClick={() => selected && onSelect(selected)}
                  title="Start a new order with this order's lines"
                >
                  Load as Template
                </button>
              </>
            ) : (
              <button className="btn btn-primary" onClick={() => selected && onSelect(selected)} disabled={!selected}>
                Open
              </button>
            )}
          </div>
        </div>
        {viewing && (
          <OrderSummaryModal orderNo={viewing.order_no} docState={viewing.doc_state} onClose={() => setViewing(null)} />
        )}
      </div>
    </div>
  );
}
