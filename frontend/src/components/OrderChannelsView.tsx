import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Lightbulb, RefreshCw, XCircle } from "lucide-react";
import { api } from "../api/client";
import type {
  OrderChannel,
  OrderChannelDrillFilter,
  OrderChannelOrder,
  OrderChannelSummary,
  OrderChannelTotals,
} from "../api/types";
import { DateInput } from "./DateInput";
import { OrderSummaryModal } from "./OrderSummaryModal";
import { formatLocalDate, today } from "../utils/date";
import { extractErrorMsg } from "../utils/format";

/** Order Channels: how each corporate group's orders reach Evolution
 *  (imported from the PO PDF, typed into the app, placed from the Order
 *  Assistant, or typed straight into Evolution), with hints on why orders
 *  aren't imported. Loads on open, date change and Refresh only (no timers —
 *  PERFORMANCE.md). Dates are the date the order was CREATED. */

const CHANNELS: OrderChannel[] = [
  "IMPORTED", "SHOPRITE_EDI", "TYPED_IN_APP", "ORDER_ASSISTANT", "EDI", "EVOLUTION", "OTHER_APP",
];
// Shown only when the range has orders in them.
const OPTIONAL_CHANNELS: OrderChannel[] = ["SHOPRITE_EDI", "EDI", "OTHER_APP"];
// Orders that came in through the app's importers: PO PDFs and our own
// Shoprite EDI download (both count towards "Imported %").
const IMPORT_CHANNELS = new Set<OrderChannel>(["IMPORTED", "SHOPRITE_EDI"]);
const CHANNEL_LABEL: Record<OrderChannel, string> = {
  IMPORTED: "Imported",
  SHOPRITE_EDI: "Shoprite EDI (App)",
  TYPED_IN_APP: "Typed In App",
  ORDER_ASSISTANT: "Order Assistant",
  EDI: "EDI / Integration",
  EVOLUTION: "Typed In Evolution",
  OTHER_APP: "App (Old Version)",
};
const CHANNEL_HELP: Record<OrderChannel, string> = {
  IMPORTED: "Imported from the retailer's PO PDF (Order Import)",
  SHOPRITE_EDI:
    "Downloaded from Shoprite's EDI by this app and created through Order Import (not the current EDI provider)",
  TYPED_IN_APP: "Typed by hand into Sales Order Entry",
  ORDER_ASSISTANT: "Placed from the Order Assistant",
  EDI: "Created in Evolution by an automatic process with no person's agent on it (e.g. the current EDI)",
  EVOLUTION: "Typed straight into Evolution by a person, not through this app",
  OTHER_APP: "Placed in this app from an old version (screen not recorded)",
};

type Measure = "orders" | "excl" | "litres";
const MEASURES: { value: Measure; label: string }[] = [
  { value: "orders", label: "Orders" },
  { value: "excl", label: "R Value" },
  { value: "litres", label: "Litres" },
];

const int = new Intl.NumberFormat("en-ZA", { maximumFractionDigits: 0 });
const fmt = (v: number, m: Measure) => (m === "excl" ? `R ${int.format(v)}` : int.format(v));
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "–");

const EMPTY: OrderChannelTotals = { orders: 0, excl: 0, litres: 0 };
function add(acc: OrderChannelTotals, r: OrderChannelTotals) {
  acc.orders += r.orders;
  acc.excl += r.excl;
  acc.litres += r.litres;
}

/** Monday of the ISO week, as "YYYY-MM-DD". */
function weekOf(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  const back = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - back);
  return formatLocalDate(d);
}
const fmtDay = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-ZA", { day: "2-digit", month: "short" });

type Hint = { text: string; drill?: OrderChannelDrillFilter; store?: string };

type Props = {
  onBack?: () => void;
  onOpenOrder?: (orderNo: string) => void;
  /** The Hourly Intake / Order Channels switch, rendered by the parent. */
  tabs: React.ReactNode;
};

