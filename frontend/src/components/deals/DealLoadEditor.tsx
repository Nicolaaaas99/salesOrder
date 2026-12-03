import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ClipboardPaste, Copy, Percent, Trash2, X } from "lucide-react";
import {
  dealsApi,
  type ContractDetail,
  type DealCatalog,
  type DealCatalogItem,
  type InclExcl,
  type LineIn,
  type LoadDetail,
  type LoadPreview,
  type LoadTarget,
  type TargetHit,
} from "../../api/deals";
import { useAuth } from "../../context/AuthContext";
import { extractErrorMsg } from "../../utils/format";
import { fmtPrice, floor5 } from "../../utils/price";
import { backdropClose } from "../../utils/backdrop";
import { today } from "../../utils/date";
import {
  ROUND_STEP_LABELS,
  adjustPrice,
  gpPct,
  parsePrice,
  unitFromEntry,
  type EntryMode,
  type RoundDir,
  type RoundStep,
} from "../../utils/priceAdjust";
import { notifyBatchesChanged } from "../../utils/usePendingReviewCount";
import { confirmDialog } from "../ConfirmDialog";
import { DateInput } from "../DateInput";
import { StatusPill, fmtWhen } from "../PricingScreen";
import { Toast } from "../Toast";
import {
  ACTION_CLS,
  LoadHistory,
  SendBackModal,
  TargetKind,
  TargetSearch,
  WriteLogTable,
  actionText,
  dayBefore,
  modeLabel,
  shortDate,
} from "./DealParts";

/**
 * One deal load: customers / groups x item lines (unit or pack prices, incl
 * or excl, each with dates), approved like a price batch. Approving shows
 * exactly what will be written to Evolution first (the preview), then writes
 * it (backend services/deals.py approve_batch).
 *
 * The screen's numbers are a preview; the server recalculates every unit
 * price on save (pack -> ROUNDDOWN(pack / pack size, 5)).
 */

type Entry = {
  action: "SET" | "END";
  as: EntryMode;
  ie: InclExcl;
  text: string; // the price as typed (SET)
  eff: string | null; // null = the load's default
  exp: string | null;
  pct: number | null;
};

const num = (n: number | null | undefined) => (n == null ? "" : String(Math.round(n * 100000) / 100000));

