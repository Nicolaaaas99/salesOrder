import { DEAL_STYLE, dealKindOf } from "../utils/dealStyle";
import { Fragment } from "react";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { fmtNumber, fmtQty } from "../utils/format";
import { fmtPrice } from "../utils/price";

/**
 * Shared pieces for orders charged a wrong price: the Price Alerts page and
 * the batch page's order pop-ups. Same look as the Order Assistant's orders
 * pop-up (OrdersModal): grey header row, dd/mm/yy dates, "View" link.
 *
 * Price Alerts lines (2026-12-14): unit prices on the order's own side (excl
 * for an exclusive order), each side's line total as Evolution rounds it,
 * and Difference = charged line - expected line, incl VAT: what reaches the
 * invoice (above 0 the customer pays too much). The batch page's pop-ups
 * still show unit prices incl and qty x (charged - compared), as before.
 */

export type AlertLineLike = {
  order_id?: number;
  order_num: string;
  invoice_num?: string | null;
  delivery_date: string | null;
  account: string;
  customer: string;
  price_list: string;
  stock_code: string;
  description: string;
  warehouse?: string;
  qty: number;
  charged: number;
  /** What it's compared with: the right price, or Evolution's price then. */
  compare: number | null;
  line_difference: number | null;
  /** Price Alerts (2026-12-14): how the difference is worked out. The order
   *  is priced exclusive (unit excl -> line excl + VAT) or inclusive (unit
   *  incl -> line incl); each side's line total, as Evolution rounds it. */
  tax_inclusive?: boolean;
  tax_rate?: number;
  charged_excl?: number;
  compare_excl?: number | null;
  charged_line?: { excl: number | null; vat: number | null; incl: number };
  expected_line?: { excl: number | null; vat: number | null; incl: number };
  batch_id?: number | null;
  source?: "batch" | "cancelled" | "deal" | "early";
  line_id?: number;
  status?: string | null;
  credit_note_no?: string | null;
  note?: string | null;
  closed_by?: string | null;
  username?: string;
  at?: string;
};

