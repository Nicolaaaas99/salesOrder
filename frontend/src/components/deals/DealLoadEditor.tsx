import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, ClipboardPaste, Copy, Info, Save, Send, Trash2, Undo2, X } from "lucide-react";
import {
  dealsApi,
  type ContractDetail,
  type DealCatalog,
  type DealCatalogItem,
  type InclExcl,
  type LineIn,
  type LoadDetail,
  type LoadKind,
  type LoadPreview,
  type LoadTarget,
  type TargetHit,
  type WriteLogRow,
} from "../../api/deals";
import { useAuth } from "../../context/AuthContext";
import { extractErrorMsg } from "../../utils/format";
import { fmtPrice, floor5 } from "../../utils/price";
import { fmtNumber } from "../../utils/format";
import { backdropClose } from "../../utils/backdrop";
import { today } from "../../utils/date";
import { caretAtStart } from "../../utils/gridKeys";
import {
  ROUND_STEP_LABELS,
  adjustPrice,
  cut5,
  gpPct,
  inMode,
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
import { DotPopover, MenuPopover } from "../PriceBatchEditor";
import { Toast } from "../Toast";
import { IncExToggle } from "../IncExToggle";
import { VatHover, bothVat } from "../VatHover";
import { GroupFilter } from "../GroupFilter";
import { BatchPropDocs } from "../proposals/PropDocParts";
import {
  ACTION_CLS,
  EVENT_TEXT,
  SendBackModal,
  TargetKind,
  TargetSearch,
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

/** A line's boxes left to right (data-field="deal-<col>:<row>"). */
const GRID_COLS = ["price", "from", "to"];

type Entry = {
  stockId: number;
  action: "SET" | "END";
  as: EntryMode;
  ie: InclExcl;
  text: string; // the price as typed (SET)
  eff: string | null; // null = the load's default
  exp: string | null;
  pct: number | null;
  /** The contract's deal line this is for (an edit of one ticked deal). */
  lineId?: number | null;
};

const num = (n: number | null | undefined) => (n == null ? "" : String(Math.round(n * 100000) / 100000));

/** A line's key (2026-12-08): the item for new deals (one line per item);
 *  item + Evolution deal line for a change to ONE existing deal, so a draft
 *  can change several deals of the same item (each ticked deal its own row). */
const entryKey = (stockId: number, lineId?: number | null) => (lineId != null ? `${stockId}:${lineId}` : String(stockId));

/** A grid row: the catalog item + which line it shows. */
type Row = { it: DealCatalogItem; key: string };

/** Where a line sits in time, to sort an item's rows: the start of the deal
 *  it changes, else its own date. */
function dealStart(it: DealCatalogItem, e: Entry): string {
  const dl = e.lineId != null ? (it.deals ?? []).find((x) => x.line_id === e.lineId) : undefined;
  return dl?.eff ?? e.eff ?? "";
}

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
  const [entries, setEntries] = useState<Map<string, Entry>>(new Map());
  // New lines are typed as unit or pack prices (the header switch); each
  // line can still be switched on its own.
  const [defaultAs, setDefaultAs] = useState<EntryMode>("P");
  const [catalog, setCatalog] = useState<DealCatalog | null>(null);
  const [search, setSearch] = useState("");
  const [groups, setGroups] = useState<Set<string>>(new Set());
  const [onlyLoad, setOnlyLoad] = useState(false);
  const loadedOnce = useRef(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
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
    const m = new Map<string, Entry>();
    x.changes.forEach((c) =>
      m.set(entryKey(c.stock_id, c.line_id), {
        stockId: c.stock_id,
        action: c.action,
        as: (c.entered_as ?? "U") as EntryMode,
        ie: (c.incl_excl ?? x.incl_excl) as InclExcl,
        text: num(c.entered_price),
        // An END line always keeps its own last day (it isn't "the deal's
        // From": 07/12 = today used to read as "no date" and show yesterday).
        eff: c.action === "END" || c.eff !== x.eff ? c.eff : null,
        exp: c.action === "SET" && c.exp !== x.exp ? c.exp : null,
        pct: c.adjust_pct,
        lineId: c.line_id ?? null,
      }),
    );
    setEntries(m);
    const sets = [...m.values()].filter((e) => e.action === "SET");
    setDefaultAs(sets.length && sets.filter((e) => e.as === "U").length * 2 > sets.length ? "U" : "P");
    setDirty(false);
    // Opened with lines already in it (e.g. drafted by "Fix Our Price" in
    // Price Alerts) or past draft: show just its own lines, like a price
    // batch's "New prices only" (2026-12-08). On first open only, so a
    // save doesn't re-tick a box the user unticked.
    if (!loadedOnce.current) {
      loadedOnce.current = true;
      setOnlyLoad(x.status !== "DRAFT" || x.changes.length > 0);
    }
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
  const loadStockIds = useMemo(
    () => [...new Set([...entries.values()].map((x) => x.stockId))].sort((a, b) => a - b).join(","),
    [entries],
  );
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
  // What this load does (2026-12-06): a change to existing deals only shows
  // its own lines and only lets the relevant column be edited.
  const kind: LoadKind = d?.kind ?? "NEW";
  const isEdit = kind !== "NEW";
  const canPrice = editable && (kind === "NEW" || kind === "EDIT" || kind === "PRICE");
  const canDates = editable && (kind === "NEW" || kind === "EDIT" || kind === "DATES");
  // Tick boxes drive the tools and "Remove from the deal": new deals only. An
  // edit draft's lines can't be taken out one by one (delete the draft).
  const ticks = editable && !isEdit;
  const items = catalog?.items ?? [];
  const byId = useMemo(() => new Map(items.map((i) => [i.stock_id, i])), [items]);
  const changeById = useMemo(() => new Map((d?.changes ?? []).map((c) => [entryKey(c.stock_id, c.line_id), c])), [d]);

  const q = search.trim().toLowerCase();
  const matches = (i: DealCatalogItem) =>
    (groups.size === 0 || groups.has(i.item_group)) &&
    (!q || i.code.toLowerCase().includes(q) || i.description.toLowerCase().includes(q) || i.item_group.toLowerCase().includes(q));
  // New deals: one row per catalog item. A change to existing deals
  // (2026-12-08): one row per line, so two ticked deals of one item are two
  // rows (sorted by code, then the deal's date).
  const visible: Row[] = isEdit
    ? [...entries.entries()]
        .filter(([, e]) => isLine(e))
        .map(([key, e]) => ({ key, e, it: byId.get(e.stockId) }))
        .filter((r): r is { key: string; e: Entry; it: DealCatalogItem } => !!r.it && matches(r.it))
        .sort((a, b) => a.it.code.localeCompare(b.it.code) || dealStart(a.it, a.e).localeCompare(dealStart(b.it, b.e)))
        .map(({ key, it }) => ({ key, it }))
    : items
        .filter((i) => (!onlyLoad || (entries.has(entryKey(i.stock_id)) && !isBlank(entries.get(entryKey(i.stock_id))!))) && matches(i))
        .map((it) => ({ it, key: entryKey(it.stock_id) }));

  function setEntry(key: string, stockId: number, patch: Partial<Entry> | null) {
    setEntries((prev) => {
      const n = new Map(prev);
      if (patch === null) n.delete(key);
      else {
        const cur = n.get(key) ?? { stockId, action: "SET", as: defaultAs, ie: mode, text: "", eff: null, exp: null, pct: null };
        n.set(key, { ...cur, ...patch });
      }
      return n;
    });
    setDirty(true);
  }

  function switchAll(as: EntryMode) {
    setDefaultAs(as);
    if ([...entries.values()].some((e) => e.action === "SET" && e.as !== as)) {
      setEntries((prev) => new Map([...prev].map(([k, e]) => [k, e.action === "SET" ? { ...e, as } : e])));
      setDirty(true);
    }
  }

  /** Enter / Arrow Down / Arrow Up in a line's box (price, From, To) moves to
   *  the same column on the line below / above, like Excel (2026-12-12);
   *  lines without that box are skipped. Only the focus moves: no value
   *  changes (a date box commits what was typed when it loses focus, as on
   *  Tab). The boxes carry data-field="deal-<column>:<row>". */
  // Across (2026-12-13, as price batches): Tab / Shift+Tab go to the next /
  // previous box on the line (price, From, To), wrapping to the next /
  // previous line; Arrow Left goes back one box unless the cursor is inside
  // the typed value. Back from the first box, or Arrow Up from the top
  // line, returns to the search box.
  function moveInGrid(ev: React.KeyboardEvent<HTMLElement>) {
    const el = ev.target as HTMLInputElement;
    const m = el.getAttribute?.("data-field")?.match(/^deal-(\w+):(\d+)$/);
    if (!m) return;
    const row = Number(m[2]);
    const focusBox = (col: string, r: number) => {
      const next = document.querySelector<HTMLInputElement>(`input[data-field="deal-${col}:${r}"]`);
      if (next) {
        next.focus();
        next.select();
      }
      return !!next;
    };
    const across = ev.key === "Tab" ? (ev.shiftKey ? -1 : 1) : ev.key === "ArrowLeft" && caretAtStart(el) ? -1 : 0;
    if (across) {
      ev.preventDefault();
      let r = row;
      let c = GRID_COLS.indexOf(m[1]);
      for (let k = 0; k < GRID_COLS.length * visible.length; k++) {
        c += across;
        if (c >= GRID_COLS.length) { c = 0; r += 1; }
        if (c < 0) { c = GRID_COLS.length - 1; r -= 1; }
        if (r < 0) { focusSearch(); return; }
        if (r >= visible.length) return;
        if (focusBox(GRID_COLS[c], r)) return;
      }
      return;
    }
    const step = ev.key === "Enter" || ev.key === "ArrowDown" ? 1 : ev.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    ev.preventDefault();
    for (let r = row + step; r >= 0 && r < visible.length; r += step) {
      if (focusBox(m[1], r)) return;
    }
    if (step < 0) focusSearch();
  }
  const searchRef = useRef<HTMLInputElement>(null);
  function focusSearch() {
    searchRef.current?.focus();
    searchRef.current?.select();
  }
  /** Tab / Enter / Arrow Down in the search box: the first line's price box. */
  function focusFirstBox(): boolean {
    for (let r = 0; r < visible.length; r++)
      for (const col of GRID_COLS) {
        const el = document.querySelector<HTMLInputElement>(`input[data-field="deal-${col}:${r}"]`);
        if (el) {
          el.focus();
          el.select();
          return true;
        }
      }
    return false;
  }
  const totalLines = isEdit ? [...entries.values()].filter(isLine).length : items.length;

  function unitOf(it: DealCatalogItem, e: Entry): number | null {
    const p = parsePrice(e.text);
    return p == null ? null : unitFromEntry(e.as, p, it.pack_size);
  }
  function inclOf(it: DealCatalogItem, e: Entry): number | null {
    const u = unitOf(it, e);
    if (u == null) return null;
    return e.ie === "E" ? floor5(u * (1 + it.tax_rate / 100)) : u;
  }

  // Real lines only: a row whose Unit / Pack was clicked but has no price and
  // no dates of its own isn't a line (2026-12-07: it used to block sending
  // with "1 line has no price" on an item nobody priced).
  const lines = [...entries.values()].filter(isLine);
  const lineCount = lines.length;
  const missingCodes = lines
    .filter((e) => {
      const it = byId.get(e.stockId);
      return e.action === "SET" && (!it || unitOf(it, e) == null);
    })
    .map((e) => byId.get(e.stockId)?.code ?? String(e.stockId));
  const missingPrice = missingCodes.length;
  const missingMsg = () => `No price on ${missingCodes.slice(0, 5).join(", ")}${missingPrice > 5 ? ` and ${missingPrice - 5} more` : ""}: type a price or clear the line's dates.`;

  function body() {
    const changes: LineIn[] = lines.map((e) =>
      e.action === "END"
        ? { stock_id: e.stockId, action: "END", eff: e.eff ?? dayBefore(today()), line_id: e.lineId ?? null }
        : {
            stock_id: e.stockId,
            action: "SET",
            eff: e.eff ?? eff,
            exp: e.exp ?? exp,
            entered_as: e.as,
            incl_excl: e.ie,
            entered_price: parsePrice(e.text),
            adjust_pct: e.pct,
            line_id: e.lineId ?? null,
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
      if (missingPrice) throw new Error(missingMsg());
      applyDetail(await dealsApi.saveLoad(loadId, body()));
      setNotice("Saved.");
    });

  async function saveIfDirty() {
    if (!dirty) return;
    if (missingPrice) throw new Error(missingMsg());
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

  const pickedRows = visible.filter((r) => picked.has(r.key));
  // End deals: one "Last day" for every line (each can still be changed).
  const ends = [...entries.values()].filter((x) => x.action === "END").map((x) => x.eff ?? dayBefore(today()));
  const commonEnd = ends.length && ends.every((x) => x === ends[0]) ? ends[0] : "";
  const setAllEnd = (v: string) => {
    if (!v) return;
    setEntries((prev) => new Map([...prev].map(([k, x]) => [k, x.action === "END" ? { ...x, eff: v } : x])));
    setDirty(true);
  };
  // A change to existing deals (2026-12-11): one From / To for every line
  // at once (each line can still be changed on its own). Shown when every
  // line has the same date, else blank.
  const setDates = [...entries.values()].filter((x) => x.action === "SET");
  const same = (vals: string[]) => (vals.length && vals.every((x) => x === vals[0]) ? vals[0] : "");
  const commonFrom = same(setDates.map((x) => x.eff ?? eff));
  const commonTo = same(setDates.map((x) => x.exp ?? exp));
  const setAllDates = (field: "eff" | "exp", v: string) => {
    if (!v) return;
    const dflt = field === "eff" ? eff : exp;
    setEntries((prev) => new Map([...prev].map(([k, x]) => [k, x.action === "SET" ? { ...x, [field]: v === dflt ? null : v } : x])));
    setDirty(true);
  };
  const approverChanged = d.changes.filter((c) => c.changed_at_approval).length;
  // Price box: room for 5 decimals ("299.13214"), wider when a longer price
  // is typed; its column grows with it (box + gap + incl/excl tag + padding).
  const priceChars = Math.max(9, ...[...entries.values()].map((x) => x.text.length));
  const priceBox = Math.ceil(priceChars * 7.3) + 12; // 12px mono text + 4px padding each side
  const anyApproverDot = d.changes.some((c) => c.changed_at_approval);
  const priceCol = (editable ? priceBox + 4 + 20 + 8 : 104) + (anyApproverDot ? 10 : 0);
  const allPicked = visible.length > 0 && visible.every((r) => picked.has(r.key));

  return (
    <div className="screen h-full flex flex-col gap-2 overflow-hidden" style={{ maxWidth: "none" }}>
      {/* Header (2026-12-06, as price batches): two compact rows so the grid
          gets the room. Row 1: deal, status, notes, actions. Row 2: dates,
          description, incl / excl, filters, where it loads, tools. Who /
          when / history sit behind the (i). */}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-ghost px-2" onClick={goBack} title="Back">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <h1 className="text-base font-semibold whitespace-nowrap">Deal #{d.id}</h1>
        <StatusPill status={d.status} />
        {isEdit && (
          <span className="rounded border border-gray-300 bg-gray-50 px-2 py-0.5 text-xs font-semibold text-gray-700">{KIND_TEXT[kind].title}</span>
        )}
        <MenuPopover ariaLabel="Deal details" triggerClass="text-gray-400 hover:text-gray-700" trigger={<Info className="w-4 h-4" />} width={320}>
          <div>
            Created by <b>{d.created_by}</b> {fmtWhen(d.created_at)}
          </div>
          {d.submitted_by && (
            <div>
              Sent for approval by <b>{d.submitted_by}</b> {fmtWhen(d.submitted_at)}
            </div>
          )}
          {d.applied_at && (
            <div>
              Approved by <b>{d.applied_by}</b> {fmtWhen(d.applied_at)}
            </div>
          )}
          {d.cancelled_at && (
            <div>
              Cancelled by <b>{d.cancelled_by}</b> {fmtWhen(d.cancelled_at)}
            </div>
          )}
          {d.history.length > 0 && (
            <div className="mt-1.5 border-t border-gray-100 pt-1">
              <div className="font-semibold text-gray-600">History</div>
              {d.history.map((h, i) => (
                <div key={i}>
                  {fmtWhen(h.at)}: <b>{h.by}</b> {EVENT_TEXT[h.event] ?? h.event.toLowerCase()}
                  {h.note && <span className="text-gray-600">: {h.note}</span>}
                </div>
              ))}
            </div>
          )}
        </MenuPopover>
        {status === "SUBMITTED" && (
          <span
            className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs text-amber-900"
            title={canApprove ? "Change it if needed, then approve, or send it back with a reason." : "An approver will approve it or send it back to you."}
          >
            <b>Waiting for approval</b> · {d.submitted_by} {fmtWhen(d.submitted_at)}
          </span>
        )}
        {d.sent_back && (
          <DotPopover
            dotClass="bg-red-500"
            ariaLabel="Sent back"
            label={
              <span className="max-w-[360px] truncate rounded border border-red-300 bg-red-50 px-2 py-0.5 text-xs text-red-800">
                <b>Sent back:</b> {d.sent_back_note}
              </span>
            }
          >
            Sent back by {d.sent_back_by} {fmtWhen(d.sent_back_at)}:
            <div className="mt-0.5 text-gray-900">{d.sent_back_note}</div>
          </DotPopover>
        )}
        {(approverChanged > 0 || d.removed_at_approval.length > 0) && (
          <DotPopover
            dotClass="bg-violet-500"
            ariaLabel="Changed by the approver"
            label={
              <span className="text-xs text-violet-800">
                {approverChanged > 0 && `${approverChanged} changed`}
                {approverChanged > 0 && d.removed_at_approval.length > 0 && ", "}
                {d.removed_at_approval.length > 0 && `${d.removed_at_approval.length} removed`}
              </span>
            }
          >
            {approverChanged > 0 && (
              <div>
                The approver changed {approverChanged} line{approverChanged === 1 ? "" : "s"}: the lines with a violet dot.
              </div>
            )}
            {d.removed_at_approval.length > 0 && (
              <div className={approverChanged > 0 ? "mt-1" : ""}>Removed: {d.removed_at_approval.map((r) => r.stock_code).join(", ")}</div>
            )}
          </DotPopover>
        )}
        <div className="flex items-center gap-1.5 ml-auto">
          {status === "DRAFT" && (
            <button
              className="btn btn-secondary py-1 px-2 text-xs"
              disabled={busy}
              onClick={async () => {
                const ok = await confirmDialog({
                  title: "Delete This Draft?",
                  message: "The deal and its lines are deleted. Nothing was written to Evolution.",
                  confirmLabel: "Delete",
                  tone: "danger",
                });
                if (ok)
                  run("delete it", async () => {
                    await dealsApi.deleteLoad(loadId);
                    onBack();
                  });
              }}
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete draft
            </button>
          )}
          {status === "SUBMITTED" && canApprove && (
            <button
              className="btn btn-secondary py-1 px-2 text-xs"
              disabled={busy}
              onClick={async () => {
                const ok = await confirmDialog({
                  title: "Cancel This Deal?",
                  message: "Nothing is written to Evolution.",
                  confirmLabel: "Cancel Deal",
                  cancelLabel: "Keep It",
                  tone: "danger",
                });
                if (ok)
                  run("cancel it", async () => {
                    applyDetail(await dealsApi.cancel(loadId));
                    notifyBatchesChanged();
                  });
              }}
            >
              Cancel
            </button>
          )}
          {editable && (
            <button className="btn btn-secondary py-1 px-2 text-xs" disabled={busy || !dirty} onClick={save}>
              <Save className="w-3.5 h-3.5" /> {status === "SUBMITTED" ? "Save changes" : "Save draft"}
            </button>
          )}
          {status === "SUBMITTED" && canApprove && (
            <button className="btn btn-secondary py-1 px-2 text-xs" disabled={busy} onClick={() => setModal("sendback")}>
              <Undo2 className="w-3.5 h-3.5" /> Send back…
            </button>
          )}
          {status === "DRAFT" && !canApprove && (
            <button
              className="btn btn-primary py-1 px-2 text-xs"
              // Sent back: change something before sending it again (the
              // server checks too). Unsaved edits count: they're saved first.
              disabled={busy || lineCount === 0 || (d.sent_back && !d.revised && !dirty)}
              title={d.sent_back && !d.revised && !dirty ? "Nothing has changed since it was sent back. Change something first." : undefined}
              onClick={() =>
                run("send it for approval", async () => {
                  await saveIfDirty();
                  applyDetail(await dealsApi.submit(loadId));
                  notifyBatchesChanged();
                  setNotice("Sent for approval.");
                })
              }
            >
              <Send className="w-3.5 h-3.5" /> Send for approval
            </button>
          )}
          {status === "SUBMITTED" && !canApprove && (
            <button
              className="btn btn-secondary py-1 px-2 text-xs"
              disabled={busy}
              onClick={() =>
                run("take it back", async () => {
                  applyDetail(await dealsApi.withdraw(loadId));
                  notifyBatchesChanged();
                })
              }
            >
              Take back to draft
            </button>
          )}
          {canApprove && (status === "DRAFT" || status === "SUBMITTED") && (
            <button
              className="btn btn-primary py-1 px-2 text-xs"
              disabled={busy || lineCount === 0}
              onClick={() =>
                run("prepare the approval", async () => {
                  await saveIfDirty();
                  setModal("preview");
                })
              }
            >
              <Check className="w-3.5 h-3.5" /> Approve
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="flex w-fit max-w-full self-start items-start gap-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* The customer's proposal behind this load (2026-12-10): needed before
          it can be sent for approval or approved. */}
      {d && (
        <div className="self-start">
          <BatchPropDocs
            kind="DEAL"
            batchId={loadId}
            editable={editable}
            noProposalReason={d.no_proposal_reason}
            newDefaults={{
              title: description || undefined,
              date_from: eff || undefined,
              date_to: exp || undefined,
              target_code: targets.map((t) => t.code).join(", ") || undefined,
            }}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {kind === "NEW" ? (
          <>
        {/* The deal: dates, description, incl / excl */}
        <span className="text-gray-500" title="Lines use these dates unless a line has its own">
          From
        </span>
        {editable ? (
          <span style={{ width: 118 }}>
            <DateInput className="input py-0.5 text-xs" value={eff} onChange={(v) => { setEff(v); setDirty(true); }} />
          </span>
        ) : (
          <span className="font-semibold">{shortDate(eff)}</span>
        )}
        <span className="text-gray-500">to</span>
        {editable ? (
          <span style={{ width: 118 }}>
            <DateInput className="input py-0.5 text-xs" value={exp} onChange={(v) => { setExp(v); setDirty(true); }} />
          </span>
        ) : (
          <span className="font-semibold">{shortDate(exp)}</span>
        )}
          </>
        ) : (
          <span className="text-gray-600">{KIND_TEXT[kind].hint}</span>
        )}
        {isEdit && canDates && setDates.length > 0 && (
          <span className="inline-flex items-center gap-1.5" title="Sets every line's dates (each line can still have its own)">
            <span className="text-gray-500">All lines from</span>
            <span style={{ width: 118 }}>
              <DateInput className="input py-0.5 text-xs" value={commonFrom} onChange={(v) => setAllDates("eff", v)} />
            </span>
            <span className="text-gray-500">to</span>
            <span style={{ width: 118 }}>
              <DateInput className="input py-0.5 text-xs" value={commonTo} onChange={(v) => setAllDates("exp", v)} />
            </span>
          </span>
        )}
        {kind === "END" && editable && (
          <span className="inline-flex items-center gap-1.5" title="Sets every line's last day (each line can still have its own)">
            <span className="text-gray-500">Last day</span>
            <span style={{ width: 118 }}>
              <DateInput className="input py-0.5 text-xs" value={commonEnd} onChange={setAllEnd} />
            </span>
          </span>
        )}
        {editable ? (
          <input
            className="input"
            style={{ width: 180 }}
            placeholder="Description"
            value={description}
            maxLength={200}
            onChange={(e) => {
              setDescription(e.target.value);
              setDirty(true);
            }}
          />
        ) : (
          description && <span className="text-gray-700 truncate max-w-[220px]">{description}</span>
        )}
        {(kind === "NEW" || kind === "EDIT" || kind === "PRICE") && (
          <IncExToggle
            value={mode}
            disabled={!editable}
            onChange={(m) => {
              setMode(m);
              // A price change: the lines are already there, so switch them all.
              if (kind === "EDIT" || kind === "PRICE") {
                setEntries((prev) => new Map([...prev].map(([k, x]) => [k, x.action === "SET" ? { ...x, ie: m } : x])));
              }
              setDirty(true);
            }}
          />
        )}

        <span className="mx-1 h-5 w-px bg-gray-200" />

        {/* Which items, and where it loads */}
        <LoadsInto
          targets={targets}
          refKey={refKey}
          tkey={tkey}
          editable={editable && !isEdit}
          onShow={setRefKey}
          onRemove={(k) => {
            setTargets((p) => p.filter((x) => tkey(x) !== k));
            setDirty(true);
          }}
          onAdd={(h: TargetHit) => {
            setTargets((p) => [...p, { target_type: h.target_type, target_id: h.target_id, code: h.code, name: h.name, contract_id: h.contract_id }]);
            setDirty(true);
          }}
        />
        {!isEdit && (
          <label className="inline-flex items-center gap-1 cursor-pointer" title="Only the items in this deal">
            <input type="checkbox" checked={onlyLoad} onChange={(e) => setOnlyLoad(e.target.checked)} />
            In this deal only
          </label>
        )}

        <input
          className="input"
          style={{ width: 170 }}
          placeholder="Search code, item, category…"
          title="Filters the lines by code, description or category. Hidden lines keep their prices and are saved."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          ref={searchRef}
          onKeyDown={(e) => {
            if ((e.key === "Tab" && !e.shiftKey) || e.key === "Enter" || e.key === "ArrowDown") {
              if (focusFirstBox()) e.preventDefault();
            }
          }}
        />
        <span className="text-gray-500 whitespace-nowrap" title="Lines shown / all lines. Hidden lines are still saved.">
          {visible.length} of {totalLines} lines
        </span>
        <GroupFilter groups={items.map((i) => i.item_group)} value={groups} onChange={setGroups} />
        {/* Totals and tools */}
        <span className="ml-auto text-gray-600">
          <b>{lineCount}</b> line{lineCount === 1 ? "" : "s"}
          {missingPrice > 0 && (
            <span className="text-red-700 font-semibold" title={missingCodes.join(", ")}>
              {" "}
              · no price on {missingCodes.slice(0, 3).join(", ")}
              {missingPrice > 3 ? ` +${missingPrice - 3}` : ""}
            </span>
          )}
          {dirty && editable && <span className="text-amber-700 font-semibold"> · not saved</span>}
        </span>
        {ticks && pickedRows.length > 0 && (
          <MenuPopover
            ariaLabel="Ticked items"
            width={200}
            triggerClass="inline-flex items-center gap-1 rounded border border-blue-400 bg-blue-50 px-2 py-1 text-blue-800"
            trigger={
              <>
                {pickedRows.length} ticked <ChevronDown className="w-3 h-3" />
              </>
            }
          >
            <div className="flex flex-col items-start gap-1">
              {kind === "NEW" && (
                <>
                  <button className="hover:underline" onClick={() => setModal("pct")}>
                    % off the list price
                  </button>
                  <button className="hover:underline" onClick={() => setModal("dates")}>
                    Set their dates
                  </button>
                  <button className="hover:underline" onClick={() => setModal("end")}>
                    End their deals
                  </button>
                </>
              )}
              <button
                className="hover:underline disabled:text-gray-400 disabled:no-underline"
                disabled={!pickedRows.some((r) => entries.has(r.key))}
                onClick={() => {
                  pickedRows.forEach((r) => setEntry(r.key, r.it.stock_id, null));
                  setPicked(new Set());
                }}
              >
                Remove from the deal
              </button>
              <button className="mt-1 text-gray-500 hover:underline" onClick={() => setPicked(new Set())}>
                Untick all
              </button>
            </div>
          </MenuPopover>
        )}
        {editable && kind === "NEW" && (
          <>
            <button className="btn btn-secondary py-1 px-2" onClick={() => setModal("paste")} title="Paste from Excel">
              <ClipboardPaste className="w-3.5 h-3.5" />
            </button>
            <button className="btn btn-secondary py-1 px-2" onClick={() => setModal("copy")} title="Copy deals from a contract">
              <Copy className="w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>

      {/* Grid: item | As (unit / pack) | Now (list, current deal + its dates) | New Deal */}
      <div className="flex-1 min-h-0 overflow-auto border border-gray-200 rounded">
        {/* Fixed column widths (2026-12-06): sized for what a line shows once a
            price is typed (converted price, %, date boxes), so nothing shifts
            while typing. Description takes whatever room is left. */}
        <table className="w-full text-xs border-collapse" style={{ tableLayout: "fixed", minWidth: 680 + priceCol + (editable ? 140 : 0) }}>
          <colgroup>
            {ticks && <col style={{ width: 24 }} />}
            <col style={{ width: 44 }} />
            <col />
            <col style={{ width: 32 }} />
            <col style={{ width: 44 }} />
            <col style={{ width: 62 }} />
            <col style={{ width: 78 }} />
            <col style={{ width: 108 }} />
            <col style={{ width: priceCol }} />
            <col style={{ width: 88 }} />
            <col style={{ width: 44 }} />
            <col style={{ width: 44 }} />
            <col style={{ width: editable ? 98 : 70 }} />
            <col style={{ width: editable ? 98 : 70 }} />
          </colgroup>
          <thead className="bg-gray-100 sticky top-0 z-10 text-gray-700">
            <tr className="text-left">
              {/* Ticks drive the toolbar tools, so only while the deal can be changed. */}
              {ticks && (
                <th rowSpan={2} className="px-1 py-1 w-6 border-b border-gray-300">
                  <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(visible.map((r) => r.key)))} />
                </th>
              )}
              <th rowSpan={2} className="px-2 py-1 border-b border-gray-300">Code</th>
              <th rowSpan={2} className="px-2 py-1 border-b border-gray-300">Description</th>
              <th rowSpan={2} className="px-2 py-1 text-right border-b border-gray-300">Pack</th>
              <th rowSpan={2} className="px-2 py-1 text-center border-b border-gray-300 border-l border-gray-200" title="Prices on this line are per unit or per pack">
                <div>As</div>
                {canPrice && <ModeToggle small mode={defaultAs} onChange={switchAll} title="Switch every line to unit or pack prices" />}
              </th>
              <th colSpan={3} className="px-2 pt-1 text-center border-l border-gray-200 text-gray-600">
                Now <span className="font-normal text-gray-500">(Incl)</span>
              </th>
              <th colSpan={6} className="px-2 pt-1 text-center border-l border-blue-200 bg-blue-50 text-blue-900">
                {KIND_TEXT[kind].group}{" "}
                {kind === "NEW" && <span className="font-normal text-blue-700">({mode === "E" ? "Excl" : "Incl"})</span>}
              </th>
            </tr>
            <tr className="text-left">
              <th className="px-2 py-1 text-right border-b border-gray-300 border-l border-gray-200">List</th>
              <th className="px-2 py-1 text-right border-b border-gray-300">Deal</th>
              <th className="px-2 py-1 border-b border-gray-300">Dates</th>
              <th className="pl-1 py-1 text-right border-b border-gray-300 border-l border-blue-200 bg-blue-50" style={{ paddingRight: 28 }}>
                Price
              </th>
              <th className="px-2 py-1 text-right border-b border-gray-300 bg-blue-50" title="The new price the other way round: per unit for a pack price, per pack for a unit price">
                Converted
              </th>
              <th className="px-2 py-1 text-right border-b border-gray-300 bg-blue-50">vs List</th>
              <th className="px-2 py-1 text-right border-b border-gray-300 bg-blue-50">GP</th>
              <th className="px-1 py-1 border-b border-gray-300 bg-blue-50" title="Type or pick a date to change it for that line (blue = the line's own date)">From</th>
              <th className="px-1 py-1 border-b border-gray-300 bg-blue-50" title="Type or pick a date to change it for that line (blue = the line's own date)">To</th>
            </tr>
          </thead>
          <tbody onKeyDown={moveInGrid}>
            {catalog == null ? (
              <tr>
                <td colSpan={ticks ? 14 : 13} className="px-2 py-6 text-center text-gray-500">
                  Loading items…
                </td>
              </tr>
            ) : visible.length === 0 ? (
              <tr>
                <td colSpan={ticks ? 14 : 13} className="px-2 py-6 text-center text-gray-500">
                  {onlyLoad ? "No lines yet: untick 'Only lines in this deal' and type prices." : "No items match."}
                </td>
              </tr>
            ) : (
              visible.map((row, rowIdx) => {
                const it = row.it;
                const rk = row.key;
                const sid = it.stock_id;
                const e = entries.get(rk);
                const isSet = e?.action === "SET";
                const rowAs: EntryMode = isSet ? e!.as : defaultAs;
                const show = (u: number) => fmtAs(rowAs, u, it.pack_size);
                const ch = changeById.get(rk);
                const unit = e && isSet ? unitOf(it, e) : null;
                const incl = e && isSet ? inclOf(it, e) : null;
                // Hover the new price (tag or unit/pack): incl and excl, unit and pack.
                const newVat = unit != null && e ? bothVat(unit, e.ie, it.tax_rate) : null;
                const vs = incl != null && it.list_incl ? ((incl - it.list_incl) / it.list_incl) * 100 : null;
                const gp = incl != null ? gpPct(incl, it.tax_rate, it.cost) : null;
                const lineEff = e?.eff ?? eff;
                const deals = (it.deals ?? []).filter((x) => x.exp >= lineEff);
                // A line that changes ONE existing deal (Stop early / Delete /
                // Edit from a contract) shows that deal, not just the first
                // one running (2026-12-08: 120 showed 08 Dec while the line
                // removed the 09 Dec deal).
                const cur = (e?.lineId != null && (it.deals ?? []).find((x) => x.line_id === e.lineId)) || deals[0];
                const others = deals.filter((x) => x !== cur);
                return (
                  <tr key={rk} className={`row-hl border-b border-gray-100 ${e ? "bg-yellow-50/60" : ""}`}>
                    {ticks && (
                      <td className="px-1 py-0.5">
                        <input
                          type="checkbox"
                          checked={picked.has(rk)}
                          onChange={() =>
                            setPicked((p) => {
                              const n = new Set(p);
                              n.has(rk) ? n.delete(rk) : n.add(rk);
                              return n;
                            })
                          }
                        />
                      </td>
                    )}
                    <td className="px-2 py-0.5 font-mono">{it.code}</td>
                    <td className="px-2 py-0.5 truncate" title={it.description}>
                      {it.description}
                    </td>
                    <td className="px-2 py-0.5 text-right">{it.pack_size}</td>
                    <td className="px-2 py-0.5 text-center border-l border-gray-100">
                      {e?.action === "END" ? DASH : canPrice ? (
                        <ModeToggle
                          small
                          mode={rowAs}
                          onChange={(as) => (e ? setEntry(rk, sid, { as }) : setEntry(rk, sid, { as, ie: mode }))}
                          title="This line as a unit or a pack price"
                        />
                      ) : (
                        <span className="text-gray-600">{rowAs === "P" ? "Pack" : "Unit"}</span>
                      )}
                    </td>
                    {/* Now */}
                    <td className="px-2 py-0.5 text-right font-mono border-l border-gray-100">
                      {it.list_incl != null ? (
                        <VatHover label="Price list" incl={it.list_incl} excl={it.list_excl} packSize={it.pack_size}>
                          {show(it.list_incl)}
                        </VatHover>
                      ) : <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-2 py-0.5 text-right font-mono whitespace-nowrap">
                      {cur ? (
                        <span>
                          <VatHover label="Current deal" {...bothVat(cur.price ?? 0, cur.mode, it.tax_rate)} packSize={it.pack_size}>
                            {show(cur.price ?? 0)}
                          </VatHover>
                          {cur.mode === "E" && <span className="ml-1 text-[10px] text-gray-500">excl</span>}
                        </span>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                    {/* Dates, then "+N" for the item's other deals: in its own
                        spot so it never sits on top of the deal price. */}
                    <td className="px-1 py-0.5 whitespace-nowrap text-gray-600">
                      {cur && (
                        <span className="inline-flex w-full items-center justify-between gap-1">
                          <span className="truncate" title={`${shortDate(cur.eff)} – ${shortDate(cur.exp)}`}>
                            {dayMonth(cur.eff)} – {dayMonth(cur.exp)}
                          </span>
                          {others.length > 0 && (
                            <MenuPopover
                              ariaLabel={`${others.length} other deal${others.length === 1 ? "" : "s"} on this item`}
                              width={240}
                              triggerClass="shrink-0 rounded-full bg-gray-200 px-1.5 font-sans text-[10px] font-semibold leading-4 text-gray-700 hover:bg-gray-300"
                              trigger={<>+{others.length}</>}
                            >
                              <div className="mb-1 font-semibold text-gray-800">
                                {deals.length} deals from {shortDate(lineEff)}
                              </div>
                              <table className="w-full font-mono text-[11px]">
                                <tbody>
                                  {[cur, ...others].map((x, i) => (
                                    <tr key={x.line_id ?? i} className={i === 0 ? "font-semibold" : ""}>
                                      <td className="py-0.5 pr-2 text-right">{show(x.price ?? 0)}</td>
                                      <td className="py-0.5 pr-2 font-sans text-gray-500">{modeLabel(x.mode)}</td>
                                      <td className="py-0.5 font-sans whitespace-nowrap text-gray-700">
                                        {shortDate(x.eff)} – {shortDate(x.exp)}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              <div className="mt-1 text-gray-500">
                                {e?.lineId != null ? "Bold = the deal this line changes." : "Bold = the one shown in the grid."}
                              </div>
                            </MenuPopover>
                          )}
                        </span>
                      )}
                    </td>
                    {/* New deal */}
                    <td className="px-1 py-0.5 whitespace-nowrap text-right border-l border-blue-100">
                      {ch?.changed_at_approval && (
                        // Changed by the approver (2026-12-06, as price batches): a
                        // violet dot; click it for what it was.
                        <span className="mr-1 inline-block align-middle">
                          <DotPopover dotClass="bg-violet-500" ariaLabel="Changed by the approver" width={220}>
                            <div className="font-semibold text-violet-800">
                              {ch.submitted_price == null && ch.submitted_exp == null ? "Added by the approver" : "Changed by the approver"}
                            </div>
                            {ch.submitted_price != null && (
                              <div>
                                Was <span className="font-mono">{show(ch.submitted_price)}</span>
                                {rowAs === "P" ? " a pack" : " a unit"}
                              </div>
                            )}
                            {ch.submitted_exp != null && ch.submitted_exp !== (e?.exp ?? exp) && <div>To date was {shortDate(ch.submitted_exp)}</div>}
                          </DotPopover>
                        </span>
                      )}
                      {e?.action === "END" ? (
                        <span
                          className={`inline-block rounded px-1 text-[10px] font-semibold leading-4 whitespace-nowrap ${
                            kind === "REMOVE" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"
                          }`}
                          title={
                            kind === "REMOVE"
                              ? "Taken off the contract: a running deal stops today, a later one is deleted"
                              : "This item's current deals end on the day in To (deals starting later are removed)"
                          }
                        >
                          {kind === "REMOVE" ? "Remove" : "End deal"}
                        </span>
                      ) : canPrice ? (
                        <span className="inline-flex items-center gap-1">
                          <input
                            data-field={`deal-price:${rowIdx}`}
                            onFocus={(ev) => {
                              const el = ev.currentTarget;
                              requestAnimationFrame(() => el.select());
                            }}
                            className={`input text-right font-mono text-xs py-0 px-1 ${e && unitOf(it, e) == null && e.text ? "border-red-400" : ""}`}
                            style={{ width: priceBox }}
                            value={e?.text ?? ""}
                            placeholder={rowAs === "P" ? "pack" : "unit"}
                            onChange={(ev) => {
                              const t = cut5(ev.target.value);
                              if (!t.trim() && e && !e.eff && !e.exp && e.lineId == null) setEntry(rk, sid, null);
                              else setEntry(rk, sid, { text: t, pct: null, ie: e?.ie ?? mode });
                            }}
                            onPaste={(ev) => {
                              const txt = ev.clipboardData.getData("text");
                              if (!txt.includes("\n")) return;
                              ev.preventDefault();
                              const vals = txt.replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean);
                              const start = visible.findIndex((v) => v.key === rk);
                              vals.forEach((v, k) => {
                                const r = visible[start + k];
                                if (r && parsePrice(v) != null)
                                  setEntry(r.key, r.it.stock_id, { action: "SET", text: cut5(v), pct: null, ie: entries.get(r.key)?.ie ?? mode });
                              });
                            }}
                          />
                          <span className="inline-block w-5 text-left text-[10px] text-gray-500">
                            {e && isSet && e.text.trim() && newVat ? (
                              <VatHover label="New deal" {...newVat} packSize={it.pack_size}>
                                {modeLabel(e.ie)}
                              </VatHover>
                            ) : ""}
                          </span>
                        </span>
                      ) : e && parsePrice(e.text) != null ? (
                        <span className="font-mono font-semibold">
                          {e.as === "P" ? fmtNumber(parsePrice(e.text)!) : fmtPrice(parsePrice(e.text)!)}
                          <span className="ml-1 inline-block w-5 text-left text-[10px] font-normal text-gray-500">
                            {newVat ? (
                              <VatHover label="New deal" {...newVat} packSize={it.pack_size}>
                                {modeLabel(e.ie)}
                              </VatHover>
                            ) : modeLabel(e.ie)}
                          </span>
                        </span>
                      ) : null}
                    </td>
                    <td className="px-1 py-0.5 text-right font-mono whitespace-nowrap">
                      {e?.action === "END" && DASH}
                      {unit != null && newVat && (
                        <VatHover label="New deal" {...newVat} packSize={it.pack_size}>
                          {e!.as === "P" ? fmtPrice(unit) : fmtNumber(inMode("P", unit, it.pack_size))}{" "}
                          <span className="font-sans text-[10px] text-gray-400">{e!.as === "P" ? "/unit" : "/pack"}</span>
                        </VatHover>
                      )}
                    </td>
                    <td className={`px-2 py-0.5 text-right ${vs != null && vs > 0 ? "text-red-700 font-semibold" : ""}`} title={vs != null && vs > 0 ? "Above the list price" : ""}>
                      {vs != null ? `${vs > 0 ? "+" : ""}${vs.toFixed(1)}%` : e?.action === "END" ? DASH : ""}
                    </td>
                    <td className={`px-2 py-0.5 text-right ${gp != null && gp < 10 ? "text-red-700 font-semibold" : ""}`}>
                      {gp != null ? (
                        `${gp.toFixed(1)}%`
                      ) : incl != null && it.cost == null ? (
                        <span className="text-gray-400 font-normal" title="Evolution has no average cost for this item in 01.HOF_MAK or 01.HOF_POL">
                          no cost
                        </span>
                      ) : e?.action === "END" ? (
                        DASH
                      ) : (
                        ""
                      )}
                    </td>
                    <td className="px-1 py-0.5 whitespace-nowrap">
                      {isSet && (
                        <LineDate
                          field={`deal-from:${rowIdx}`}
                          value={e!.eff ?? eff}
                          own={!!e!.eff && e!.eff !== eff}
                          editable={canDates}
                          onChange={(v) => setEntry(rk, sid, { eff: v === eff ? null : v })}
                        />
                      )}
                      {e?.action === "END" && DASH}
                    </td>
                    <td className="px-1 py-0.5 whitespace-nowrap">
                      {isSet && (
                        <LineDate
                          field={`deal-to:${rowIdx}`}
                          value={e!.exp ?? exp}
                          own={!!e!.exp && e!.exp !== exp}
                          editable={canDates}
                          onChange={(v) => setEntry(rk, sid, { exp: v === exp ? null : v })}
                        />
                      )}
                      {e?.action === "END" &&
                        (kind === "REMOVE" ? (
                          DASH
                        ) : (
                          // The last day the item's current deals apply.
                          <LineDate field={`deal-to:${rowIdx}`} value={e.eff ?? dayBefore(today())} own editable={editable} onChange={(v) => setEntry(rk, sid, { eff: v })} />
                        ))}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {status === "APPLIED" && d.write_log.length > 0 && (
        <WrittenToEvolution
          rows={d.write_log}
          targets={d.target_list}
          items={items}
          enteredAs={new Map(d.changes.map((c) => [c.stock_id, (c.entered_as ?? "U") as EntryMode]))}
        />
      )}

      {modal === "pct" && (
        <PctModal
          count={pickedRows.length}
          mode={mode}
          onClose={() => setModal(null)}
          onApply={(pct, step, dir) => {
            let n = 0;
            pickedRows.forEach(({ it, key }) => {
              const list = mode === "E" ? it.list_excl : it.list_incl;
              if (!list) return;
              const base = inMode(defaultAs, list, it.pack_size);
              setEntry(key, it.stock_id, { action: "SET", as: defaultAs, ie: mode, text: num(adjustPrice(base, -pct, step, dir)), pct: -pct });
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
            pickedRows.forEach(({ it, key }) => {
              const cur = entries.get(key);
              if (cur?.action === "SET") setEntry(key, it.stock_id, { eff: e1 === eff ? null : e1, exp: x1 === exp ? null : x1 });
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
            pickedRows.forEach(({ it, key }) => setEntry(key, it.stock_id, { action: "END", eff: on, exp: null, text: "", pct: null }));
            setModal(null);
          }}
        />
      )}
      {modal === "paste" && (
        <PasteModal
          defaultAs={defaultAs}
          items={items}
          mode={mode}
          onClose={() => setModal(null)}
          onPaste={(rows, as) => {
            rows.forEach((r) => setEntry(entryKey(r.stockId), r.stockId, { action: "SET", as, ie: mode, text: num(r.price), pct: null, eff: r.eff ?? null, exp: r.exp ?? null }));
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
                setEntry(entryKey(l.stock_id), l.stock_id, { action: "SET", as: "U", ie: l.mode, text: num(l.price), pct: null });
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
            setNotice(`Approved by ${x.applied_by ?? "you"} and written to Evolution: ${total} change${total === 1 ? "" : "s"}.`);
          }}
        />
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
    </div>
  );
}

// -- small parts -----------------------------------------------------------------------

/** The customers / groups the deal loads into, as a dropdown (like the
 *  price lists on a price batch). Picking one shows its list prices and
 *  current deals in the grid. */
function LoadsInto({
  targets,
  refKey,
  tkey,
  editable,
  onShow,
  onRemove,
  onAdd,
}: {
  targets: LoadTarget[];
  refKey: string;
  tkey: (t: { target_type: string; target_id: number }) => string;
  editable: boolean;
  onShow: (k: string) => void;
  onRemove: (k: string) => void;
  onAdd: (h: TargetHit) => void;
}) {
  const ref = targets.find((t) => tkey(t) === refKey) ?? targets[0];
  return (
    <MenuPopover
      ariaLabel="Loads into"
      width={420}
      triggerClass="inline-flex items-center gap-1.5 rounded border border-gray-300 bg-white px-2 py-1 hover:bg-gray-50 max-w-[460px]"
      trigger={
        <>
          <span className="font-semibold">Loads into</span>
          {ref ? (
            <>
              <TargetKind type={ref.target_type} />
              <span className="font-mono" title={ref.name}>
                {ref.code}
              </span>
              {targets.length > 1 && <span className="rounded-full bg-blue-100 px-1.5 text-[10px] font-semibold text-blue-800">+{targets.length - 1}</span>}
            </>
          ) : (
            <span className="text-red-700">nobody yet</span>
          )}
          <ChevronDown className="w-3 h-3 flex-shrink-0" />
        </>
      }
    >
      <div className="mb-1.5 text-gray-500">
        Every line goes to all of these. Click one to show its list prices and current deals in the grid.
      </div>
      <div className="max-h-64 overflow-auto">
        {targets.map((t) => {
          const k = tkey(t);
          const on = k === refKey;
          return (
            <div key={k} className={`flex items-center gap-1.5 rounded px-1 py-1 ${on ? "bg-blue-50" : "hover:bg-gray-50"}`}>
              <button className="flex flex-1 min-w-0 items-center gap-1.5 text-left" onClick={() => onShow(k)} title="Show this one's prices in the grid">
                <span className={`inline-block w-2.5 h-2.5 flex-shrink-0 rounded-full border ${on ? "border-blue-600 bg-blue-600" : "border-gray-400"}`} />
                <TargetKind type={t.target_type} />
                <span className="font-mono">{t.code}</span>
                <span className="truncate flex-1 text-gray-700">{t.name}</span>
                {t.contract_id ? (
                  <span className="text-gray-400">#{t.contract_id}</span>
                ) : (
                  <span className="text-amber-700" title="Created when the deal is approved">new contract</span>
                )}
              </button>
              {editable && targets.length > 1 && (
                <button className="text-gray-400 hover:text-red-600 px-0.5" title="Take this one off the deal" onClick={() => onRemove(k)}>
                  ×
                </button>
              )}
            </div>
          );
        })}
      </div>
      {editable && (
        <div className="mt-1.5 border-t border-gray-100 pt-1.5">
          <TargetSearch width="100%" placeholder="Add a customer or group…" exclude={targets.map(tkey)} onPick={onAdd} />
        </div>
      )}
    </MenuPopover>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function Chip({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={`rounded border px-1.5 py-0.5 ${cls}`}>{children}</span>;
}

/** A cell that doesn't apply to this kind of change. */
const DASH = <span className="font-sans text-gray-300">—</span>;

/** A row with no price and no dates of its own (e.g. only its Unit / Pack clicked): not a line. */
function isBlank(e: { action: string; text: string; eff: string | null; exp: string | null }) {
  return e.action === "SET" && !e.text.trim() && !e.eff && !e.exp;
}

/** A real line of the load. A line for a ticked deal always is, even with its
 *  price cleared (then it's flagged "no price" rather than dropped). */
function isLine(e: Entry) {
  return e.lineId != null || !isBlank(e);
}

/** What each kind of deal load is called and asks for. */
const KIND_TEXT: Record<LoadKind, { title: string; group: string; hint: string }> = {
  NEW: { title: "New deals", group: "New Deal", hint: "" },
  EDIT: {
    title: "Edit deals",
    group: "Changed To",
    hint: "Change the price, the dates or both. Same price: the deal keeps its start and gets the new To date. A new price starts today.",
  },
  PRICE: { title: "Change prices", group: "New Price", hint: "Type the new prices. The dates stay as they are (a running deal changes from today)." },
  DATES: { title: "Change dates", group: "New Dates", hint: "Change the dates for all lines or per line. The prices stay as they are." },
  END: { title: "Stop early", group: "Stopping", hint: "Each deal stops after its last day." },
  REMOVE: { title: "Delete from contract", group: "Deleting", hint: "Running deals stop today. Deals still to start are deleted." },
};

/** "9 Dec" (no year), for the narrow Now dates column. */
function dayMonth(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString("en-ZA", { day: "numeric", month: "short" });
}

/** A line's From / To: a small round date box. Type dd/mm/yyyy, or click
 *  the calendar to pick (opens on the first click). Blue = the line's own
 *  date, not the deal's. */
function LineDate({ value, own, editable, onChange, field }: {
  value: string; own: boolean; editable: boolean; onChange: (iso: string) => void; field?: string;
}) {
  if (!editable) return <span className={own ? "text-blue-700 font-semibold" : "text-gray-700"}>{shortDate(value)}</span>;
  return (
    <div title={own ? "This line's own date" : "The deal's date: change it to give this line its own"}>
      <DateInput className={`input date-pill${own ? " date-pill-own" : ""}`} value={value} onChange={onChange} selectOnFocus field={field} />
    </div>
  );
}

/** A price in the line's terms: per unit (up to 5 decimals) or per pack (2 decimals). */
function fmtAs(as: EntryMode, unit: number, packSize: number): string {
  return as === "P" ? fmtNumber(inMode("P", unit, packSize)) : fmtPrice(unit);
}

const CHANGE_WORD: Record<string, string> = {
  ADD: "New deal",
  SPLIT: "Carries on after",
  END: "Ended",
  MOVE: "New start date",
  SHORTEN: "New dates",
  DELETE: "Removed (replaced)",
};

/** What an approved deal wrote to Evolution: one block per customer / group
 *  (its contract), then that contract's lines. */
function WrittenToEvolution({
  rows,
  targets,
  items,
  enteredAs,
}: {
  rows: WriteLogRow[];
  targets: LoadTarget[];
  items: DealCatalogItem[];
  /** How each item was loaded in this deal (unit or pack price). */
  enteredAs: Map<number, EntryMode>;
}) {
  const byCode = new Map(items.map((i) => [i.code.trim().toUpperCase(), i]));
  const mixedModes = new Set(rows.filter((r) => r.stock_code && r.mode).map((r) => r.mode)).size > 1;
  const codes = [...new Set([...targets.map((t) => t.code), ...rows.map((r) => r.target_code)])];
  const first = rows[0];
  return (
    <div className="border border-gray-200 rounded max-h-80 overflow-auto text-xs">
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1">
        <b>Written to Evolution</b>
        {first && (
          <span className="text-gray-500">
            {fmtWhen(first.at)} by {first.by}
          </span>
        )}
      </div>
      {codes.map((code) => {
        const t = targets.find((x) => x.code === code);
        const mine = rows.filter((r) => r.target_code === code);
        if (!mine.length) return null;
        const made = mine.find((r) => r.action === "CONTRACT_NEW");
        const lines = mine
          .filter((r) => r.stock_code && !r.action.startsWith("CONTRACT"))
          .sort((a, b) => (a.stock_code ?? "").localeCompare(b.stock_code ?? ""));
        return (
          <div key={code} className="border-b border-gray-200 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2 bg-white px-3 py-1.5">
              {t && <TargetKind type={t.target_type} />}
              <span className="font-mono font-semibold">{code}</span>
              <span className="text-gray-700">{t?.name}</span>
              <span className="text-gray-500">
                contract #{mine[0].contract_id}
                {made && <span className="ml-1 rounded border border-blue-200 bg-blue-50 px-1 text-blue-800">new</span>}
              </span>
            </div>
            {lines.length > 0 && (
              <table className="w-full border-collapse">
                <thead className="text-left text-gray-500">
                  <tr className="border-t border-gray-100">
                    <th className="pl-8 pr-2 py-0.5 font-normal">Item</th>
                    <th className="px-2 py-0.5 font-normal">Description</th>
                    <th className="px-2 py-0.5 font-normal">Change</th>
                    <th className="px-2 py-0.5 font-normal" title="Loaded as a unit or a pack price (that price is in bold)">
                      As
                    </th>
                    <th className="px-2 py-0.5 font-normal text-right">Unit Price</th>
                    <th className="px-2 py-0.5 font-normal text-right">Pack Price</th>
                    <th className="px-2 py-0.5 font-normal">From</th>
                    <th className="px-2 py-0.5 font-normal">To</th>
                    <th className="px-2 py-0.5 font-normal text-right text-gray-400">Line #</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((r) => {
                    const it = byCode.get((r.stock_code ?? "").trim().toUpperCase());
                    const price = r.new_price ?? r.old_price;
                    const removed = r.action === "DELETE";
                    // Only the new deal lines were typed in this deal; changes to
                    // existing deals (ended, new dates…) weren't loaded either way.
                    const as = it && (r.action === "ADD" || r.action === "SPLIT") ? enteredAs.get(it.stock_id) : undefined;
                    return (
                      <tr key={r.id} className={`row-hl border-t border-gray-100 ${removed ? "text-gray-400 line-through" : ""}`}>
                        <td className="pl-8 pr-2 py-0.5 font-mono">{r.stock_code}</td>
                        <td className="px-2 py-0.5 truncate" style={{ maxWidth: 220 }} title={it?.description}>
                          {it?.description ?? ""}
                        </td>
                        <td className={`px-2 py-0.5 whitespace-nowrap ${ACTION_CLS[r.action] ?? ""}`} title={actionText(r)}>
                          {CHANGE_WORD[r.action] ?? r.action}
                        </td>
                        <td className="px-2 py-0.5 text-gray-600">{as === "P" ? "Pack" : as === "U" ? "Unit" : ""}</td>
                        <td className={`px-2 py-0.5 text-right font-mono whitespace-nowrap ${as === "U" ? "font-semibold" : ""}`}>
                          {price != null ? fmtPrice(price) : "—"}
                          {(mixedModes || r.mode === "E") && (
                            <span className="ml-1 font-sans text-[10px] font-normal text-gray-500">{modeLabel(r.mode)}</span>
                          )}
                        </td>
                        <td className={`px-2 py-0.5 text-right font-mono ${as === "P" ? "font-semibold" : ""}`}>
                          {price != null && it ? fmtNumber(inMode("P", price, it.pack_size)) : ""}
                        </td>
                        <td className="px-2 py-0.5 whitespace-nowrap">{shortDate(r.new_eff ?? r.old_eff)}</td>
                        <td className="px-2 py-0.5 whitespace-nowrap">{shortDate(r.new_exp ?? r.old_exp)}</td>
                        <td className="px-2 py-0.5 text-right text-gray-400">{r.line_id ?? ""}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Unit | Pack switch, as on the price batches. */
function ModeToggle({ mode, onChange, small, title }: { mode: EntryMode; onChange: (m: EntryMode) => void; small?: boolean; title?: string }) {
  const pad = small ? "px-1.5 py-0" : "px-2 py-0";
  return (
    <span className="inline-flex flex-shrink-0 whitespace-nowrap rounded border border-gray-300 overflow-hidden font-normal" title={title}>
      {(["U", "P"] as EntryMode[]).map((m) => (
        <button
          key={m}
          tabIndex={-1}
          className={`${pad} text-xs ${mode === m ? "bg-blue-600 text-white" : "bg-white text-gray-700 hover:bg-gray-100"}`}
          title={m === "U" ? "Unit price" : "Pack price (converted to a unit price: pack ÷ pack size, 5 decimals down)"}
          onClick={() => onChange(m)}
        >
          {small ? m : m === "U" ? "Unit" : "Pack"}
        </button>
      ))}
    </span>
  );
}

function ModalShell({ title, onClose, children, width = 440 }: { title: string; onClose: () => void; children: React.ReactNode; width?: number }) {
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", minWidth: width, maxWidth: Math.max(width, 640) }} onClick={(e) => e.stopPropagation()}>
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
  defaultAs,
  onClose,
  onPaste,
}: {
  items: DealCatalogItem[];
  defaultAs: EntryMode;
  mode: InclExcl;
  onClose: () => void;
  onPaste: (rows: { stockId: number; price: number; eff?: string | null; exp?: string | null }[], as: EntryMode) => void;
}) {
  const [as, setAs] = useState<EntryMode>(defaultAs);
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
        const price = parsePrice(cut5(tokens[1] ?? ""));
        if (price == null) return void bad.push(line);
        const e1 = parseDate(tokens[2]);
        const x1 = parseDate(tokens[3]);
        ok.push({ stockId: it.stock_id, price, eff: e1, exp: x1 });
      });
    return { ok, unknown, bad };
  }, [text, items]);
  return (
    <ModalShell title="Paste Deals from Excel" onClose={onClose} width={580}>
      <div className="text-xs text-gray-600 mb-2 text-left">
        <p>
          Copy these columns from Excel and paste them below. <b>From</b> and <b>To</b> are optional: leave them out and the line
          uses the deal's dates; fill them in to give that line its own.
        </p>
        <table className="mt-1.5 border border-gray-200 font-mono text-[11px]">
          <thead className="bg-gray-50 font-sans font-semibold text-gray-700">
            <tr>
              <td className="px-2 py-0.5">Code</td>
              <td className="px-2 py-0.5">Price ({mode === "E" ? "Excl" : "Incl"})</td>
              <td className="px-2 py-0.5">From</td>
              <td className="px-2 py-0.5">To</td>
              <td className="px-2 py-0.5 font-sans font-normal text-gray-400" />
            </tr>
          </thead>
          <tbody>
            <tr className="border-t border-gray-100">
              <td className="px-2 py-0.5">001</td>
              <td className="px-2 py-0.5">61.80</td>
              <td className="px-2 py-0.5 text-gray-300">—</td>
              <td className="px-2 py-0.5 text-gray-300">—</td>
              <td className="px-2 py-0.5 font-sans text-gray-500">the deal's dates</td>
            </tr>
            <tr className="border-t border-gray-100">
              <td className="px-2 py-0.5">152</td>
              <td className="px-2 py-0.5">16.00</td>
              <td className="px-2 py-0.5">25/11/2026</td>
              <td className="px-2 py-0.5">30/11/2026</td>
              <td className="px-2 py-0.5 font-sans text-gray-500">its own dates</td>
            </tr>
          </tbody>
        </table>
      </div>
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
      <textarea className="input font-mono text-xs" rows={12} placeholder="Paste here (Ctrl+V)" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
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
        Copies another customer's or group's deals into this one at their prices. Deals that end before this deal starts
        ({shortDate(onDate)}) are skipped. You can change prices and dates after.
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
  const changedCount = (c.END ?? 0) + (c.MOVE ?? 0) + (c.SHORTEN ?? 0);
  const existingHit = changedCount + (c.DELETE ?? 0);
  const changesExisting = (it: LoadPreview["targets"][number]["items"][number]) =>
    it.actions.some((a) => !["ADD", "KEEP", "NONE"].includes(a.action));
  const touchesExisting = (p?.targets ?? []).reduce((n, t) => n + t.items.filter(changesExisting).length, 0);
  const allItems = (p?.targets ?? []).reduce((n, t) => n + t.items.length, 0);
  const writes = Object.entries(c).filter(([k]) => k !== "KEEP" && k !== "NONE").reduce((a, [, v]) => a + v, 0);
  // Extensions approved after the deal ended also cover the days in between
  // (2026-12-14): orders delivered then got no deal.
  const pastExt = (p?.targets ?? []).flatMap((t) =>
    t.items.flatMap((it) => it.actions.filter((a) => a.past_from).map((a) => ({ code: it.stock_code, a }))),
  );
  return (
    <ModalShell title="Approve" onClose={onClose} width={760}>
      {!p && !error && <div className="text-sm text-gray-500">Working out what changes in Evolution…</div>}
      {error && <div className="text-sm text-red-700">{error}</div>}
      {p && (
        <>
          <p className="text-xs text-gray-700">
            Approving writes these to Evolution's volume discount contracts now. Each deal applies from its own From date.
          </p>
          {pastExt.length > 0 && (
            <div className="mt-2 flex items-start gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
              <span>
                <b>{plural(pastExt.length, "extended deal")}</b> also cover{pastExt.length === 1 ? "s" : ""} days already past (
                {shortDate(pastExt[0].a.past_from)} – {shortDate(pastExt[0].a.past_to)}
                {pastExt.length > 1 ? " and others" : ""}). Orders delivered on those days were charged without the deal: after
                approving, Price Alerts lists them (Open Orders to correct, Invoiced for a credit note).
              </span>
            </div>
          )}
          {existingHit > 0 && (
            <div className="mt-2 flex items-start gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
              <span>
                <b>{plural(existingHit, "existing deal")}</b> running for these customers will be ended, shortened, moved or replaced.
                Check them, then approve.
              </span>
            </div>
          )}
          <div className="mt-2 mb-2 flex flex-wrap items-center gap-1.5 text-xs font-semibold">
            {c.CONTRACT_NEW ? <Chip cls="border-blue-200 bg-blue-50 text-blue-800">{plural(c.CONTRACT_NEW, "new contract")}</Chip> : null}
            {c.ADD ? <Chip cls="border-green-200 bg-green-50 text-green-800">{plural(c.ADD, "new deal")}</Chip> : null}
            {c.SPLIT ? <Chip cls="border-green-200 bg-green-50 text-green-800">{plural(c.SPLIT, "existing deal")} carried on after</Chip> : null}
            {changedCount ? <Chip cls="border-amber-200 bg-amber-50 text-amber-800">{plural(changedCount, "existing deal")} get new dates</Chip> : null}
            {c.DELETE ? <Chip cls="border-red-200 bg-red-50 text-red-800">{plural(c.DELETE, "existing deal")} replaced</Chip> : null}
            {c.KEEP ? <Chip cls="border-gray-200 bg-gray-50 text-gray-600">{c.KEEP} already in place</Chip> : null}
            {/* Only worth showing when it hides something: some lines just add a
                new deal and some change an existing one. */}
            {touchesExisting > 0 && touchesExisting < allItems && (
              <label className="ml-auto inline-flex items-center gap-1 font-normal text-gray-700" title="Hide the lines that only add a new deal">
                <input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} />
                Only items that change an existing deal ({touchesExisting})
              </label>
            )}
          </div>
          <div className="max-h-[50vh] overflow-auto border border-gray-200 rounded">
            {p.targets.map((t) => (
              <div key={`${t.target_type}:${t.target_id}`} className="border-b border-gray-200">
                <div className="bg-gray-50 px-2 py-1 text-xs font-semibold sticky top-0">
                  <TargetKind type={t.target_type} /> {t.code} — {t.name}{" "}
                  {t.contract_id ? (
                    <span className="text-gray-500 font-normal">contract #{t.contract_id}</span>
                  ) : (
                    <span
                      className="ml-1 rounded border border-blue-200 bg-blue-50 px-1 font-normal text-blue-800"
                      title="Deals sit on a contract, one per customer or group. This one has none in Evolution yet, so approving creates it first."
                    >
                      no contract yet: created on approval
                    </span>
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
                      .filter((it) => !onlyChanges || changesExisting(it))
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
          {busy ? "Writing…" : `Approve ${writes} Change${writes === 1 ? "" : "s"}`}
        </button>
      </div>
    </ModalShell>
  );
}