export function DealLoadEditor({ loadId, onBack }: { loadId: number; onBack: () => void }) {
  const { can } = useAuth();
  const canApprove = can("deals.approve");
  const [d, setD] = useState<LoadDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  // header
  const [description, setDescription] = useState("");
  const [eff, setEff] = useState(today());
  const [exp, setExp] = useState(today());
  const [mode, setMode] = useState<InclExcl>("I");
  const [targets, setTargets] = useState<LoadTarget[]>([]);
  const [refKey, setRefKey] = useState<string>("");
  // lines
  const [entries, setEntries] = useState<Map<number, Entry>>(new Map());
  const [catalog, setCatalog] = useState<DealCatalog | null>(null);
  const [search, setSearch] = useState("");
  const [onlyLoad, setOnlyLoad] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [modal, setModal] = useState<null | "pct" | "dates" | "end" | "paste" | "copy" | "preview" | "sendback">(null);

  const tkey = (t: { target_type: string; target_id: number }) => `${t.target_type}:${t.target_id}`;

  const applyDetail = useCallback((x: LoadDetail) => {
    setD(x);
    setDescription(x.description);
    setEff(x.eff);
    setExp(x.exp);
    setMode(x.incl_excl);
    setTargets(x.target_list);
    setRefKey((k) => (k && x.target_list.some((t) => tkey(t) === k) ? k : x.target_list[0] ? tkey(x.target_list[0]) : ""));
    const m = new Map<number, Entry>();
    x.changes.forEach((c) =>
      m.set(c.stock_id, {
        action: c.action,
        as: (c.entered_as ?? "U") as EntryMode,
        ie: (c.incl_excl ?? x.incl_excl) as InclExcl,
        text: num(c.entered_price),
        eff: c.eff === x.eff ? null : c.eff,
        exp: c.action === "SET" && c.exp !== x.exp ? c.exp : null,
        pct: c.adjust_pct,
      }),
    );
    setEntries(m);
    setDirty(false);
  }, []);

  const reload = useCallback(() => {
    dealsApi
      .load(loadId)
      .then(applyDetail)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the deal load")));
  }, [loadId, applyDetail]);
  useEffect(reload, [reload]);

  // Catalog: items + the reference customer / group's list price and deals.
  const ref = targets.find((t) => tkey(t) === refKey) ?? null;
  const loadStockIds = useMemo(() => [...entries.keys()].sort((a, b) => a - b).join(","), [entries]);
  useEffect(() => {
    if (!d) return;
    let cancelled = false;
    dealsApi
      .catalog({
        target_type: ref?.target_type,
        target_id: ref?.target_id,
        on_date: eff,
        stock_ids: loadStockIds ? loadStockIds.split(",").map(Number) : [],
      })
      .then((c) => !cancelled && setCatalog(c))
      .catch((e) => !cancelled && setError(extractErrorMsg(e, "Could not load the items")));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.id, refKey, eff]);

  const status = d?.status ?? "DRAFT";
  const editable = status === "DRAFT" || (status === "SUBMITTED" && canApprove);
  const items = catalog?.items ?? [];
  const byId = useMemo(() => new Map(items.map((i) => [i.stock_id, i])), [items]);
  const changeById = useMemo(() => new Map((d?.changes ?? []).map((c) => [c.stock_id, c])), [d]);

  const q = search.trim().toLowerCase();
  const visible = items.filter(
    (i) =>
      (!onlyLoad || entries.has(i.stock_id)) &&
      (!q || i.code.toLowerCase().includes(q) || i.description.toLowerCase().includes(q) || i.item_group.toLowerCase().includes(q)),
  );

  function setEntry(sid: number, patch: Partial<Entry> | null) {
    setEntries((prev) => {
      const n = new Map(prev);
      if (patch === null) n.delete(sid);
      else {
        const cur = n.get(sid) ?? { action: "SET", as: "U", ie: mode, text: "", eff: null, exp: null, pct: null };
        n.set(sid, { ...cur, ...patch });
      }
      return n;
    });
    setDirty(true);
  }

  function unitOf(it: DealCatalogItem, e: Entry): number | null {
    const p = parsePrice(e.text);
    return p == null ? null : unitFromEntry(e.as, p, it.pack_size);
  }
  function inclOf(it: DealCatalogItem, e: Entry): number | null {
    const u = unitOf(it, e);
    if (u == null) return null;
    return e.ie === "E" ? floor5(u * (1 + it.tax_rate / 100)) : u;
  }

  const lineCount = entries.size;
  const missingPrice = [...entries.entries()].filter(([sid, e]) => {
    const it = byId.get(sid);
    return e.action === "SET" && (!it || unitOf(it, e) == null);
  }).length;

  function body() {
    const changes: LineIn[] = [...entries.entries()].map(([sid, e]) =>
      e.action === "END"
        ? { stock_id: sid, action: "END", eff: e.eff ?? dayBefore(today()) }
        : {
            stock_id: sid,
            action: "SET",
            eff: e.eff ?? eff,
            exp: e.exp ?? exp,
            entered_as: e.as,
            incl_excl: e.ie,
            entered_price: parsePrice(e.text),
            adjust_pct: e.pct,
          },
    );
    return {
      description,
      eff,
      exp,
      incl_excl: mode,
      adjust_note: d?.adjust_note ?? null,
      targets: targets.map((t) => ({ target_type: t.target_type, target_id: t.target_id })),
      changes,
    };
  }

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(extractErrorMsg(e, `Could not ${label}`));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run("save", async () => {
      if (missingPrice) throw new Error(`${missingPrice} line${missingPrice === 1 ? " has" : "s have"} no price.`);
      applyDetail(await dealsApi.saveLoad(loadId, body()));
      setNotice("Saved.");
    });

  async function saveIfDirty() {
    if (!dirty) return;
    if (missingPrice) throw new Error(`${missingPrice} line${missingPrice === 1 ? " has" : "s have"} no price.`);
    applyDetail(await dealsApi.saveLoad(loadId, body()));
  }

  async function goBack() {
    if (dirty && editable) {
      const ok = await confirmDialog({
        title: "Leave Without Saving?",
        message: "Your changes to this load aren't saved.",
        confirmLabel: "Leave",
        cancelLabel: "Stay",
        tone: "danger",
      });
      if (!ok) return;
    }
    onBack();
  }

  if (!d) {
    return (
      <div className="screen h-full p-4 text-sm">
        <button className="btn btn-ghost" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        {error ? <div className="text-red-700 mt-2">{error}</div> : <div className="text-gray-500 mt-2">Loading…</div>}
      </div>
    );
  }

  const pickedRows = visible.filter((i) => picked.has(i.stock_id));
  const allPicked = visible.length > 0 && visible.every((i) => picked.has(i.stock_id));

  return (
    <div className="screen h-full flex flex-col gap-2 overflow-hidden">
      {/* Header */}
      <div className="screen-header">
        <div className="screen-header-title">
          <button className="btn btn-ghost" onClick={goBack}>
            <ArrowLeft className="w-4 h-4" /> Back
          </button>
          <h1>Deal Load #{d.id}</h1>
          <StatusPill status={d.status} />
        </div>
        <div className="flex flex-wrap gap-2">
          {editable && (
            <button className="btn btn-secondary" disabled={busy || !dirty} onClick={save}>
              {status === "SUBMITTED" ? "Save Changes" : "Save"}
            </button>
          )}
          {status === "DRAFT" && (
            <button
              className="btn btn-secondary"
              disabled={busy || lineCount === 0}
              onClick={() =>
                run("send it for approval", async () => {
                  await saveIfDirty();
                  applyDetail(await dealsApi.submit(loadId));
                  notifyBatchesChanged();
                  setNotice("Sent for approval.");
                })
              }
            >
              Send for Approval
            </button>
          )}
          {status === "SUBMITTED" && !canApprove && (
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                run("take it back", async () => {
                  applyDetail(await dealsApi.withdraw(loadId));
                  notifyBatchesChanged();
                })
              }
            >
              Take Back to Draft
            </button>
          )}
          {status === "SUBMITTED" && canApprove && (
            <button className="btn btn-secondary" disabled={busy} onClick={() => setModal("sendback")}>
              Send Back
            </button>
          )}
          {canApprove && (status === "DRAFT" || status === "SUBMITTED") && (
            <button
              className="btn btn-primary"
              disabled={busy || lineCount === 0}
              onClick={() =>
                run("prepare the approval", async () => {
                  await saveIfDirty();
                  setModal("preview");
                })
              }
            >
              Approve & Write to Evolution…
            </button>
          )}
          {status === "DRAFT" && (
            <button
              className="btn btn-ghost text-red-700"
              disabled={busy}
              title="Delete this draft"
              onClick={async () => {
                const ok = await confirmDialog({
                  title: "Delete This Draft?",
                  message: "The load and its lines are deleted. Nothing was written to Evolution.",
                  confirmLabel: "Delete",
                  tone: "danger",
                });
                if (ok) run("delete it", async () => {
                  await dealsApi.deleteLoad(loadId);
                  onBack();
                });
              }}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
          {status === "SUBMITTED" && canApprove && (
            <button
              className="btn btn-ghost text-red-700"
              disabled={busy}
              onClick={async () => {
                const ok = await confirmDialog({ title: "Cancel This Load?", message: "Nothing is written to Evolution.", confirmLabel: "Cancel load", tone: "danger" });
                if (ok) run("cancel it", async () => {
                  applyDetail(await dealsApi.cancel(loadId));
                  notifyBatchesChanged();
                });
              }}
            >
              Cancel Load
            </button>
          )}
        </div>
      </div>

      {/* Banners */}
      {d.sent_back && (
        <div className="rounded border border-red-300 bg-red-50 px-3 py-1.5 text-xs text-red-800">
          Sent back by <b>{d.sent_back_by}</b> {fmtWhen(d.sent_back_at)}: {d.sent_back_note}
        </div>
      )}
      {status === "SUBMITTED" && (
        <div className="rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
          Sent for approval by <b>{d.submitted_by}</b> {fmtWhen(d.submitted_at)}.{" "}
          {canApprove ? "You can change it, send it back, or approve it." : "An approver will approve it or send it back."}
          {d.changes.some((c) => c.changed_at_approval) && (
            <span className="ml-1 font-semibold text-violet-700">
              {d.changes.filter((c) => c.changed_at_approval).length} line(s) changed by the approver.
            </span>
          )}
          {d.removed_at_approval.length > 0 && (
            <span className="ml-1 text-violet-700">Removed: {d.removed_at_approval.map((r) => r.stock_code).join(", ")}.</span>
          )}
        </div>
      )}
      {status === "APPLIED" && (
        <div className="rounded border border-green-300 bg-green-50 px-3 py-1.5 text-xs text-green-800">
          Approved by <b>{d.applied_by}</b> {fmtWhen(d.applied_at)} and written to Evolution. What was written is listed below
          the grid.
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Settings */}
      <div className="rounded border border-gray-200 bg-white px-3 py-2 text-xs flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-3">
          <div style={{ width: 260 }}>
            <label className="block font-semibold">Description</label>
            <input
              className="input"
              disabled={!editable}
              value={description}
              maxLength={200}
              onChange={(e) => {
                setDescription(e.target.value);
                setDirty(true);
              }}
            />
          </div>
          <div>
            <label className="block font-semibold">Deals From</label>
            <div style={{ width: 130 }}>
              {editable ? (
                <DateInput value={eff} onChange={(v) => { setEff(v); setDirty(true); }} />
              ) : (
                <div className="py-1">{shortDate(eff)}</div>
              )}
            </div>
          </div>
          <div>
            <label className="block font-semibold">To (Last Day)</label>
            <div style={{ width: 130 }}>
              {editable ? (
                <DateInput value={exp} onChange={(v) => { setExp(v); setDirty(true); }} />
              ) : (
                <div className="py-1">{shortDate(exp)}</div>
              )}
            </div>
          </div>
          <div>
            <label className="block font-semibold">New Prices Are</label>
            <IncExToggle
              value={mode}
              disabled={!editable}
              onChange={(m) => {
                setMode(m);
                setDirty(true);
              }}
            />
          </div>
          <div className="text-gray-500 pb-1">
            Lines use these dates unless you change a line's own dates.
            <LoadHistory history={d.history} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-semibold mr-1">Loads into:</span>
          {targets.map((t) => (
            <span
              key={tkey(t)}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 ${
                tkey(t) === refKey ? "border-blue-400 bg-blue-50" : "border-gray-300 bg-gray-50"
              }`}
            >
              <TargetKind type={t.target_type} />
              <button className="font-mono" title="Compare the grid with this one" onClick={() => setRefKey(tkey(t))}>
                {t.code}
              </button>
              <span className="text-gray-600 truncate max-w-[150px]">{t.name}</span>
              {t.contract_id ? (
                <span className="text-gray-400">#{t.contract_id}</span>
              ) : (
                <span className="text-amber-700" title="Created when the load is approved">new contract</span>
              )}
              {editable && targets.length > 1 && (
                <button
                  onClick={() => {
                    setTargets((p) => p.filter((x) => tkey(x) !== tkey(t)));
                    setDirty(true);
                  }}
                  title="Remove"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </span>
          ))}
          {editable && (
            <TargetSearch
              width={240}
              exclude={targets.map(tkey)}
              onPick={(h: TargetHit) => {
                setTargets((p) => [...p, { target_type: h.target_type, target_id: h.target_id, code: h.code, name: h.name, contract_id: h.contract_id }]);
                setDirty(true);
              }}
            />
          )}
          {catalog?.reference && (
            <span className="ml-auto text-gray-500">
              List prices and current deals shown for <b>{catalog.reference.code}</b> ({catalog.reference.price_list ?? "no price list"}).
              Click another code to compare.
            </span>
          )}
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input className="input" style={{ width: 220 }} placeholder="Search code / description / group…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={onlyLoad} onChange={(e) => setOnlyLoad(e.target.checked)} />
          Only lines in this load ({lineCount})
        </label>
        {editable && (
          <>
            <span className="text-gray-500 ml-2">{pickedRows.length} ticked:</span>
            <button className="btn btn-secondary py-0.5" disabled={!pickedRows.length} onClick={() => setModal("pct")}>
              <Percent className="w-3.5 h-3.5" /> % Off List
            </button>
            <button className="btn btn-secondary py-0.5" disabled={!pickedRows.length} onClick={() => setModal("dates")}>
              Set Dates
            </button>
            <button className="btn btn-secondary py-0.5" disabled={!pickedRows.length} onClick={() => setModal("end")}>
              End Deals
            </button>
            <button
              className="btn btn-secondary py-0.5"
              disabled={!pickedRows.some((i) => entries.has(i.stock_id))}
              onClick={() => {
                pickedRows.forEach((i) => setEntry(i.stock_id, null));
                setPicked(new Set());
              }}
            >
              Remove Lines
            </button>
            <span className="flex-1" />
            <button className="btn btn-secondary py-0.5" onClick={() => setModal("paste")}>
              <ClipboardPaste className="w-3.5 h-3.5" /> Paste from Excel
            </button>
            <button className="btn btn-secondary py-0.5" onClick={() => setModal("copy")}>
              <Copy className="w-3.5 h-3.5" /> Copy from a Contract
            </button>
          </>
        )}
      </div>

      {/* Grid */}
      <div className="flex-1 min-h-0 overflow-auto border border-gray-200 rounded">
        <table className="w-full text-xs border-collapse">
          <thead className="bg-gray-100 sticky top-0 z-10">
            <tr className="text-left text-gray-700 border-b border-gray-300">
              <th className="px-1 py-1.5 w-6">
                <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(visible.map((i) => i.stock_id)))} />
              </th>
              <th className="px-2 py-1.5">Code</th>
              <th className="px-2 py-1.5">Description</th>
              <th className="px-2 py-1.5 text-right">Pack</th>
              <th className="px-2 py-1.5 text-right">List (Incl)</th>
              <th className="px-2 py-1.5">Current Deal</th>
              <th className="px-2 py-1.5">New Deal</th>
              <th className="px-2 py-1.5 text-right">Unit Price</th>
              <th className="px-2 py-1.5 text-right">vs List</th>
              <th className="px-2 py-1.5 text-right">GP</th>
              <th className="px-2 py-1.5">From</th>
              <th className="px-2 py-1.5">To</th>
            </tr>
          </thead>
          <tbody>
            {catalog == null ? (
              <tr>
                <td colSpan={12} className="px-2 py-6 text-center text-gray-500">
                  Loading items…
                </td>
              </tr>
            ) : visible.length === 0 ? (
              <tr>
                <td colSpan={12} className="px-2 py-6 text-center text-gray-500">
                  {onlyLoad ? "No lines yet: untick 'Only lines in this load' and type prices." : "No items match."}
                </td>
              </tr>
            ) : (
              visible.map((it) => {
                const e = entries.get(it.stock_id);
                const ch = changeById.get(it.stock_id);
                const unit = e && e.action === "SET" ? unitOf(it, e) : null;
                const incl = e && e.action === "SET" ? inclOf(it, e) : null;
                const vs = incl != null && it.list_incl ? ((incl - it.list_incl) / it.list_incl) * 100 : null;
                const gp = incl != null ? gpPct(incl, it.tax_rate, it.cost) : null;
                const lineEff = e?.eff ?? eff;
                const deals = (it.deals ?? []).filter((x) => x.exp >= lineEff);
                return (
                  <tr key={it.stock_id} className={`border-b border-gray-100 ${e ? "bg-yellow-50/60" : "hover:bg-blue-50/40"}`}>
                    <td className="px-1 py-0.5">
                      <input
                        type="checkbox"
                        checked={picked.has(it.stock_id)}
                        onChange={() =>
                          setPicked((p) => {
                            const n = new Set(p);
                            n.has(it.stock_id) ? n.delete(it.stock_id) : n.add(it.stock_id);
                            return n;
                          })
                        }
                      />
                    </td>
                    <td className="px-2 py-0.5 font-mono">{it.code}</td>
                    <td className="px-2 py-0.5 whitespace-nowrap">{it.description}</td>
                    <td className="px-2 py-0.5 text-right">{it.pack_size}</td>
                    <td className="px-2 py-0.5 text-right font-mono">{it.list_incl != null ? fmtPrice(it.list_incl) : "—"}</td>
                    <td className="px-2 py-0.5 whitespace-nowrap">
                      {deals.length === 0 ? (
                        <span className="text-gray-400">—</span>
                      ) : (
                        <span title={deals.map((x) => `${fmtPrice(x.price ?? 0)} ${modeLabel(x.mode)} ${shortDate(x.eff)} – ${shortDate(x.exp)}`).join("\n")}>
                          <span className="font-mono">{fmtPrice(deals[0].price ?? 0)}</span>{" "}
                          <span className="text-gray-500">
                            {modeLabel(deals[0].mode)} {shortDate(deals[0].eff)} – {shortDate(deals[0].exp)}
                          </span>
                          {deals.length > 1 && <span className="text-gray-500"> +{deals.length - 1}</span>}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-0.5 whitespace-nowrap">
                      {e?.action === "END" ? (
                        <span className="text-amber-800">
                          End deals after {shortDate(e.eff ?? dayBefore(today()))}
                          {editable && (
                            <button className="ml-1 text-gray-500" title="Remove" onClick={() => setEntry(it.stock_id, null)}>
                              <X className="inline w-3 h-3" />
                            </button>
                          )}
                        </span>
                      ) : editable ? (
                        <span className="inline-flex items-center gap-1">
                          <UnitPackToggle value={e?.as ?? "U"} onChange={(as) => setEntry(it.stock_id, { as, ie: e?.ie ?? mode })} />
                          <input
                            className={`input text-right font-mono py-0 ${e && unitOf(it, e) == null && e.text ? "border-red-400" : ""}`}
                            style={{ width: 90 }}
                            value={e?.text ?? ""}
                            placeholder={e?.as === "P" ? "pack" : "unit"}
                            onChange={(ev) => {
                              const t = ev.target.value;
                              if (!t.trim() && e && !e.eff && !e.exp) setEntry(it.stock_id, null);
                              else setEntry(it.stock_id, { text: t, pct: null, ie: e?.ie ?? mode });
                            }}
                            onPaste={(ev) => {
                              const txt = ev.clipboardData.getData("text");
                              if (!txt.includes("\n")) return;
                              ev.preventDefault();
                              const vals = txt.replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean);
                              const start = visible.findIndex((v) => v.stock_id === it.stock_id);
                              vals.forEach((v, k) => {
                                const row = visible[start + k];
                                if (row && parsePrice(v) != null) setEntry(row.stock_id, { action: "SET", text: v, pct: null, ie: entries.get(row.stock_id)?.ie ?? mode });
                              });
                            }}
                          />
                          {e && e.ie !== mode && <span className="text-[10px] text-gray-500">{modeLabel(e.ie)}</span>}
                        </span>
                      ) : e ? (
                        <span className="font-mono">
                          {e.text} <span className="text-gray-500">{e.as === "P" ? "pack" : "unit"}</span>
                        </span>
                      ) : null}
                      {ch?.changed_at_approval && (
                        <div className="text-[10px] text-violet-700 font-semibold">
                          approver changed{ch.submitted_price != null ? ` · was ${fmtPrice(ch.submitted_price)}` : " · added"}
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-0.5 text-right font-mono whitespace-nowrap">
                      {unit != null ? (
                        <>
                          {fmtPrice(unit)} <span className="text-gray-400">{modeLabel(e!.ie)}</span>
                        </>
                      ) : (
                        ""
                      )}
                    </td>
                    <td className={`px-2 py-0.5 text-right ${vs != null && vs > 0 ? "text-red-700 font-semibold" : ""}`} title={vs != null && vs > 0 ? "Above the list price" : ""}>
                      {vs != null ? `${vs > 0 ? "+" : ""}${vs.toFixed(1)}%` : ""}
                    </td>
                    <td className={`px-2 py-0.5 text-right ${gp != null && gp < 10 ? "text-red-700 font-semibold" : ""}`}>
                      {gp != null ? `${gp.toFixed(1)}%` : ""}
                    </td>
                    <td className="px-1 py-0.5">
                      {e?.action === "SET" &&
                        (editable ? (
                          <div style={{ width: 108 }}>
                            <DateInput className="input py-0 text-xs" value={e.eff ?? eff} onChange={(v) => setEntry(it.stock_id, { eff: v === eff ? null : v })} />
                          </div>
                        ) : (
                          shortDate(e.eff ?? eff)
                        ))}
                    </td>
                    <td className="px-1 py-0.5">
                      {e?.action === "SET" &&
                        (editable ? (
                          <div style={{ width: 108 }}>
                            <DateInput className="input py-0 text-xs" value={e.exp ?? exp} onChange={(v) => setEntry(it.stock_id, { exp: v === exp ? null : v })} />
                          </div>
                        ) : (
                          shortDate(e.exp ?? exp)
                        ))}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <div className="text-xs text-gray-600">
        {lineCount} line{lineCount === 1 ? "" : "s"} × {targets.length} customer{targets.length === 1 ? "" : "s"} / group
        {targets.length === 1 ? "" : "s"}
        {missingPrice > 0 && <span className="text-red-700 font-semibold"> · {missingPrice} without a price</span>}
        {dirty && editable && <span className="text-amber-700 font-semibold"> · not saved</span>}
      </div>

      {status === "APPLIED" && d.write_log.length > 0 && (
        <div className="border border-gray-200 rounded max-h-72 overflow-auto">
          <WriteLogTable rows={d.write_log} showTarget />
        </div>
      )}

      {modal === "pct" && (
        <PctModal
          count={pickedRows.length}
          mode={mode}
          onClose={() => setModal(null)}
          onApply={(pct, step, dir) => {
            let n = 0;
            pickedRows.forEach((it) => {
              const list = mode === "E" ? it.list_excl : it.list_incl;
              if (!list) return;
              setEntry(it.stock_id, { action: "SET", as: "U", ie: mode, text: num(adjustPrice(list, -pct, step, dir)), pct: -pct });
              n++;
            });
            setModal(null);
            setNotice(`${n} price${n === 1 ? "" : "s"} set to the list price less ${pct}%.${n < pickedRows.length ? ` ${pickedRows.length - n} had no list price.` : ""}`);
          }}
        />
      )}
      {modal === "dates" && (
        <DatesModal
          count={pickedRows.length}
          eff={eff}
          exp={exp}
          onClose={() => setModal(null)}
          onApply={(e1, x1) => {
            pickedRows.forEach((it) => {
              const cur = entries.get(it.stock_id);
              if (cur?.action === "SET") setEntry(it.stock_id, { eff: e1 === eff ? null : e1, exp: x1 === exp ? null : x1 });
            });
            setModal(null);
          }}
        />
      )}
      {modal === "end" && (
        <EndModal
          count={pickedRows.length}
          onClose={() => setModal(null)}
          onApply={(on) => {
            pickedRows.forEach((it) => setEntry(it.stock_id, { action: "END", eff: on, exp: null, text: "", pct: null }));
            setModal(null);
          }}
        />
      )}
      {modal === "paste" && (
        <PasteModal
          items={items}
          mode={mode}
          onClose={() => setModal(null)}
          onPaste={(rows, as) => {
            rows.forEach((r) => setEntry(r.stockId, { action: "SET", as, ie: mode, text: num(r.price), pct: null, eff: r.eff ?? null, exp: r.exp ?? null }));
            setModal(null);
            setOnlyLoad(true);
            setNotice(`${rows.length} price${rows.length === 1 ? "" : "s"} pasted.`);
          }}
        />
      )}
      {modal === "copy" && (
        <CopyModal
          onDate={eff}
          onClose={() => setModal(null)}
          onCopy={(c) => {
            let n = 0;
            const seen = new Set<number>();
            c.deal_lines
              .filter((l) => l.exp >= eff && l.price != null)
              .sort((a, b) => a.eff.localeCompare(b.eff))
              .forEach((l) => {
                if (seen.has(l.stock_id)) return;
                seen.add(l.stock_id);
                setEntry(l.stock_id, { action: "SET", as: "U", ie: l.mode, text: num(l.price), pct: null });
                n++;
              });
            setModal(null);
            setOnlyLoad(true);
            setNotice(`${n} deal${n === 1 ? "" : "s"} copied from ${c.target_code} at their prices. Change the prices / dates, then save.`);
          }}
        />
      )}
      {modal === "sendback" && (
        <SendBackModal
          busy={busy}
          onClose={() => setModal(null)}
          onSend={(note) =>
            run("send it back", async () => {
              applyDetail(await dealsApi.sendBack(loadId, note));
              notifyBatchesChanged();
              setModal(null);
              setNotice(`Sent back to ${d.submitted_by ?? "the drafter"}.`);
            })
          }
        />
      )}
      {modal === "preview" && (
        <PreviewModal
          loadId={loadId}
          onClose={() => setModal(null)}
          onApproved={(x) => {
            applyDetail(x);
            setModal(null);
            notifyBatchesChanged();
            const w = x.written ?? {};
            const total = Object.values(w).reduce((a, b) => a + b, 0);
            setNotice(`Written to Evolution: ${total} change${total === 1 ? "" : "s"} (${Object.entries(w).map(([k, v]) => `${v} ${k.toLowerCase().replace("_", " ")}`).join(", ") || "none"}).`);
          }}
        />
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
    </div>
  );
}

// -- small parts -----------------------------------------------------------------------

function IncExToggle({ value, onChange, disabled }: { value: InclExcl; onChange: (m: InclExcl) => void; disabled?: boolean }) {
  return (
    <div className="inline-flex rounded border border-gray-300 overflow-hidden">
      {(["I", "E"] as InclExcl[]).map((m, i) => (
        <button
          key={m}
          disabled={disabled}
          onClick={() => onChange(m)}
          className={`px-2.5 py-1 ${i ? "border-l border-gray-300" : ""} ${value === m ? "bg-blue-600 text-white font-semibold" : "bg-white"}`}
        >
          {m === "I" ? "Incl VAT" : "Excl VAT"}
        </button>
      ))}
    </div>
  );
}

function UnitPackToggle({ value, onChange }: { value: EntryMode; onChange: (m: EntryMode) => void }) {
  return (
    <button
      className="rounded border border-gray-300 px-1 text-[10px] font-semibold bg-white hover:bg-gray-50"
      style={{ width: 34 }}
      title="Typing a unit or a pack price (click to switch)"
      onClick={() => onChange(value === "U" ? "P" : "U")}
    >
      {value === "U" ? "UNIT" : "PACK"}
    </button>
  );
}

function ModalShell({ title, onClose, children, width = 440 }: { title: string; onClose: () => void; children: React.ReactNode; width?: number }) {
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: width, maxWidth: Math.max(width, 640) }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{title}</h2>
        </div>
        {children}
      </div>
    </div>
  );
}

function PctModal({
  count,
  mode,
  onClose,
  onApply,
}: {
  count: number;
  mode: InclExcl;
  onClose: () => void;
  onApply: (pct: number, step: RoundStep, dir: RoundDir) => void;
}) {
  const [pct, setPct] = useState("5");
  const [step, setStep] = useState<RoundStep>("cent");
  const [dir, setDir] = useState<RoundDir>("down");
  const p = Number(pct.replace(",", "."));
  return (
    <ModalShell title="% Off the List Price" onClose={onClose}>
      <p className="text-xs text-gray-600">
        Sets the {count} ticked item{count === 1 ? "" : "s"} to the {mode === "E" ? "excl" : "incl"} list price (of the customer /
        group shown) less this %, as a unit price.
      </p>
      <div className="flex items-center gap-2 mt-2 text-sm">
        <input className="input text-right" style={{ width: 80 }} value={pct} onChange={(e) => setPct(e.target.value)} autoFocus />
        <span>% off, rounded</span>
        <select className="input" style={{ width: "auto" }} value={dir} onChange={(e) => setDir(e.target.value as RoundDir)}>
          <option value="down">down</option>
          <option value="nearest">to the nearest</option>
          <option value="up">up</option>
        </select>
        <span>to</span>
        <select className="input" style={{ width: "auto" }} value={step} onChange={(e) => setStep(e.target.value as RoundStep)}>
          {(Object.keys(ROUND_STEP_LABELS) as RoundStep[]).map((s) => (
            <option key={s} value={s}>
              {ROUND_STEP_LABELS[s]}
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!(p > 0 && p < 100)} onClick={() => onApply(p, step, dir)}>
          Set Prices
        </button>
      </div>
    </ModalShell>
  );
}

function DatesModal({ count, eff, exp, onClose, onApply }: { count: number; eff: string; exp: string; onClose: () => void; onApply: (eff: string, exp: string) => void }) {
  const [e1, setE1] = useState(eff);
  const [x1, setX1] = useState(exp);
  return (
    <ModalShell title="Set Dates" onClose={onClose}>
      <p className="text-xs text-gray-600">For the {count} ticked line{count === 1 ? "" : "s"} with a price.</p>
      <div className="flex items-end gap-3 mt-2 text-xs">
        <div>
          <label className="block font-semibold">From</label>
          <div style={{ width: 140 }}>
            <DateInput value={e1} onChange={setE1} />
          </div>
        </div>
        <div>
          <label className="block font-semibold">To (Last Day)</label>
          <div style={{ width: 140 }}>
            <DateInput value={x1} onChange={setX1} />
          </div>
        </div>
      </div>
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={x1 < e1} onClick={() => onApply(e1, x1)}>
          Set Dates
        </button>
      </div>
    </ModalShell>
  );
}

function EndModal({ count, onClose, onApply }: { count: number; onClose: () => void; onApply: (on: string) => void }) {
  const [on, setOn] = useState(dayBefore(today()));
  return (
    <ModalShell title="End Deals" onClose={onClose}>
      <p className="text-xs text-gray-600">
        The {count} ticked item{count === 1 ? "" : "s"}: deals still running after this day end on it; deals starting later are
        removed. Yesterday = they stop today.
      </p>
      <div className="flex items-center gap-2 mt-2 text-sm">
        <span>Last day a deal applies:</span>
        <div style={{ width: 140 }}>
          <DateInput value={on} onChange={setOn} />
        </div>
      </div>
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={() => onApply(on)}>
          End Deals
        </button>
      </div>
    </ModalShell>
  );
}

function parseDate(s: string | undefined): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = t.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

function PasteModal({
  items,
  mode,
  onClose,
  onPaste,
}: {
  items: DealCatalogItem[];
  mode: InclExcl;
  onClose: () => void;
  onPaste: (rows: { stockId: number; price: number; eff?: string | null; exp?: string | null }[], as: EntryMode) => void;
}) {
  const [as, setAs] = useState<EntryMode>("U");
  const [text, setText] = useState("");
  const parsed = useMemo(() => {
    const byCode = new Map(items.map((i) => [i.code.trim().toUpperCase(), i]));
    const ok: { stockId: number; price: number; eff?: string | null; exp?: string | null }[] = [];
    const unknown: string[] = [];
    const bad: string[] = [];
    text
      .replace(/\r/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .forEach((line) => {
        const parts = line.split(/\t|;/).map((p) => p.trim());
        const tokens = parts.length >= 2 ? parts : line.split(/\s+/);
        const code = (tokens[0] ?? "").toUpperCase();
        const it = byCode.get(code) ?? (/^\d+$/.test(code) ? byCode.get(code.padStart(3, "0")) : undefined);
        if (!it) return void unknown.push(code);
        const price = parsePrice(tokens[1] ?? "");
        if (price == null) return void bad.push(line);
        const e1 = parseDate(tokens[2]);
        const x1 = parseDate(tokens[3]);
        ok.push({ stockId: it.stock_id, price, eff: e1, exp: x1 });
      });
    return { ok, unknown, bad };
  }, [text, items]);
  return (
    <ModalShell title="Paste Deals from Excel" onClose={onClose} width={580}>
      <ul className="text-xs text-gray-600 mb-2 space-y-0.5 list-disc pl-4">
        <li>
          Copy Excel columns <b>stock code</b>, <b>price</b> ({mode === "E" ? "excl" : "incl"} VAT), and optionally <b>from</b> and{" "}
          <b>to</b> dates, then paste below.
        </li>
        <li>For one column of prices, click the first New Deal cell in the grid and paste. It fills down.</li>
      </ul>
      <div className="flex items-center gap-2 text-sm mb-2">
        <span>The prices are</span>
        <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
          {(["U", "P"] as EntryMode[]).map((m, i) => (
            <button key={m} onClick={() => setAs(m)} className={`px-3 py-1 ${i ? "border-l border-gray-300" : ""} ${as === m ? "bg-blue-600 text-white font-semibold" : "bg-white"}`}>
              {m === "U" ? "Unit prices" : "Pack prices"}
            </button>
          ))}
        </div>
      </div>
      <textarea className="input font-mono text-xs" rows={12} placeholder={"001\t61.80\n152\t16.00\t25/11/2026\t30/11/2026"} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      <div className="text-xs mt-2 space-y-0.5">
        <div className="text-green-700">
          {parsed.ok.length} line{parsed.ok.length === 1 ? "" : "s"} matched
        </div>
        {parsed.unknown.length > 0 && <div className="text-red-700">Codes not found: {parsed.unknown.slice(0, 20).join(", ")}</div>}
        {parsed.bad.length > 0 && <div className="text-red-700">No price on: {parsed.bad.slice(0, 5).join(" | ")}</div>}
      </div>
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!parsed.ok.length} onClick={() => onPaste(parsed.ok, as)}>
          Use {parsed.ok.length} Line{parsed.ok.length === 1 ? "" : "s"}
        </button>
      </div>
    </ModalShell>
  );
}

function CopyModal({ onDate, onClose, onCopy }: { onDate: string; onClose: () => void; onCopy: (c: ContractDetail) => void }) {
  const [c, setC] = useState<ContractDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const usable = (c?.deal_lines ?? []).filter((l) => l.exp >= onDate && l.price != null);
  const items = new Set(usable.map((l) => l.stock_id)).size;
  return (
    <ModalShell title="Copy Deals from a Contract" onClose={onClose} width={520}>
      <p className="text-xs text-gray-600">
        Copies another customer's / group's deals running on or after {shortDate(onDate)} into this load at the same prices (the
        first one per item). Change the prices and dates after copying.
      </p>
      <div className="mt-2">
        <TargetSearch
          width={440}
          placeholder="Customer or group to copy from…"
          onPick={(h) => {
            setError(null);
            if (!h.contract_id) return setError(`${h.code} has no contract.`);
            dealsApi.contract(h.contract_id).then(setC).catch((e) => setError(extractErrorMsg(e, "Could not load it")));
          }}
        />
      </div>
      {c && (
        <div className="text-sm mt-2">
          <TargetKind type={c.target_type} /> <b>{c.target_code}</b> {c.target_name}: {items} item{items === 1 ? "" : "s"} with a deal.
        </div>
      )}
      {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!c || !items} onClick={() => c && onCopy(c)}>
          Copy {items || ""} Deal{items === 1 ? "" : "s"}
        </button>
      </div>
    </ModalShell>
  );
}

function PreviewModal({ loadId, onClose, onApproved }: { loadId: number; onClose: () => void; onApproved: (d: LoadDetail) => void }) {
  const [p, setP] = useState<LoadPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [onlyChanges, setOnlyChanges] = useState(false);
  useEffect(() => {
    dealsApi.preview(loadId).then(setP).catch((e) => setError(extractErrorMsg(e, "Could not work out the changes")));
  }, [loadId]);
  const c = p?.counts ?? {};
  const writes = Object.entries(c).filter(([k]) => k !== "KEEP" && k !== "NONE").reduce((a, [, v]) => a + v, 0);
  return (
    <ModalShell title="Approve & Write to Evolution" onClose={onClose} width={760}>
      {!p && !error && <div className="text-sm text-gray-500">Working out what changes in Evolution…</div>}
      {error && <div className="text-sm text-red-700">{error}</div>}
      {p && (
        <>
          <div className="text-xs text-gray-700 mb-2">
            This is what will be written to Evolution's volume discount contracts now. Evolution and this app apply each deal from its
            From date.
            <div className="mt-1 flex flex-wrap gap-3 font-semibold">
              {c.CONTRACT_NEW ? <span className="text-blue-700">{c.CONTRACT_NEW} new contract(s)</span> : null}
              {c.ADD ? <span className="text-green-700">{c.ADD} new deal(s)</span> : null}
              {c.SPLIT ? <span className="text-green-700">{c.SPLIT} existing deal(s) continue after</span> : null}
              {(c.END ?? 0) + (c.MOVE ?? 0) + (c.SHORTEN ?? 0) ? (
                <span className="text-amber-700">{(c.END ?? 0) + (c.MOVE ?? 0) + (c.SHORTEN ?? 0)} existing deal(s) get new dates</span>
              ) : null}
              {c.DELETE ? <span className="text-red-700">{c.DELETE} existing deal(s) removed (replaced)</span> : null}
              {c.KEEP ? <span className="text-gray-500">{c.KEEP} already in place</span> : null}
            </div>
            <label className="inline-flex items-center gap-1 mt-1">
              <input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} /> Only show items where an
              existing deal changes
            </label>
          </div>
          <div className="max-h-[50vh] overflow-auto border border-gray-200 rounded">
            {p.targets.map((t) => (
              <div key={`${t.target_type}:${t.target_id}`} className="border-b border-gray-200">
                <div className="bg-gray-50 px-2 py-1 text-xs font-semibold sticky top-0">
                  <TargetKind type={t.target_type} /> {t.code} — {t.name}{" "}
                  {t.contract_id ? (
                    <span className="text-gray-500 font-normal">contract #{t.contract_id}</span>
                  ) : (
                    <span className="text-blue-700">new contract will be created</span>
                  )}
                  {t.on_hold && (
                    <span className="ml-2 text-red-700">
                      ON HOLD: these deals are written but don't apply until the contract is taken off hold
                    </span>
                  )}
                </div>
                <table className="w-full text-xs">
                  <tbody>
                    {t.items
                      .filter((it) => !onlyChanges || it.actions.some((a) => !["ADD", "KEEP", "NONE"].includes(a.action)))
                      .map((it) => (
                        <tr key={it.stock_id} className="border-t border-gray-100 align-top">
                          <td className="px-2 py-0.5 font-mono w-16">{it.stock_code}</td>
                          <td className="px-2 py-0.5">
                            {it.actions.map((a, i) => (
                              <div key={i} className={ACTION_CLS[a.action] ?? ""}>
                                {actionText(a)}
                              </div>
                            ))}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="flex justify-end gap-2 mt-3">
        <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={!p || busy || writes === 0}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              onApproved(await dealsApi.approve(loadId));
            } catch (e) {
              setError(extractErrorMsg(e, "Could not write to Evolution. Nothing was changed."));
              setBusy(false);
            }
          }}
        >
          {busy ? "Writing…" : `Approve & Write ${writes} Change${writes === 1 ? "" : "s"}`}
        </button>
      </div>
    </ModalShell>
  );
}