export type AlertOrder<L extends AlertLineLike = AlertLineLike> = {
  key: string;
  order_id?: number;
  order_num: string;
  invoice_num?: string | null;
  delivery_date: string | null;
  account: string;
  customer: string;
  lines: L[];
  difference: number;
  username?: string;
  at?: string;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function groupAlertLines<L extends AlertLineLike>(lines: L[]): AlertOrder<L>[] {
  const map = new Map<string, AlertOrder<L>>();
  lines.forEach((l) => {
    const key = l.invoice_num || l.order_num;
    let o = map.get(key);
    if (!o) {
      o = {
        key,
        order_id: l.order_id,
        order_num: l.order_num,
        invoice_num: l.invoice_num,
        delivery_date: l.delivery_date,
        account: l.account,
        customer: l.customer,
        lines: [],
        difference: 0,
        username: l.username,
        at: l.at,
      };
      map.set(key, o);
    }
    o.lines.push(l);
    o.difference += l.line_difference ?? 0;
  });
  return [...map.values()].map((o) => ({ ...o, difference: round2(o.difference) }));
}

/** dd/mm/yy, like the Order Assistant's orders pop-up. */
export function fmtDmy(iso: string | null | undefined): string {
  if (!iso) return "—";
  const [y, m, d] = iso.slice(0, 10).split("-");
  return y && m && d ? `${d}/${m}/${y.slice(2)}` : iso;
}

/** Difference cell. `alert`: red = overcharged, amber = undercharged. */
export function DiffCell({
  value,
  alert,
  className = "px-3 py-1.5",
}: {
  value: number | null;
  alert: boolean;
  className?: string;
}) {
  if (value == null) return <td className={`${className} text-right text-gray-400`}>—</td>;
  const cls = !alert
    ? "text-gray-700"
    : value > 0
      ? "text-red-700"
      : value < 0
        ? "text-amber-700"
        : "text-gray-700";
  const tip = !alert
    ? undefined
    : value > 0
      ? "Overcharged: the customer paid too much"
      : value < 0
        ? "Undercharged: the customer paid too little"
        : undefined;
  return (
    <td className={`${className} text-right font-mono font-semibold whitespace-nowrap ${cls}`} title={tip}>
      {value > 0 ? "+" : ""}
      {fmtNumber(value)}
    </td>
  );
}

/** How a line total is worked out, as Evolution rounds it (hover text):
 *  "6 × 9,21667 excl = 55,30 + VAT 8,30 = 63,60" / "6 × 10,59915 incl = 63,59". */
function working(
  qty: number,
  unit: number,
  t: { excl: number | null; vat: number | null; incl: number },
  excl: boolean,
  rate?: number,
): string {
  if (excl && t.excl != null && t.vat != null)
    return `${fmtQty(qty)} × ${fmtPrice(unit)} excl = ${fmtNumber(t.excl)}\n+ VAT ${rate ?? 15}% ${fmtNumber(t.vat)}\n= ${fmtNumber(t.incl)} incl`;
  return `${fmtQty(qty)} × ${fmtPrice(unit)} incl = ${fmtNumber(t.incl)}`;
}

/** One order's lines (inside an expanded row). */
export function AlertLinesTable<L extends AlertLineLike>({
  lines,
  compareLabel,
  alert,
  selectable,
  selected,
  onToggle,
}: {
  lines: L[];
  compareLabel: string;
  alert: boolean;
  selectable?: (l: L) => boolean;
  selected?: Set<number>;
  onToggle?: (lineId: number) => void;
}) {
  const showSelect = !!selectable && !!onToggle;
  // Price Alerts lines carry their line totals: show the working (2026-12-14).
  const worked = lines.some((l) => l.charged_line);
  const th = "px-2 py-1 font-semibold";
  return (
    <table className="w-full text-xs border-collapse">
      <thead>
        <tr className="text-gray-600">
          {showSelect && <th className="w-6"></th>}
          <th className={`text-left ${th}`}>Item</th>
          <th className={`text-left ${th}`}>Price List</th>
          <th className={`text-left ${th}`}>Whse</th>
          <th className={`text-right ${th}`}>Qty</th>
          {worked ? (
            <>
              <th
                className={`text-right ${th}`}
                title="The unit price on the order, on the side the order is priced: excl for an exclusive order, incl for an inclusive one"
              >
                Charged (Unit)
              </th>
              <th
                className={`text-right ${th}`}
                title={alert ? "The unit price this customer should pay on the delivery date, from the source tagged on the right (price list, customer deal or group deal), same side as Charged." : undefined}
              >
                Expected (Unit)
              </th>
              <th className={`text-right ${th}`} title="Qty x charged unit, as Evolution rounds it (hover a figure for the working)">
                Charged Line (Incl)
              </th>
              <th className={`text-right ${th}`} title="Qty x expected unit, as Evolution rounds it (hover a figure for the working)">
                Expected Line (Incl)
              </th>
            </>
          ) : (
            <>
              <th className={`text-right ${th}`}>Charged (Incl)</th>
              <th
                className={`text-right ${th}`}
                title={alert ? "The unit price this customer should pay on the delivery date, from the source tagged on the right (price list, customer deal or group deal). 5 decimals, as Evolution stores it." : undefined}
              >
                {compareLabel}
              </th>
            </>
          )}
          <th className={`text-right ${th}`} title={worked ? "Charged line − expected line, incl VAT: what reaches the invoice" : undefined}>
            Difference (Incl)
          </th>
          <th className={`text-left ${th}`}></th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l, i) => {
          const canPick = showSelect && l.line_id != null && selectable!(l);
          return (
            <tr key={l.line_id ?? i} className="border-t border-gray-200">
              {showSelect && (
                <td className="px-2 py-1">
                  {canPick && (
                    <input
                      type="checkbox"
                      checked={selected?.has(l.line_id!) ?? false}
                      onChange={() => onToggle!(l.line_id!)}
                    />
                  )}
                </td>
              )}
              <td className="px-2 py-1">
                <span className="font-mono">{l.stock_code}</span> {l.description}
              </td>
              <td className="px-2 py-1 whitespace-nowrap">{l.price_list}</td>
              <td className="px-2 py-1 whitespace-nowrap font-mono">{l.warehouse || "—"}</td>
              <td className="px-2 py-1 text-right font-mono">{fmtQty(l.qty)}</td>
              {worked && l.charged_line && l.expected_line ? (
                (() => {
                  const excl = l.tax_inclusive === false;
                  const side = excl ? "excl" : "incl";
                  const unitC = excl ? l.charged_excl ?? l.charged : l.charged;
                  const unitE = excl ? l.compare_excl ?? l.compare : l.compare;
                  const tag = <span className="ml-1 font-sans text-[10px] text-gray-400">{side}</span>;
                  return (
                    <>
                      <td className="px-2 py-1 text-right font-mono whitespace-nowrap">
                        {fmtPrice(unitC)}
                        {tag}
                      </td>
                      <td className="px-2 py-1 text-right font-mono whitespace-nowrap">
                        {unitE != null ? fmtPrice(unitE) : "—"}
                        {tag}
                      </td>
                      <td className="px-2 py-1 text-right font-mono" title={working(l.qty, unitC, l.charged_line, excl, l.tax_rate)}>
                        {fmtNumber(l.charged_line.incl)}
                      </td>
                      <td
                        className="px-2 py-1 text-right font-mono"
                        title={unitE != null ? working(l.qty, unitE, l.expected_line, excl, l.tax_rate) : undefined}
                      >
                        {fmtNumber(l.expected_line.incl)}
                      </td>
                    </>
                  );
                })()
              ) : (
                <>
                  <td className="px-2 py-1 text-right font-mono">{fmtPrice(l.charged)}</td>
                  <td className="px-2 py-1 text-right font-mono">{l.compare != null ? fmtPrice(l.compare) : "—"}</td>
                </>
              )}
              <DiffCell value={l.line_difference} alert={alert} className="px-2 py-1" />
              <td className="px-2 py-1 text-gray-500 whitespace-nowrap">
                {l.source === "cancelled" && (
                  <span title="This price came from a batch that was cancelled or taken back to draft">
                    batch #{l.batch_id} cancelled
                  </span>
                )}
                {l.source === "early" && (
                  <span title="Evolution already had this batch's new price (updated before its effective date); this delivery is before it starts, so the old price is right">
                    batch #{l.batch_id} not started yet
                  </span>
                )}
                {l.source !== "cancelled" && l.source !== "early" && l.batch_id != null && <span>batch #{l.batch_id}</span>}
                {l.source === "deal" && (() => {
                  const k = dealKindOf(l.price_list);
                  return k ? (
                    <span
                      className={`rounded border px-1 text-[10px] font-semibold ${DEAL_STYLE[k].chip}`}
                      title="A volume discount deal covers this delivery date: the right price is the deal price"
                    >
                      {DEAL_STYLE[k].label.toLowerCase()}
                    </span>
                  ) : null;
                })()}
                {l.status && (
                  <span className="ml-2 rounded border border-gray-300 bg-gray-100 px-1 text-[10px] uppercase">
                    {l.status === "CREDITED" ? `credited ${l.credit_note_no ?? ""}` : l.status.toLowerCase()}
                  </span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Orders table: one row per order (or invoice), click to show its lines. */
export function AlertOrdersTable<L extends AlertLineLike>({
  orders,
  expanded,
  onToggleExpand,
  onView,
  compareLabel,
  alert,
  showInvoice,
  showSavedBy,
  hideCustomer,
  renderActions,
  renderLines,
}: {
  orders: AlertOrder<L>[];
  expanded: Set<string>;
  onToggleExpand: (key: string) => void;
  onView?: (orderNum: string) => void;
  compareLabel: string;
  alert: boolean;
  showInvoice?: boolean;
  showSavedBy?: boolean;
  /** Inside a customer branch of a tree: the customer is already shown above. */
  hideCustomer?: boolean;
  /** Extra buttons per order (e.g. Mark credited). */
  renderActions?: (o: AlertOrder<L>) => React.ReactNode;
  /** Custom lines table (defaults to AlertLinesTable). */
  renderLines?: (o: AlertOrder<L>) => React.ReactNode;
}) {
  const th = "px-3 py-1.5 font-semibold";
  const cols = 6 + (showInvoice ? 1 : 0) + (showSavedBy ? 1 : 0) - (hideCustomer ? 1 : 0);
  // Footer: the label spans every column before Difference.
  const labelSpan = 4 + (showInvoice ? 1 : 0) - (hideCustomer ? 1 : 0);
  const total = round2(orders.reduce((s, o) => s + o.difference, 0));
  const over = round2(orders.reduce((s, o) => s + o.lines.reduce((a, l) => a + Math.max(0, l.line_difference ?? 0), 0), 0));
  const under = round2(orders.reduce((s, o) => s + o.lines.reduce((a, l) => a + Math.min(0, l.line_difference ?? 0), 0), 0));
  return (
    <table className="w-full text-xs border-collapse">
      <thead className="bg-gray-100 sticky top-0 z-10">
        <tr className="text-gray-700 border-b border-gray-300">
          {showInvoice && <th className={`text-left ${th}`}>Invoice #</th>}
          <th className={`text-left ${th}`}>Order #</th>
          {!hideCustomer && <th className={`text-left ${th}`}>Customer</th>}
          <th className={`text-left ${th}`}>Delivery</th>
          <th className={`text-right ${th}`}>Lines</th>
          <th className={`text-right ${th}`}>Difference (Incl)</th>
          {showSavedBy && <th className={`text-left ${th}`}>Saved by</th>}
          <th className="w-40"></th>
        </tr>
      </thead>
      <tbody>
        {orders.map((o) => {
          const isOpen = expanded.has(o.key);
          return (
            <Fragment key={o.key}>
              <tr
                className="border-b border-gray-100 hover:bg-blue-50 cursor-pointer"
                onClick={() => onToggleExpand(o.key)}
                title="Show the lines"
              >
                {showInvoice && (
                  <td className="px-3 py-1.5 font-mono text-gray-800 whitespace-nowrap">
                    {isOpen ? (
                      <ChevronDown className="inline w-3 h-3 mr-1 text-gray-500" />
                    ) : (
                      <ChevronRight className="inline w-3 h-3 mr-1 text-gray-500" />
                    )}
                    {o.invoice_num}
                  </td>
                )}
                <td className="px-3 py-1.5 font-mono text-gray-800 whitespace-nowrap">
                  {!showInvoice &&
                    (isOpen ? (
                      <ChevronDown className="inline w-3 h-3 mr-1 text-gray-500" />
                    ) : (
                      <ChevronRight className="inline w-3 h-3 mr-1 text-gray-500" />
                    ))}
                  {o.order_num}
                </td>
                {!hideCustomer && (
                  <td className="px-3 py-1.5 text-gray-700 truncate max-w-[18rem]" title={o.customer}>
                    <span className="font-mono">{o.account}</span> · {o.customer || "—"}
                  </td>
                )}
                <td className="px-3 py-1.5 text-gray-700 whitespace-nowrap font-mono">{fmtDmy(o.delivery_date)}</td>
                <td className="px-3 py-1.5 text-right text-gray-700">{o.lines.length}</td>
                <DiffCell value={o.difference} alert={alert} />
                {showSavedBy && (
                  <td className="px-3 py-1.5 text-gray-700 whitespace-nowrap">
                    {o.username}
                    {o.at ? ` · ${new Date(o.at).toLocaleString("en-ZA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}
                  </td>
                )}
                <td className="px-3 py-1.5 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                  {renderActions?.(o)}
                  {onView && (
                    <button
                      onClick={() => onView(o.order_num)}
                      className="ml-2 inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 underline"
                    >
                      <ExternalLink className="w-3 h-3" />
                      View
                    </button>
                  )}
                </td>
              </tr>
              {isOpen && (
                <tr className="border-b border-gray-200 bg-gray-50">
                  <td colSpan={cols} className="px-3 py-1.5">
                    {renderLines ? renderLines(o) : <AlertLinesTable lines={o.lines} compareLabel={compareLabel} alert={alert} />}
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
      <tfoot>
        <tr className="border-t border-gray-300 bg-gray-50">
          <td className="px-3 py-1.5 font-semibold text-gray-700" colSpan={labelSpan}>
            {orders.length} {showInvoice ? "invoice" : "order"}
            {orders.length === 1 ? "" : "s"}
            {alert && (over !== 0 || under !== 0) && (
              <span className="ml-3 font-normal">
                {over !== 0 && <span className="text-red-700">overcharged {fmtNumber(over)}</span>}
                {over !== 0 && under !== 0 && " · "}
                {under !== 0 && <span className="text-amber-700">undercharged {fmtNumber(-under)}</span>}
              </span>
            )}
          </td>
          <DiffCell value={total} alert={alert} />
          <td colSpan={cols - labelSpan - 1}></td>
        </tr>
      </tfoot>
    </table>
  );
}