export function OrderChannelsView({ onBack, onOpenOrder, tabs }: Props) {
  const [fromDate, setFromDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 27);
    return formatLocalDate(d);
  });
  const [toDate, setToDate] = useState(today());
  const [data, setData] = useState<OrderChannelSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [measure, setMeasure] = useState<Measure>("orders");
  const [storeGroup, setStoreGroup] = useState("");
  const [drill, setDrill] = useState<OrderChannelDrillFilter | null>(null);

  const load = useCallback(async () => {
    if (!fromDate || !toDate) return;
    setLoading(true);
    setError(null);
    try {
      setData(await api.getOrderChannels(fromDate, toDate));
    } catch (e) {
      // Don't leave the previous range's figures under the new dates.
      setData(null);
      setError(extractErrorMsg(e, "Failed to load order channels"));
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate]);

  useEffect(() => {
    load();
  }, [load]);

  const importable = useMemo(() => new Set((data?.importable_groups ?? []).map((g) => g.toLowerCase())), [data]);
  const isImportable = (g: string) => importable.has(g.toLowerCase());

  // group -> channel -> totals
  const matrix = useMemo(() => {
    const m = new Map<string, Map<OrderChannel, OrderChannelTotals>>();
    for (const r of data?.days ?? []) {
      if (!m.has(r.corp_group)) m.set(r.corp_group, new Map());
      const gm = m.get(r.corp_group)!;
      if (!gm.has(r.channel)) gm.set(r.channel, { ...EMPTY });
      add(gm.get(r.channel)!, r);
    }
    return m;
  }, [data]);

  // Importable groups first (in importer order), then the rest A–Z, Non Corporate last.
  const groups = useMemo(() => {
    const all = Array.from(matrix.keys());
    const imp = (data?.importable_groups ?? []).filter((g) => all.includes(g));
    const rest = all
      .filter((g) => !imp.includes(g))
      .sort((a, b) => (a === "Non Corporate" ? 1 : b === "Non Corporate" ? -1 : a.localeCompare(b)));
    return [...imp, ...rest];
  }, [matrix, data]);

  const shownChannels = useMemo(
    () => CHANNELS.filter((c) => !OPTIONAL_CHANNELS.includes(c) || (data?.days ?? []).some((r) => r.channel === c)),
    [data],
  );

  const cell = (g: string, c: OrderChannel) => matrix.get(g)?.get(c)?.[measure] ?? 0;
  const rowTotal = (g: string) => shownChannels.reduce((s, c) => s + cell(g, c), 0);

  // ---------- weekly import share (importable groups) ----------
  const weeks = useMemo(() => {
    const m = new Map<string, Map<string, { imported: number; total: number }>>();
    for (const r of data?.days ?? []) {
      if (!importable.has(r.corp_group.toLowerCase())) continue;
      const w = weekOf(r.date);
      if (!m.has(w)) m.set(w, new Map());
      const wm = m.get(w)!;
      if (!wm.has(r.corp_group)) wm.set(r.corp_group, { imported: 0, total: 0 });
      const t = wm.get(r.corp_group)!;
      t.total += r[measure];
      if (IMPORT_CHANNELS.has(r.channel)) t.imported += r[measure];
    }
    return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [data, measure, importable]);

  // ---------- stores per importable group ----------
  const storeRows = useMemo(() => {
    const m = new Map<string, { account: string; name: string; group: string; by: Map<OrderChannel, number>; total: number }>();
    for (const s of data?.stores ?? []) {
      const key = `${s.corp_group}|${s.account}`;
      if (!m.has(key)) m.set(key, { account: s.account, name: s.name, group: s.corp_group, by: new Map(), total: 0 });
      const row = m.get(key)!;
      row.by.set(s.channel, (row.by.get(s.channel) ?? 0) + s[measure]);
      row.total += s[measure];
    }
    return Array.from(m.values()).sort((a, b) => b.total - a.total);
  }, [data, measure]);

  // ---------- "why not imported" hints ----------
  const hints = useMemo<Hint[]>(() => {
    if (!data) return [];
    const out: Hint[] = [];
    const ordersOf = (g: string, c: OrderChannel) => matrix.get(g)?.get(c)?.orders ?? 0;
    for (const g of data.importable_groups) {
      // EDI orders already arrive automatically, so they aren't an import
      // gap: the import hints only look at the other orders.
      const total = CHANNELS.reduce((s, c) => s + (c === "EDI" ? 0 : ordersOf(g, c)), 0);
      if (total === 0) continue;
      const imported = ordersOf(g, "IMPORTED") + ordersOf(g, "SHOPRITE_EDI");
      if (imported === 0 && total >= 5) {
        out.push({
          text: `${g}: ${int.format(total)} orders (not counting EDI) and none imported. Check whether its stores email PDF POs, and whether the importer reads them.`,
          drill: { corp_group: g },
        });
      }
      const typed = ordersOf(g, "TYPED_IN_APP");
      if (typed >= 5) {
        const who = data.capturers
          .filter((c) => c.corp_group === g && c.channel === "TYPED_IN_APP")
          .sort((a, b) => b.orders - a.orders)
          .slice(0, 3)
          .map((c) => `${c.captured_by} (${c.orders})`)
          .join(", ");
        out.push({
          text: `${g}: ${int.format(typed)} orders typed into Sales Order Entry by hand. These are most likely POs that could be imported. Mostly ${who}.`,
          drill: { corp_group: g, channel: "TYPED_IN_APP" },
        });
      }
      const ordersByStore = new Map<string, { imported: number; total: number }>();
      for (const s of data.stores.filter((x) => x.corp_group === g && x.channel !== "EDI")) {
        const t = ordersByStore.get(s.account) ?? { imported: 0, total: 0 };
        t.total += s.orders;
        if (IMPORT_CHANNELS.has(s.channel)) t.imported += s.orders;
        ordersByStore.set(s.account, t);
      }
      const vals = Array.from(ordersByStore.values());
      const never = vals.filter((t) => t.imported === 0 && t.total >= 3).length;
      const mixed = vals.filter((t) => t.imported > 0 && t.imported < t.total).length;
      if (imported > 0 && never > 0) {
        out.push({
          text: `${g}: ${never} of ${vals.length} stores were never imported, while others were. Compare who handles those stores, or whether they email their POs.`,
          store: g,
        });
      }
      if (mixed > 0) {
        out.push({
          text: `${g}: ${mixed} stores were imported for some orders but not for others. Their POs do arrive as PDFs.`,
          store: g,
        });
      }
    }
    // EDI orders in a group that also has PO imports: worth knowing which
    // stores already come in automatically.
    for (const g of data.importable_groups) {
      const edi = ordersOf(g, "EDI");
      if (edi > 0) {
        out.push({
          text: `${g}: ${edi} orders came in through EDI or another automatic process (no person's agent on them), not through the PO import.`,
          drill: { corp_group: g, channel: "EDI" },
        });
      }
    }
    if (data.oldest_pending_review_at) {
      const hours = (Date.now() - new Date(data.oldest_pending_review_at).getTime()) / 3_600_000;
      if (hours >= 4) {
        out.push({ text: `The oldest imported order waiting for price review has waited ${Math.round(hours)} hours.` });
      }
    }
    return out;
  }, [data, matrix]);

  const storeGroups = (data?.importable_groups ?? []).filter((g) => storeRows.some((s) => s.group === g));
  const activeStoreGroup = storeGroup && storeGroups.includes(storeGroup) ? storeGroup : storeGroups[0] ?? "";

  if (drill && data) {
    return (
      <ChannelDrill
        from={fromDate}
        to={toDate}
        filter={drill}
        onClose={() => setDrill(null)}
        onOpenOrder={onOpenOrder}
      />
    );
  }

  return (
    <div className="h-full bg-gray-50 p-2 overflow-y-auto">
      <div className="max-w-[1600px] mx-auto w-full flex flex-col gap-2">
        <div className="flex items-center gap-3">
          {onBack && (
            <button onClick={onBack} className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800">
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Analytics
            </button>
          )}
          {tabs}
        </div>

        {/* Dates, refresh, measure */}
        <div className="flex items-end gap-3 flex-wrap bg-white border rounded p-2 shadow-sm text-xs">
          <label className="flex flex-col gap-0.5">
            <span className="text-[11px] font-semibold text-gray-600">Created From</span>
            <DateInput
              value={fromDate}
              onChange={(v) => {
                setFromDate(v);
                if (v > toDate) setToDate(v);
              }}
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[11px] font-semibold text-gray-600">Created To</span>
            <DateInput
              value={toDate}
              onChange={(v) => {
                setToDate(v);
                if (v < fromDate) setFromDate(v);
              }}
            />
          </label>
          <button
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold bg-white border rounded-md shadow-sm hover:bg-gray-50 disabled:opacity-60"
            title="Reload the figures"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <span className="text-gray-500">Up to 31 days.</span>
          <div className="ml-auto inline-flex rounded-md border bg-gray-50 p-0.5">
            {MEASURES.map((m) => (
              <button
                key={m.value}
                onClick={() => setMeasure(m.value)}
                className={`px-2.5 py-1 rounded ${measure === m.value ? "bg-white shadow-sm font-semibold text-gray-900" : "text-gray-600"}`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="p-1.5 bg-red-100 border border-red-300 text-red-800 rounded flex items-center text-xs">
            <XCircle className="w-3.5 h-3.5 mr-1 flex-shrink-0" />
            {error}
          </div>
        )}

        {!data ? (
          <div className="h-40 flex items-center justify-center text-sm text-gray-400">
            {loading ? "Loading…" : "No data."}
          </div>
        ) : (
          <>
            {/* Group x channel */}
            <section className="bg-white border rounded shadow-sm p-3">
              <h2 className="text-sm font-semibold text-gray-900 mb-2">Orders By Channel</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-gray-600 border-b">
                      <th className="text-left py-1.5 pr-3 font-semibold">Group</th>
                      {shownChannels.map((c) => (
                        <th key={c} className="text-right py-1.5 px-2 font-semibold" title={CHANNEL_HELP[c]}>
                          {CHANNEL_LABEL[c]}
                        </th>
                      ))}
                      <th className="text-right py-1.5 px-2 font-semibold">Total</th>
                      <th className="text-right py-1.5 px-2 font-semibold" title="Share of all the group's orders imported from the PO PDF (groups with an importer)">
                        Imported %
                      </th>
                      <th className="text-right py-1.5 pl-2 font-semibold" title="Share captured through this app (everything except EDI / Integration and Typed In Evolution)">
                        Through The App %
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((g) => {
                      const total = rowTotal(g);
                      return (
                        <tr key={g} className="border-b last:border-0 hover:bg-gray-50">
                          <td className="py-1.5 pr-3">
                            <button className="text-blue-700 hover:underline font-medium" onClick={() => setDrill({ corp_group: g })}>
                              {g}
                            </button>
                          </td>
                          {shownChannels.map((c) => {
                            const v = cell(g, c);
                            // n/a only when there's genuinely nothing: real imports always show.
                            const na = c === "IMPORTED" && !isImportable(g) && v === 0;
                            return (
                              <td key={c} className="text-right py-1.5 px-2 tabular-nums">
                                {na ? (
                                  <span className="text-gray-400" title="No importer for this group yet">n/a</span>
                                ) : v === 0 ? (
                                  <span className="text-gray-300">0</span>
                                ) : (
                                  <button className="hover:underline" onClick={() => setDrill({ corp_group: g, channel: c })}>
                                    {fmt(v, measure)}
                                    <span className="text-gray-400 ml-1">{pct(v, total)}</span>
                                  </button>
                                )}
                              </td>
                            );
                          })}
                          <td className="text-right py-1.5 px-2 tabular-nums font-semibold">{fmt(total, measure)}</td>
                          <td className="text-right py-1.5 px-2 tabular-nums font-semibold">
                            {isImportable(g) || cell(g, "IMPORTED") + cell(g, "SHOPRITE_EDI") > 0
                              ? pct(cell(g, "IMPORTED") + cell(g, "SHOPRITE_EDI"), total)
                              : <span className="text-gray-400">n/a</span>}
                          </td>
                          <td className="text-right py-1.5 pl-2 tabular-nums">
                            {pct(total - cell(g, "EVOLUTION") - cell(g, "EDI"), total)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-2 flex gap-4 text-xs text-gray-600">
                <span>
                  Waiting for price review: <b className="text-gray-900">{data.pending_reviews}</b>
                  {data.oldest_pending_review_at && (
                    <> (oldest since {new Date(data.oldest_pending_review_at).toLocaleString("en-ZA", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })})</>
                  )}
                </span>
                <span>
                  PDFs uploaded in this range that never became an order: <b className="text-gray-900">{data.pdfs_without_order}</b>
                </span>
              </div>
            </section>

            {/* Why not imported */}
            {hints.length > 0 && (
              <section className="bg-amber-50 border border-amber-200 rounded shadow-sm p-3">
                <h2 className="text-sm font-semibold text-amber-900 mb-1.5 flex items-center gap-1.5">
                  <Lightbulb className="w-4 h-4" />
                  Why Orders Aren't Imported
                </h2>
                <ul className="flex flex-col gap-1 text-xs text-amber-900">
                  {hints.map((h, i) => (
                    <li key={i} className="flex gap-2">
                      <span>•</span>
                      <span>
                        {h.text}{" "}
                        {h.drill && (
                          <button className="text-blue-700 hover:underline" onClick={() => setDrill(h.drill!)}>
                            See orders
                          </button>
                        )}
                        {h.store && (
                          <button className="text-blue-700 hover:underline" onClick={() => setStoreGroup(h.store!)}>
                            See stores below
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Weekly import share */}
            {weeks.length > 0 && (
              <section className="bg-white border rounded shadow-sm p-3">
                <h2 className="text-sm font-semibold text-gray-900 mb-2">
                  Imported % By Week
                  <span className="font-normal text-gray-500"> · the first and last week may be part-weeks</span>
                </h2>
                <table className="text-xs">
                  <thead>
                    <tr className="text-gray-600 border-b">
                      <th className="text-left py-1.5 pr-4 font-semibold">Week Of</th>
                      {(data.importable_groups ?? []).map((g) => (
                        <th key={g} className="text-right py-1.5 px-3 font-semibold">{g}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {weeks.map(([w, wm]) => (
                      <tr key={w} className="border-b last:border-0">
                        <td className="py-1.5 pr-4">{fmtDay(w)}</td>
                        {(data.importable_groups ?? []).map((g) => {
                          const t = wm.get(g);
                          const share = t && t.total > 0 ? t.imported / t.total : null;
                          return (
                            <td key={g} className="py-1.5 px-3">
                              {share === null ? (
                                <span className="text-gray-300 block text-right">–</span>
                              ) : (
                                <div className="flex items-center justify-end gap-1.5">
                                  <div className="w-16 h-1.5 bg-gray-100 rounded">
                                    <div className="h-1.5 bg-blue-600 rounded" style={{ width: `${Math.round(share * 100)}%` }} />
                                  </div>
                                  <span className="tabular-nums w-9 text-right">{Math.round(share * 100)}%</span>
                                </div>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {/* Stores and capturers for one importable group */}
            {storeGroups.length > 0 && (
              <section className="bg-white border rounded shadow-sm p-3">
                <div className="flex items-center gap-3 mb-2">
                  <h2 className="text-sm font-semibold text-gray-900">Stores And Capturers</h2>
                  <div className="inline-flex rounded-md border bg-gray-50 p-0.5 text-xs">
                    {storeGroups.map((g) => (
                      <button
                        key={g}
                        onClick={() => setStoreGroup(g)}
                        className={`px-2.5 py-1 rounded ${activeStoreGroup === g ? "bg-white shadow-sm font-semibold text-gray-900" : "text-gray-600"}`}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-gray-500">Stores never imported are highlighted.</span>
                </div>
                <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
                  <div className="overflow-x-auto max-h-[28rem] overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-white">
                        <tr className="text-gray-600 border-b">
                          <th className="text-left py-1.5 pr-3 font-semibold">Store</th>
                          {shownChannels.map((c) => (
                            <th key={c} className="text-right py-1.5 px-2 font-semibold">{CHANNEL_LABEL[c]}</th>
                          ))}
                          <th className="text-right py-1.5 px-2 font-semibold">Total</th>
                          <th className="text-right py-1.5 pl-2 font-semibold">Imported %</th>
                        </tr>
                      </thead>
                      <tbody>
                        {storeRows
                          .filter((s) => s.group === activeStoreGroup)
                          .map((s) => {
                            const imported = (s.by.get("IMPORTED") ?? 0) + (s.by.get("SHOPRITE_EDI") ?? 0);
                            // Highlight only stores with orders that COULD have been
                            // imported (an EDI-only store isn't an import gap).
                            const neverImported = imported === 0 && s.total - (s.by.get("EDI") ?? 0) > 0;
                            return (
                              <tr key={s.account} className={`border-b last:border-0 ${neverImported ? "bg-amber-50" : ""}`}>
                                <td className="py-1 pr-3">
                                  <button
                                    className="text-blue-700 hover:underline text-left"
                                    onClick={() => setDrill({ corp_group: s.group, account: s.account })}
                                  >
                                    {s.account}
                                  </button>
                                  <span className="text-gray-600"> · {s.name}</span>
                                </td>
                                {shownChannels.map((c) => {
                                  const v = s.by.get(c) ?? 0;
                                  return (
                                    <td key={c} className={`text-right py-1 px-2 tabular-nums ${v === 0 ? "text-gray-300" : ""}`}>
                                      {fmt(v, measure)}
                                    </td>
                                  );
                                })}
                                <td className="text-right py-1 px-2 tabular-nums font-semibold">{fmt(s.total, measure)}</td>
                                <td className="text-right py-1 pl-2 tabular-nums">{pct(imported, s.total)}</td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                  <div className="overflow-x-auto max-h-[28rem] overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-white">
                        <tr className="text-gray-600 border-b">
                          <th className="text-left py-1.5 pr-3 font-semibold">Captured By</th>
                          <th className="text-left py-1.5 px-2 font-semibold">Channel</th>
                          <th className="text-right py-1.5 pl-2 font-semibold">{MEASURES.find((m) => m.value === measure)!.label}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.capturers
                          .filter((c) => c.corp_group === activeStoreGroup)
                          .sort((a, b) => b[measure] - a[measure])
                          .map((c) => (
                            <tr key={`${c.captured_by}|${c.channel}`} className="border-b last:border-0">
                              <td className="py-1 pr-3">
                                <button
                                  className="text-blue-700 hover:underline"
                                  onClick={() =>
                                    setDrill({ corp_group: c.corp_group, channel: c.channel, captured_by: c.captured_by })
                                  }
                                >
                                  {c.captured_by}
                                </button>
                              </td>
                              <td className="py-1 px-2 text-gray-700">{CHANNEL_LABEL[c.channel]}</td>
                              <td className="text-right py-1 pl-2 tabular-nums">{fmt(c[measure], measure)}</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Drill-down: the orders behind a cell
// ---------------------------------------------------------------------------

function ChannelDrill({
  from,
  to,
  filter,
  onClose,
  onOpenOrder,
}: {
  from: string;
  to: string;
  filter: OrderChannelDrillFilter;
  onClose: () => void;
  onOpenOrder?: (orderNo: string) => void;
}) {
  const [orders, setOrders] = useState<OrderChannelOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .listOrderChannelOrders(from, to, filter)
      .then((o) => alive && setOrders(o))
      .catch((e) => alive && setError(extractErrorMsg(e, "Failed to load the orders")));
    return () => {
      alive = false;
    };
  }, [from, to, filter]);

  const title = [
    filter.corp_group,
    filter.channel ? CHANNEL_LABEL[filter.channel] : null,
    filter.account,
    filter.captured_by,
  ]
    .filter(Boolean)
    .join(" · ");
  const totals = (orders ?? []).reduce((t, o) => ({ excl: t.excl + o.excl, litres: t.litres + o.litres }), { excl: 0, litres: 0 });

  return (
    <div className="h-full bg-gray-50 p-2 overflow-y-auto">
      <div className="max-w-[1600px] mx-auto w-full flex flex-col gap-2">
        <button onClick={onClose} className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 self-start">
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Order Channels
        </button>
        <section className="bg-white border rounded shadow-sm p-3">
          <h2 className="text-sm font-semibold text-gray-900">{title || "All Orders"}</h2>
          <p className="text-xs text-gray-500 mb-2">
            Created {fmtDay(from)} – {fmtDay(to)}
            {orders && (
              <> · {int.format(orders.length)} orders · R {int.format(totals.excl)} · {int.format(totals.litres)} litres</>
            )}
          </p>
          {error && <div className="text-xs text-red-700">{error}</div>}
          {!orders && !error && <div className="text-xs text-gray-400">Loading…</div>}
          {orders && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-gray-600 border-b">
                    <th className="text-left py-1.5 pr-3 font-semibold">Created</th>
                    <th className="text-left py-1.5 px-2 font-semibold">Order</th>
                    <th className="text-left py-1.5 px-2 font-semibold">Store</th>
                    <th className="text-left py-1.5 px-2 font-semibold">PO Number</th>
                    <th className="text-left py-1.5 px-2 font-semibold">Channel</th>
                    <th className="text-left py-1.5 px-2 font-semibold">Captured By</th>
                    <th className="text-right py-1.5 px-2 font-semibold">R Excl</th>
                    <th className="text-right py-1.5 pl-2 font-semibold">Litres</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.order_no} className="border-b last:border-0 hover:bg-gray-50">
                      <td className="py-1 pr-3 tabular-nums whitespace-nowrap">
                        {o.created_at
                          ? new Date(o.created_at).toLocaleString("en-ZA", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
                          : "–"}
                      </td>
                      <td className="py-1 px-2">
                        <button className="text-blue-700 hover:underline" onClick={() => setViewing(o.order_no)}>
                          {o.order_no}
                        </button>
                      </td>
                      <td className="py-1 px-2">
                        {o.customer_account} <span className="text-gray-600">· {o.customer_name}</span>
                      </td>
                      <td className="py-1 px-2">{o.po_number || <span className="text-gray-300">–</span>}</td>
                      <td className="py-1 px-2">{CHANNEL_LABEL[o.channel]}</td>
                      <td className="py-1 px-2">{o.captured_by}</td>
                      <td className="text-right py-1 px-2 tabular-nums">R {int.format(o.excl)}</td>
                      <td className="text-right py-1 pl-2 tabular-nums">{int.format(o.litres)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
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
        />
      )}
    </div>
  );
}
