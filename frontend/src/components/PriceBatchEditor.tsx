import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ClipboardPaste,
  Info,
  Percent,
  ListOrdered,
  Save,
  Send,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { Toast } from "./Toast";
import { api } from "../api/client";
import type {
  CatalogItem,
  PriceAlertLine,
  PriceBatchDetail,
  PriceBatchEvent,
  PriceChange,
  PriceChangeInput,
  PriceListOption,
  ScheduledPriceUse,
  OtherBatchPrice,
} from "../api/types";
import { extractErrorMsg, fmtNumber } from "../utils/format";
import { fmtPrice, floor5 } from "../utils/price";
import { IncExToggle, vatLabel, type VatMode } from "./IncExToggle";
import { VatHover } from "./VatHover";
import { GroupFilter } from "./GroupFilter";
import { BatchPropDocs } from "./proposals/PropDocParts";
import { defaultEvoDate, today } from "../utils/date";
import {
  ROUND_STEP_LABELS,
  adjustPrice,
  inMode,
  cut5,
  parsePrice,
  pctChange,
  gpPct,
  unitFromEntry,
  type EntryMode,
  type RoundDir,
  type RoundStep,
} from "../utils/priceAdjust";
import { DateInput } from "./DateInput";
import { backdropClose } from "../utils/backdrop";
import { caretAtStart } from "../utils/gridKeys";
import { confirmDialog } from "./ConfirmDialog";
import { OrderSummaryModal } from "./OrderSummaryModal";
import { AlertOrdersTable, groupAlertLines, type AlertLineLike, type AlertOrder } from "./PriceAlertParts";
import { MAX_LISTS_PER_BATCH, StatusPill, applyResultText, fmtDate, fmtWhen } from "./PricingScreen";
import { useAuth } from "../context/AuthContext";
import { notifyBatchesChanged } from "../utils/usePendingReviewCount";
import { announceOpen, newPopoverId, onOtherOpen } from "../utils/dotPopover";

/**
 * One price batch: the price lists side by side, a unit or pack price per
 * item (per row: "U" / "P"), % changes on chosen rows or the whole batch,
 * paste from Excel. Only a DRAFT is editable; the server recalculates every
 * price on save (this screen's numbers are a preview of the same maths).
 */

// ie: typed incl or excl VAT (2026-12-07); none = the batch's Incl / Excl switch.
type Entry = { text: string; pct: number | null; ie?: VatMode };
type Entries = Record<string, Entry>;

const BIG_CHANGE_PCT = 20;

const key = (listId: number, stockId: number) => `${listId}:${stockId}`;

export function PriceBatchEditor({
  batchId,
  onBack,
  onOpenOrder,
}: {
  batchId: number;
  onBack: () => void;
  /** Opens an order in Sales Order Entry (the order pop-up's Edit). */
  onOpenOrder?: (orderNo: string) => void;
}) {
  const [batch, setBatch] = useState<PriceBatchDetail | null>(null);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [description, setDescription] = useState("");
  const [effective, setEffective] = useState("");
  // "Update Evolution on" (2026-12-10): follows From unless set by hand.
  const [evo, setEvo] = useState("");
  const [evoOwn, setEvoOwn] = useState(false);
  const [listIds, setListIds] = useState<number[]>([]);
  const [listNames, setListNames] = useState<Record<number, string>>({});
  const [adjustNote, setAdjustNote] = useState("");
  // Unit / pack entry (2026-12-02): per CELL (price list x item), so one
  // list can be typed as pack prices and another as unit prices. rowMode is
  // the row's "all lists" choice (also used for lists added later);
  // cellMode overrides it for one list.
  const [rowMode, setRowMode] = useState<Record<number, EntryMode>>({});
  const [cellMode, setCellMode] = useState<Record<string, EntryMode>>({});
  // Undo (2026-12-02): the grid as it was before each paste / % change /
  // clear / whole-list unit-pack switch, newest last (at most 20).
  type Snapshot = {
    label: string;
    entries: Entries;
    cellMode: Record<string, EntryMode>;
    rowMode: Record<number, EntryMode>;
    adjustNote: string;
    vat: VatMode;
  };
  const [undoStack, setUndoStack] = useState<Snapshot[]>([]);
  // The pop-up message that offers Undo (only that message, not a later one).
  const [undoNotice, setUndoNotice] = useState<string | null>(null);
  const noticeWithUndo = (msg: string) => {
    setNotice(msg);
    setUndoNotice(msg);
  };
  // Default for Paste From Excel / % Change (the grid has both columns).
  const [defaultMode] = useState<EntryMode>("P");
  const [entries, setEntries] = useState<Entries>({});
  // New prices typed incl or excl VAT (2026-12-07): the header switch, like a
  // deal load's. Switching it switches every line; each line shows its own.
  const [vat, setVat] = useState<VatMode>("I");
  const [dirty, setDirty] = useState(false);

  const [search, setSearch] = useState("");
  const [groups, setGroups] = useState<Set<string>>(new Set());
  const [changedOnly, setChangedOnly] = useState(false);
  // The price lists picked to show (empty: all). Any combination (2026-12-03).
  const [shownLists, setShownLists] = useState<number[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Success messages stay (bottom right) until closed with the X.
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [allLists, setAllLists] = useState<PriceListOption[] | null>(null);

  // Approval (Users & Roles rights): "pricing.draft" edits drafts and sends
  // them for approval; "pricing.approve" may also change a batch awaiting
  // approval, approve (schedule) it or send it back, and schedule its own
  // drafts straight away.
  const { can } = useAuth();
  const canApprove = can("pricing.approve");
  const editable = batch?.status === "DRAFT" || (batch?.status === "SUBMITTED" && canApprove);
  // A warehouse fix batch (from Price Alerts → Warehouse Prices, 2026-12-14):
  // only the flagged price list + item prices can change. No lists added or
  // removed, no other items or lists priced (the server checks it too).
  const fixScope = useMemo(
    () => (batch?.fix_scope ? new Set(batch.fix_scope.map(([l, s]) => key(l, s))) : null),
    [batch?.fix_scope],
  );
  const inScope = (l: number, s: number) => !fixScope || fixScope.has(key(l, s));
  const [returning, setReturning] = useState(false);

  const init = useCallback((d: PriceBatchDetail) => {
    setBatch(d);
    setItems(d.items);
    setDescription(d.description);
    setEffective(d.effective_date);
    setEvo(d.evo_date);
    // Their own date when it isn't the default: then it no longer follows From.
    setEvoOwn(d.evo_date !== defaultEvoDate(d.effective_date));
    setListIds(d.price_lists.map((l) => l.id));
    setListNames(Object.fromEntries(d.price_lists.map((l) => [l.id, l.name])));
    setAdjustNote(d.adjust_note);
    const modes: Record<number, EntryMode> = {};
    const cells: Record<string, EntryMode> = {};
    const ents: Entries = {};
    d.changes.forEach((c) => {
      if (!(c.stock_id in modes)) modes[c.stock_id] = c.entered_as;
      cells[key(c.price_list_id, c.stock_id)] = c.entered_as;
      ents[key(c.price_list_id, c.stock_id)] = { text: String(c.entered_price), pct: c.adjust_pct, ie: c.incl_excl ?? "I" };
    });
    setVat(d.changes.length > 0 && d.changes.every((c) => c.incl_excl === "E") ? "E" : "I");
    setRowMode(modes);
    setCellMode(cells);
    setUndoStack([]);
    setUndoNotice(null);
    setEntries(ents);
    setDirty(false);
    // A batch that isn't a draft shows its own prices only.
    setChangedOnly(d.status !== "DRAFT" || d.changes.length > 0);
  }, []);

  useEffect(() => {
    setBusy(true);
    api
      .getPriceBatch(batchId)
      .then(init)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the batch")))
      .finally(() => setBusy(false));
  }, [batchId, init]);

  const approvalChanged = batch?.changes.filter((c) => c.changed_at_approval).length ?? 0;
  const changeByKey = useMemo(() => {
    const m = new Map<string, PriceChange>();
    batch?.changes.forEach((c) => m.set(key(c.price_list_id, c.stock_id), c));
    return m;
  }, [batch]);

  // Other open batches' prices on this batch's lists (2026-12-03): a cell
  // that another batch also prices gets a dot; on the SAME effective date
  // the batch approved last wins, so Send / Approve ask first.
  const [others, setOthers] = useState<OtherBatchPrice[]>([]);
  const listKey = listIds.join(",");
  useEffect(() => {
    if (!listIds.length) {
      setOthers([]);
      return;
    }
    let cancelled = false;
    api
      .getOtherBatchPrices(batchId, listIds)
      .then((r) => !cancelled && setOthers(r))
      .catch(() => !cancelled && setOthers([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId, listKey, batch?.status]);
  const othersByKey = useMemo(() => {
    const m = new Map<string, OtherBatchPrice[]>();
    others.forEach((o) => {
      const k = key(o.price_list_id, o.stock_id);
      m.set(k, [...(m.get(k) ?? []), o]);
    });
    return m;
  }, [others]);

  const modeOf = useCallback(
    (stockId: number, listId?: number) =>
      (listId != null ? cellMode[key(listId, stockId)] : undefined) ?? rowMode[stockId] ?? defaultMode,
    [rowMode, cellMode, defaultMode],
  );
  /** A line's mode when every list uses the same one, else null (mixed). */
  const rowModeShown = (stockId: number): EntryMode | null => {
    if (listIds.length === 0) return modeOf(stockId);
    const ms = new Set(listIds.map((l) => modeOf(stockId, l)));
    return ms.size === 1 ? [...ms][0] : null;
  };
  /** A price list's mode when every line uses the same one, else null. */
  const listModeShown = (listId: number): EntryMode | null => {
    const ms = new Set(items.map((i) => modeOf(i.stock_id, listId)));
    return ms.size === 1 ? [...ms][0] : null;
  };

  const itemGroups = useMemo(() => [...new Set(items.map((i) => i.item_group))].sort(), [items]);

  const rowHasEntry = useCallback(
    (stockId: number) => listIds.some((l) => parsePrice(entries[key(l, stockId)]?.text ?? "") != null),
    [entries, listIds],
  );

  const picked = useMemo(() => listIds.filter((l) => shownLists.includes(l)), [listIds, shownLists]);
  // New prices per price list (chips and headings).
  const newCount = useMemo(() => {
    const m: Record<number, number> = {};
    listIds.forEach((l) => {
      m[l] = items.filter(
        (it) => it.prices[String(l)]?.has_row && parsePrice(entries[key(l, it.stock_id)]?.text ?? "") != null,
      ).length;
    });
    return m;
  }, [listIds, items, entries]);
  const colorOf = (l: number) => LIST_COLORS[Math.max(0, listIds.indexOf(l)) % LIST_COLORS.length];

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(
      (it) =>
        (groups.size === 0 || groups.has(it.item_group)) &&
        // Code, description or category (2026-12-12). Only hides lines:
        // buildSave() walks every item, so a hidden price is still saved.
        (!q || it.code.toLowerCase().includes(q) || it.description.toLowerCase().includes(q)
          || (it.item_group ?? "").toLowerCase().includes(q)) &&
        // A warehouse fix batch shows only its flagged items, priced or not.
        (fixScope
          ? listIds.some((l) => fixScope.has(key(l, it.stock_id)))
          : // A search looks through every item, even with "only items with a
            // new price" ticked — otherwise searching for an item to price finds nothing.
            !changedOnly ||
            !!q ||
            (picked.length
              ? picked.some((l) => parsePrice(entries[key(l, it.stock_id)]?.text ?? "") != null)
              : rowHasEntry(it.stock_id))),
    );
  }, [items, groups, search, changedOnly, rowHasEntry, picked, entries, fixScope, listIds]);

  // The price lists shown as columns: with "Only items with a new price"
  // ticked (and no search), only the lists that HAVE a new price
  // (2026-12-03 — a warehouse-fix batch has 8 lists with a price or two
  // each, spread over a ~5,000px grid, so the prices looked missing).
  const gridLists = useMemo(() => {
    if (picked.length) return picked;
    if (fixScope || !changedOnly || search.trim()) return listIds;
    const withPrices = listIds.filter((l) =>
      items.some((it) => parsePrice(entries[key(l, it.stock_id)]?.text ?? "") != null),
    );
    return withPrices.length ? withPrices : listIds;
  }, [picked, changedOnly, search, listIds, items, entries, fixScope]);

  // -- per-cell calculations ---------------------------------------------------
  function cellCalc(it: CatalogItem, listId: number) {
    const cur = it.prices[String(listId)];
    const mode = modeOf(it.stock_id, listId);
    const entry = entries[key(listId, it.stock_id)];
    const ie: VatMode = entry?.ie ?? vat;
    const entered = parsePrice(entry?.text ?? "");
    // The unit price as typed (incl or excl), then its incl: excl + VAT,
    // rounded down (the server's maths, services/price_lists.new_prices).
    const typedUnit = entered != null ? unitFromEntry(mode, entered, it.pack_size) : null;
    const newUnit = typedUnit == null ? null : ie === "E" ? floor5(typedUnit * (1 + it.tax_rate / 100)) : typedUnit;
    const newExcl = typedUnit == null ? null : ie === "E" ? typedUnit : floor5((typedUnit * 100) / (100 + it.tax_rate));
    // The current price on the same side as the typed one.
    const curSide = ie === "E" ? (cur?.excl ?? null) : (cur?.incl ?? null);
    return {
      cur,
      hasRow: !!cur?.has_row,
      mode,
      ie,
      curUnit: curSide,
      entered,
      typedUnit,
      newUnit,
      newExcl,
      pct: pctChange(curSide, typedUnit),
      // GP on the MAK average cost (POL when MAK has none): at the new
      // price when one is entered, else at the current price.
      gpNow: gpPct(cur?.incl, it.tax_rate, it.cost_mak ?? it.cost_pol),
      gpNew: newUnit != null ? gpPct(newUnit, it.tax_rate, it.cost_mak ?? it.cost_pol) : null,
      gpPolNew:
        it.cost_mak != null && it.cost_pol != null
          ? gpPct(newUnit ?? cur?.pol_incl ?? cur?.incl, it.tax_rate, it.cost_pol)
          : null,
    };
  }

  const stats = useMemo(() => {
    let prices = 0;
    let big = 0;
    items.forEach((it) =>
      listIds.forEach((l) => {
        const c = cellCalc(it, l);
        if (c.newUnit != null && c.hasRow) {
          prices++;
          if (c.pct != null && Math.abs(c.pct) > BIG_CHANGE_PCT) big++;
        }
      }),
    );
    return { prices, big };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, listIds, entries, rowMode, cellMode, defaultMode, vat]);

  // -- editing -----------------------------------------------------------------

  // Typing a price is undoable too, one step per box: the grid is remembered
  // at the first key typed after the box gets focus.
  const typingSnap = useRef<string | null>(null);
  // Ctrl+Z / Cmd+Z: undo (anywhere on the screen except the other text
  // fields, e.g. Description, which keep the browser's own undo).
  const undoRef = useRef<() => void>(() => {});
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z") return;
      const el = document.activeElement as HTMLElement | null;
      const inOtherField =
        !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !el.hasAttribute("data-pcell")));
      if (inOtherField) return;
      e.preventDefault();
      undoRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** Remember the grid before a bulk change, so it can be undone. */
  function remember(label: string) {
    setUndoStack((prev) => [...prev.slice(-19), { label, entries, cellMode, rowMode, adjustNote, vat }]);
  }

  function undo() {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    typingSnap.current = "*";   // the next typing (even in the same box) can be undone again
    setEntries(last.entries);
    setCellMode(last.cellMode);
    setRowMode(last.rowMode);
    setAdjustNote(last.adjustNote);
    setVat(last.vat);
    setUndoStack((prev) => prev.slice(0, -1));
    setDirty(true);
    setUndoNotice(null);
    setNotice(`Undone: ${last.label}.`);
  }

  undoRef.current = () => {
    if (editable && undoStack.length > 0) undo();
  };

  /** Switch cells to unit / pack entry. What's typed is KEPT as typed and
   *  now means a unit / pack price (2026-12-03: typed a pack price while on
   *  U? Click P and it's that pack price; it used to be converted). The
   *  Gives column shows what it works out to. `onlyList`: just that price
   *  list's cells; without it, every list of the rows. */
  function switchMode(stockIds: number[], mode: EntryMode, onlyList?: number) {
    const lists = onlyList != null ? [onlyList] : listIds;
    setCellMode((prev) => {
      const next = { ...prev };
      stockIds.forEach((sid) => lists.forEach((l) => (next[key(l, sid)] = mode)));
      return next;
    });
    if (onlyList == null) {
      setRowMode((prev) => {
        const next = { ...prev };
        stockIds.forEach((sid) => (next[sid] = mode));
        return next;
      });
    }
    setDirty(true);
  }

  function focusCell(row: number, col: number): boolean {
    const el = document.querySelector<HTMLInputElement>(`[data-pcell="${row}:${col}"]`);
    if (el) {
      el.focus();
      el.select();
      return true;
    }
    return false;
  }

  // Keyboard path search box <-> price boxes (2026-12-13): Tab / Enter /
  // Arrow Down in the search box goes to the first New price box; Arrow Up
  // from the top line (or back from the first box) returns to the search box.
  const searchRef = useRef<HTMLInputElement>(null);
  function focusSearch() {
    searchRef.current?.focus();
    searchRef.current?.select();
  }
  function focusFirstCell(): boolean {
    for (let r = 0; r < visible.length; r++)
      for (let col = 0; col < gridLists.length; col++) if (focusCell(r, col)) return true;
    return false;
  }
  /** The next (+1) / previous (-1) price list's New box, wrapping to the
   *  next / previous line; skips lists the item isn't on. Back from the
   *  first box goes to the search box. */
  function moveAcross(rowIdx: number, colIdx: number, step: 1 | -1) {
    const n = gridLists.length;
    let r = rowIdx;
    let col = colIdx;
    for (let k = 0; k < n * visible.length; k++) {
      col += step;
      if (col >= n) { col = 0; r += 1; }
      if (col < 0) { col = n - 1; r -= 1; }
      if (r < 0) { focusSearch(); return; }
      if (r >= visible.length) return;
      if (focusCell(r, col)) return;
    }
  }

  /** Type a cell's new price (as the cell's unit / pack choice). Clearing
   *  it removes the cell's new price. */
  function setEntryAs(listId: number, stockId: number, kind: EntryMode, typed: string) {
    const text = cut5(typed); // never more than 5 decimals
    const k = key(listId, stockId);
    if (typingSnap.current === k || typingSnap.current === "*") {
      const code = items.find((i) => i.stock_id === stockId)?.code ?? "";
      remember(`typing ${code} on ${listNames[listId] ?? "the list"}`);
      typingSnap.current = null;
    }
    if (!text.trim()) {
      setEntries((prev) => {
        const next = { ...prev };
        delete next[k];
        return next;
      });
    } else {
      setEntries((prev) => ({ ...prev, [k]: { text, pct: null, ie: prev[k]?.ie ?? vat } }));
    }
    setCellMode((prev) => ({ ...prev, [k]: kind }));
    setDirty(true);
  }

  /** Excel paste into a cell: several lines fill down, tabs fill across the
   *  next price lists. Each cell keeps its own unit / pack choice. */
  function onCellPaste(e: React.ClipboardEvent<HTMLInputElement>, row: number, col: number) {
    const text = e.clipboardData.getData("text");
    if (!/[\n\t]/.test(text.trim())) return;
    e.preventDefault();
    const lines = text.replace(/\r/g, "").split("\n");
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const where = listNames[gridLists[col]] ?? "the grid";
    remember(`paste into ${where}`);
    setEntries((prev) => {
      const next = { ...prev };
      lines.forEach((line, i) => {
        const it = visible[row + i];
        if (!it) return;
        line.split("\t").forEach((cellText, j) => {
          const listId = gridLists[col + j];
          if (listId == null || !it.prices[String(listId)]?.has_row || !inScope(listId, it.stock_id)) return;
          next[key(listId, it.stock_id)] = { text: cut5(cellText.trim()), pct: null, ie: vat };
        });
      });
      return next;
    });
    setDirty(true);
    noticeWithUndo(`${lines.length} line${lines.length === 1 ? "" : "s"} pasted into ${where}.`);
  }

  async function changeLists(ids: number[]) {
    setBusy(true);
    setError(null);
    try {
      const cat = await api.getPricingCatalog(ids);
      const keep = new Set(cat.items.map((i) => i.stock_id));
      // Items already priced but no longer in the catalog stay (shown, not editable).
      const extra = items.filter((i) => !keep.has(i.stock_id) && rowHasEntry(i.stock_id));
      setItems([...cat.items, ...extra].sort((a, b) => a.code.localeCompare(b.code)));
      // Prices of a removed list are kept here (not saved — only the batch's
      // lists are), so adding the list back brings them back.
      setListIds(ids);
      setDirty(true);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not load the price list"));
    } finally {
      setBusy(false);
    }
  }

  async function removeList(id: number) {
    const priced = items.filter((it) => parsePrice(entries[key(id, it.stock_id)]?.text ?? "") != null).length;
    if (priced > 0) {
      const ok = await confirmDialog({
        title: `Remove ${listNames[id] ?? "this price list"} from the batch?`,
        message: `Its ${priced} new price${priced === 1 ? "" : "s"} won't be saved. Add the list back before saving to get them back.`,
        confirmLabel: "Remove",
        tone: "danger",
      });
      if (!ok) return;
    }
    await changeLists(listIds.filter((l) => l !== id));
  }

  async function addList(id: number) {
    const opt = allLists?.find((l) => l.id === id);
    if (opt) setListNames((p) => ({ ...p, [id]: opt.name }));
    await changeLists([...listIds, id]);
  }

  /** This batch's new prices that another open batch also sets from the
   *  SAME date (the one approved last wins). */
  function sameDateClashes(): Clash[] {
    const out: Clash[] = [];
    items.forEach((it) =>
      listIds.forEach((l) => {
        const c = cellCalc(it, l);
        if (c.newUnit == null || !c.hasRow) return;
        (othersByKey.get(key(l, it.stock_id)) ?? [])
          .filter((o) => o.effective_date === effective)
          .forEach((o) => out.push({ code: it.code, list: listNames[l] ?? "", mine: c.newUnit!, other: o }));
      }),
    );
    return out;
  }

  // -- server actions ------------------------------------------------------------
  function buildSave() {
    const changes: PriceChangeInput[] = [];
    items.forEach((it) =>
      listIds.forEach((l) => {
        const c = cellCalc(it, l);
        if (c.entered == null || !c.hasRow || !inScope(l, it.stock_id)) return;
        changes.push({
          price_list_id: l,
          stock_id: it.stock_id,
          entered_as: c.mode,
          entered_price: c.entered,
          incl_excl: c.ie,
          adjust_pct: entries[key(l, it.stock_id)]?.pct ?? null,
        });
      }),
    );
    return {
      description: description.trim() || null,
      effective_date: effective,
      evo_date: evo || null,
      price_list_ids: listIds,
      adjust_note: adjustNote.trim() || null,
      changes,
    };
  }

  async function run<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      return await fn();
    } catch (e) {
      setError(extractErrorMsg(e, what));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function save(): Promise<boolean> {
    const d = await run("Could not save the batch", () => api.savePriceBatch(batchId, buildSave()));
    if (!d) return false;
    init(d);
    setNotice(
      d.status === "SUBMITTED"
        ? `Saved your changes — ${d.changes.length} price${d.changes.length === 1 ? "" : "s"}. Lines you changed are marked for the drafter.`
        : `Saved — ${d.changes.length} price${d.changes.length === 1 ? "" : "s"}.`,
    );
    return true;
  }

  async function submit() {
    const clashes = sameDateClashes();
    const ok = await confirmDialog({
      title: `Send ${stats.prices} price${stats.prices === 1 ? "" : "s"} for approval?`,
      message: (
        <div className="text-left space-y-2">
          <p>
            An approver checks the batch and schedules it (they may change prices first — you'll see what they
            changed), or sends it back to you with a reason.
          </p>
          <p>Nothing is charged until it is approved.</p>
          <ClashNote clashes={clashes} effective={effective} />
          {stats.big > 0 && (
            <p className="text-amber-700 font-semibold">
              {stats.big} price{stats.big === 1 ? "" : "s"} change by more than {BIG_CHANGE_PCT}% — check them first.
            </p>
          )}
        </div>
      ),
      confirmLabel: "Send for approval",
    });
    if (!ok) return;
    if (dirty && !(await save())) return;
    const d = await run("Could not send the batch", () => api.submitPriceBatch(batchId));
    if (!d) return;
    init(d);
    notifyBatchesChanged();
    setNotice("Sent for approval.");
  }

  async function withdraw() {
    const ok = await confirmDialog({
      title: "Take This Batch Back to Draft?",
      message: "It leaves the approver's list until you send it again.",
      confirmLabel: "Back to draft",
    });
    if (!ok) return;
    const d = await run("Could not take the batch back", () => api.withdrawPriceBatch(batchId));
    if (!d) return;
    init(d);
    notifyBatchesChanged();
  }

  async function sendBack(note: string) {
    if (dirty && !(await save())) return;
    const d = await run("Could not send the batch back", () => api.returnPriceBatch(batchId, note));
    if (!d) return;
    setReturning(false);
    init(d);
    notifyBatchesChanged();
    setNotice(`Sent back to ${d.submitted_by ?? "the drafter"}.`);
  }

  async function schedule() {
    const isToday = effective <= today();
    const clashes = sameDateClashes();
    const ok = await confirmDialog({
      title: `Schedule ${stats.prices} price${stats.prices === 1 ? "" : "s"} from ${fmtDate(effective)}?`,
      message: (
        <div className="text-left space-y-2">
          <p>
            Orders delivered from <b>{fmtDate(effective)}</b> get these prices, including ones captured now.{" "}
            {isToday ? "Evolution's price lists update now." : "Evolution's price lists update that day at 00:05."}
          </p>
          <ClashNote clashes={clashes} effective={effective} approving />
          {stats.big > 0 && (
            <p className="text-amber-700 font-semibold">
              {stats.big} price{stats.big === 1 ? "" : "s"} change by more than {BIG_CHANGE_PCT}% — check them first.
            </p>
          )}
        </div>
      ),
      confirmLabel: batch?.status === "SUBMITTED" ? "Approve & schedule" : "Schedule",
    });
    if (!ok) return;
    if (dirty && !(await save())) return;
    const d = await run("Could not schedule the batch", () => api.schedulePriceBatch(batchId));
    if (!d) return;
    init(d);
    notifyBatchesChanged();
    setNotice(d.applied_now ? `Scheduled and applied: ${applyResultText(d.applied_now)}` : "Scheduled.");
  }

  async function unschedule() {
    const ok = await confirmDialog({
      title: "Take This Batch Back to Draft?",
      message: "The app stops charging these prices until the batch is scheduled again.",
      confirmLabel: "Back to draft",
    });
    if (!ok) return;
    const d = await run("Could not unschedule the batch", () => api.unschedulePriceBatch(batchId));
    if (d) init(d);
  }

  async function cancel() {
    const ok = await confirmDialog({
      title: "Cancel This Batch?",
      message: "None of its prices will be charged or written to Evolution. It stays in the list as cancelled.",
      confirmLabel: "Cancel batch",
      cancelLabel: "Keep it",
      tone: "danger",
    });
    if (!ok) return;
    const d = await run("Could not cancel the batch", () => api.cancelPriceBatch(batchId));
    if (d) init(d);
  }

  async function remove() {
    const ok = await confirmDialog({ title: "Delete This Draft?", confirmLabel: "Delete", tone: "danger" });
    if (!ok) return;
    const done = await run("Could not delete the draft", () => api.deletePriceBatch(batchId).then(() => true));
    if (done) onBack();
  }

  async function applyNow() {
    const r = await run("Could not apply the prices", () => api.applyDuePrices());
    if (!r) return;
    const d = await run("Could not reload the batch", () => api.getPriceBatch(batchId));
    if (d) init(d);
    setNotice(applyResultText(r));
  }

  async function back() {
    if (dirty && editable) {
      const ok = await confirmDialog({
        title: "Leave Without Saving?",
        message: "Your changes to this batch will be lost.",
        confirmLabel: "Leave",
        tone: "danger",
      });
      if (!ok) return;
    }
    onBack();
  }

  // Checkbox, Code and Description stay in view when scrolling across the
  // price lists: their left offsets are measured from the header cells.
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [stickyLeft, setStickyLeft] = useState<[number, number, number]>([0, 28, 128]);
  useEffect(() => {
    const t = tableRef.current;
    if (!t) return;
    const measure = () => {
      const ths = t.querySelectorAll<HTMLTableCellElement>("thead tr:first-child th");
      if (ths.length < 3) return;
      const a = ths[0].offsetWidth;
      const b = a + ths[1].offsetWidth;
      setStickyLeft((prev) => (prev[1] === a && prev[2] === b ? prev : [0, a, b]));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(t);
    return () => ro.disconnect();
  }, [batch?.id, gridLists.length]);

  if (!batch) {
    return (
      <div className="screen">
        <button className="btn btn-ghost w-fit" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        <div className="text-sm text-gray-600">{error ?? "Loading…"}</div>
      </div>
    );
  }

  const canUnschedule = batch.status === "SCHEDULED" && batch.changes.every((c) => !c.applied_at);
  const allVisibleSelected = visible.length > 0 && visible.every((i) => selected.has(i.stock_id));

  return (
    <div className="screen h-full" style={{ maxWidth: "none" }}>
      {/* Header, 2026-12-03: two compact rows so the grid gets the room.
          Row 1: batch, status, notes, actions. Row 2: date, description,
          filters, price lists, tools. Details (who / when / history / last
          % change) are behind the (i). */}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-ghost px-2" onClick={back} title="Back">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <h1 className="text-base font-semibold whitespace-nowrap">Price Batch #{batch.id}</h1>
        <StatusPill status={batch.status} />
        {batch.overdue && <span className="text-red-700 text-xs font-semibold">overdue: not in Evolution yet</span>}
        <MenuPopover
          ariaLabel="Batch details"
          triggerClass="text-gray-400 hover:text-gray-700"
          trigger={<Info className="w-4 h-4" />}
          width={320}
        >
          <div>
            Created by <b>{batch.created_by}</b> {fmtWhen(batch.created_at)}
          </div>
          {batch.scheduled_by && <div>Scheduled by <b>{batch.scheduled_by}</b> {fmtWhen(batch.scheduled_at)}</div>}
          {batch.applied_at && <div>Applied by <b>{batch.applied_by}</b> {fmtWhen(batch.applied_at)}</div>}
          {batch.cancelled_at && <div>Cancelled by <b>{batch.cancelled_by}</b> {fmtWhen(batch.cancelled_at)}</div>}
          {adjustNote && <div className="mt-1">Last % change: {adjustNote}</div>}
          {batch.history.length > 0 && (
            <div className="mt-1.5 border-t border-gray-100 pt-1">
              <div className="font-semibold text-gray-600">History</div>
              {batch.history.map((h, i) => (
                <div key={i}>
                  {fmtWhen(h.at)}: <b>{h.by}</b> {EVENT_TEXT[h.event] ?? h.event.toLowerCase()}
                  {h.note && <span className="text-gray-600">: {h.note}</span>}
                </div>
              ))}
            </div>
          )}
        </MenuPopover>
        {batch.status === "SUBMITTED" && (
          <span
            className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs text-amber-900"
            title={
              canApprove
                ? "Change prices if needed (the drafter sees what you changed), then approve, or send it back with a reason."
                : "An approver will schedule it or send it back to you."
            }
          >
            <b>Waiting for approval</b> · {batch.submitted_by} {fmtWhen(batch.submitted_at)}
          </span>
        )}
        {batch.sent_back && (
          <DotPopover
            dotClass="bg-red-500"
            ariaLabel="Sent back"
            label={
              <span className="max-w-[360px] truncate rounded border border-red-300 bg-red-50 px-2 py-0.5 text-xs text-red-800">
                <b>Sent back:</b> {batch.sent_back_note}
              </span>
            }
          >
            Sent back by {batch.sent_back_by} {fmtWhen(batch.sent_back_at)}:
            <div className="mt-0.5 text-gray-900">{batch.sent_back_note}</div>
          </DotPopover>
        )}
        {(approvalChanged > 0 || batch.removed_at_approval.length > 0) && (
          <DotPopover
            dotClass="bg-violet-500"
            ariaLabel="Changed by the approver"
            label={
              <span className="text-xs text-violet-800">
                {approvalChanged > 0 && `${approvalChanged} changed`}
                {approvalChanged > 0 && batch.removed_at_approval.length > 0 && ", "}
                {batch.removed_at_approval.length > 0 && `${batch.removed_at_approval.length} removed`}
              </span>
            }
          >
            {approvalChanged > 0 && (
              <div>
                The approver changed {approvalChanged} price{approvalChanged === 1 ? "" : "s"}: the lines with a violet dot.
              </div>
            )}
            {batch.removed_at_approval.length > 0 && (
              <div className={approvalChanged > 0 ? "mt-1" : ""}>
                Removed:{" "}
                {batch.removed_at_approval
                  .map((r) => `${r.stock_code} on ${listNames[r.price_list_id] ?? r.price_list_id} (was ${fmtPrice(r.submitted_incl)})`)
                  .join(", ")}
              </div>
            )}
          </DotPopover>
        )}
        <div className="flex items-center gap-1.5 ml-auto">
          {batch.status === "DRAFT" && (
            <>
              <button className="btn btn-secondary py-1 px-2 text-xs" onClick={remove} disabled={busy}>
                <Trash2 className="w-3.5 h-3.5" /> Delete draft
              </button>
              <button className="btn btn-secondary py-1 px-2 text-xs" onClick={save} disabled={busy || !dirty}>
                <Save className="w-3.5 h-3.5" /> Save draft
              </button>
              {canApprove ? (
                <button className="btn btn-primary py-1 px-2 text-xs" onClick={schedule} disabled={busy || stats.prices === 0 || effective < today()}>
                  Schedule…
                </button>
              ) : (
                <button
                  className="btn btn-primary py-1 px-2 text-xs"
                  onClick={submit}
                  // Sent back: change something before sending it again (2026-12-03).
                  disabled={busy || stats.prices === 0 || effective < today() || (batch.sent_back && !batch.revised && !dirty)}
                  title={batch.sent_back && !batch.revised && !dirty ? "Nothing has changed since it was sent back. Change something first." : undefined}
                >
                  <Send className="w-3.5 h-3.5" /> Send for approval…
                </button>
              )}
            </>
          )}
          {batch.status === "SUBMITTED" && canApprove && (
            <>
              <button className="btn btn-secondary py-1 px-2 text-xs" onClick={cancel} disabled={busy}>
                Cancel batch
              </button>
              <button className="btn btn-secondary py-1 px-2 text-xs" onClick={save} disabled={busy || !dirty}>
                <Save className="w-3.5 h-3.5" /> Save changes
              </button>
              <button className="btn btn-secondary py-1 px-2 text-xs" onClick={() => setReturning(true)} disabled={busy}>
                <Undo2 className="w-3.5 h-3.5" /> Send back…
              </button>
              <button className="btn btn-primary py-1 px-2 text-xs" onClick={schedule} disabled={busy || stats.prices === 0 || effective < today()}>
                <Check className="w-3.5 h-3.5" /> Approve & schedule…
              </button>
            </>
          )}
          {batch.status === "SUBMITTED" && !canApprove && (
            <button className="btn btn-secondary py-1 px-2 text-xs" onClick={withdraw} disabled={busy}>
              Take back to draft
            </button>
          )}
          {batch.status === "SCHEDULED" && canApprove && (
            <>
              {canUnschedule && (
                <button className="btn btn-secondary py-1 px-2 text-xs" onClick={unschedule} disabled={busy}>
                  Back to draft
                </button>
              )}
              {canUnschedule && (
                <button className="btn btn-secondary py-1 px-2 text-xs" onClick={cancel} disabled={busy}>
                  Cancel batch
                </button>
              )}
              {batch.effective_date <= today() && (
                <button className="btn btn-danger py-1 px-2 text-xs" onClick={applyNow} disabled={busy}>
                  <Zap className="w-3.5 h-3.5" /> Apply now
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <Toast
        message={notice}
        onClose={() => {
          setNotice(null);
          setUndoNotice(null);
        }}
        action={notice != null && notice === undoNotice && undoStack.length > 0 && editable ? { label: "Undo", onClick: undo } : undefined}
      />
      {error && <div className="w-fit max-w-full self-start rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}

      {/* The customer's proposal behind this batch (2026-12-10): needed before
          it can be sent for approval or approved. */}
      <div className="self-start">
        <BatchPropDocs
          kind="PRICE"
          batchId={batchId}
          editable={!!editable}
          noProposalReason={batch.no_proposal_reason}
          newDefaults={{
            title: description || undefined,
            date_from: effective || undefined,
            target_code: listIds.map((l) => listNames[l]).filter(Boolean).join(", ") || undefined,
          }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {/* The batch: effective date and description */}
        <span className="text-gray-500">From</span>
        {editable ? (
          <span style={{ width: 140 }}>
            <DateInput
              value={effective}
              onChange={(v) => {
                setEffective(v);
                if (!evoOwn && v) setEvo(defaultEvoDate(v));
                setDirty(true);
              }}
            />
          </span>
        ) : (
          <span className="font-semibold">{fmtDate(batch.effective_date)}</span>
        )}
        <span
          className="text-gray-500"
          title="The day the new prices are written to Evolution, so orders keyed in Evolution for the effective date are already right. Normally the last working day before it (Friday for Monday)."
        >
          Update Evolution on
        </span>
        {editable ? (
          <span style={{ width: 140 }}>
            <DateInput
              value={evo}
              onChange={(v) => {
                setEvo(v);
                setEvoOwn(true);
                setDirty(true);
              }}
            />
          </span>
        ) : (
          <span className="font-semibold">{fmtDate(batch.evo_date)}</span>
        )}
        {editable && evo && effective && evo > effective && (
          <span className="text-red-700">Can't be after the From date.</span>
        )}
        {editable ? (
          <input
            className="input"
            style={{ width: 200 }}
            placeholder="Description"
            value={description}
            maxLength={200}
            onChange={(e) => {
              setDescription(e.target.value);
              setDirty(true);
            }}
          />
        ) : (
          batch.description && <span className="text-gray-700 truncate max-w-[220px]">{batch.description}</span>
        )}
        <span title="New prices are typed incl or excl VAT. Switching changes every line: the numbers stay, their meaning changes.">
          <IncExToggle
            value={vat}
            disabled={!editable}
            onChange={(m) => {
              if (m === vat) return;
              remember(`switch to ${m === "E" ? "excl" : "incl"} VAT`);
              setVat(m);
              setEntries((prev) => Object.fromEntries(Object.entries(prev).map(([k, e]) => [k, { ...e, ie: m }])));
              setDirty(true);
            }}
          />
        </span>

        <span className="mx-1 h-5 w-px bg-gray-200" />

        {/* Which items */}
        <input
          className="input"
          style={{ width: 170 }}
          placeholder="Search code, item, category…"
          title="Filters the lines by code, description or category. Hidden lines keep their prices and are saved."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          ref={searchRef}
          onKeyDown={(e) => {
            // Tab / Enter / Arrow Down: straight to the first New price box.
            if ((e.key === "Tab" && !e.shiftKey) || e.key === "Enter" || e.key === "ArrowDown") {
              if (focusFirstCell()) e.preventDefault();
            }
          }}
        />
        <span className="text-gray-500 whitespace-nowrap" title="Lines shown / all lines. Hidden lines are still saved.">
          {visible.length} of {items.length} lines
        </span>
        <GroupFilter groups={itemGroups} value={groups} onChange={setGroups} />
        {fixScope ? (
          <span
            className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800 whitespace-nowrap"
            title={`${batch.no_proposal_reason || "Made from Price Alerts"}: only the flagged prices can change`}
          >
            Fix batch: flagged prices only
          </span>
        ) : (
          <label className="inline-flex items-center gap-1 cursor-pointer" title="Only lines that have a new price">
            <input type="checkbox" checked={changedOnly} onChange={(e) => setChangedOnly(e.target.checked)} />
            New prices only
          </label>
        )}

        <span className="mx-1 h-5 w-px bg-gray-200" />

        {/* The price lists: a dropdown like the groups (2026-12-03). Tick
            any combination to show; none ticked = all. Remove / add lists
            here too (drafts). */}
        <MenuPopover
          ariaLabel="Price lists"
          triggerClass={`inline-flex items-center gap-1.5 rounded border px-2 py-1 ${
            picked.length ? "border-blue-400 bg-blue-50 text-blue-800" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          }`}
          trigger={
            <>
              <span className="inline-flex -space-x-0.5">
                {gridLists.slice(0, 8).map((l) => (
                  <span key={l} className={`inline-block w-2 h-2 rounded-full ring-1 ring-white ${colorOf(l).dot}`} />
                ))}
              </span>
              {picked.length === 1
                ? listNames[picked[0]] ?? picked[0]
                : picked.length > 1
                  ? `${picked.length} price lists`
                  : listIds.length === 1
                    ? listNames[listIds[0]] ?? listIds[0]
                    : "All price lists"}
              <ChevronDown className="w-3 h-3" />
            </>
          }
          width={250}
          onOpen={() => {
            if (editable && !allLists) api.listPriceLists().then(setAllLists).catch(() => setAllLists([]));
          }}
        >
          {listIds.length > 1 && (
            <button className="mb-1 text-blue-700 hover:underline" onClick={() => setShownLists([])}>
              All price lists
            </button>
          )}
          {listIds.map((l) => (
            <div key={l} className="flex items-center gap-1.5 py-0.5">
              <label className="flex flex-1 items-center gap-1.5 cursor-pointer min-w-0">
                {listIds.length > 1 && (
                  <input
                    type="checkbox"
                    checked={picked.includes(l)}
                    onChange={() =>
                      setShownLists((prev) => {
                        const cur = prev.filter((x) => listIds.includes(x));
                        return cur.includes(l) ? cur.filter((x) => x !== l) : [...cur, l];
                      })
                    }
                  />
                )}
                <span className={`inline-block w-2 h-2 flex-shrink-0 rounded-full ${colorOf(l).dot}`} />
                <span className="truncate">{listNames[l] ?? l}</span>
                {newCount[l] > 0 && <span className="rounded-full bg-gray-100 px-1.5 text-[10px] text-gray-600">{newCount[l]}</span>}
              </label>
              {editable && !fixScope && listIds.length > 1 && (
                <button
                  type="button"
                  className="text-gray-400 hover:text-red-600"
                  title="Remove this price list from the batch (its prices are dropped)"
                  onClick={() => removeList(l)}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {picked.length === 0 && gridLists.length < listIds.length && (
            <div className="mt-1 text-gray-400">Lists with no new prices are hidden while "New prices only" is ticked.</div>
          )}
          {editable && !fixScope && (
            <div className="mt-1.5 border-t border-gray-100 pt-1.5">
              {listIds.length >= MAX_LISTS_PER_BATCH ? (
                <span className="text-amber-700">Maximum of {MAX_LISTS_PER_BATCH} price lists reached</span>
              ) : (
                <select
                  className="input w-full text-xs py-0.5"
                  value=""
                  onChange={(e) => e.target.value && addList(Number(e.target.value))}
                >
                  <option value="">+ Add price list</option>
                  {(allLists ?? [])
                    .filter((x) => !listIds.includes(x.id))
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              )}
            </div>
          )}
        </MenuPopover>

        {/* Totals and tools */}
        <span className="ml-auto text-gray-600" title={`${visible.length} of ${items.length} items shown`}>
          <b>{stats.prices}</b> new
          {stats.big > 0 && <span className="text-amber-700 font-semibold"> · {stats.big} over {BIG_CHANGE_PCT}%</span>}
        </span>
        {editable && (
          <>
            <button className="btn btn-secondary py-1 px-2" onClick={() => setAdjustOpen(true)} title="Change prices by a percentage">
              <Percent className="w-3.5 h-3.5" />
            </button>
            <button className="btn btn-secondary py-1 px-2" onClick={() => setPasteOpen(true)} title="Paste From Excel">
              <ClipboardPaste className="w-3.5 h-3.5" />
            </button>
            <button
              className="btn btn-secondary py-1 px-2"
              disabled={undoStack.length === 0}
              onClick={undo}
              title={undoStack.length ? `Undo the last ${undoStack[undoStack.length - 1].label} (Ctrl+Z)` : "Nothing to undo"}
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>

      {editable && adjustOpen && (
        <AdjustModal
          selectedItems={visible.filter((i) => selected.has(i.stock_id))}
          shownItems={visible}
          lists={listIds.map((id) => ({ id, name: listNames[id] ?? String(id) }))}
          defaultBasis={defaultMode}
          modeOf={modeOf}
          vat={vat}
          onClose={() => setAdjustOpen(false)}
          onApply={({ pct, step, dir, scope, listIds: targetLists, basis, clear }) => {
            const rows = scope === "selected" ? visible.filter((i) => selected.has(i.stock_id)) : visible;
            remember(clear ? "clear prices" : `${pct > 0 ? "+" : ""}${pct}% change`);
            if (clear) {
              setEntries((prev) => {
                const next = { ...prev };
                rows.forEach((it) => targetLists.forEach((l) => delete next[key(l, it.stock_id)]));
                return next;
              });
              setDirty(true);
              setAdjustOpen(false);
              noticeWithUndo(`New prices cleared on ${rows.length} item${rows.length === 1 ? "" : "s"}.`);
              return;
            }
            // "Calculate on" pack / unit switches those rows to that entry
            // mode first (switchMode converts what's already typed).
            if (basis !== "row") targetLists.forEach((l) => switchMode(rows.map((r) => r.stock_id), basis, l));
            const upd: Entries = {};
            rows.forEach((it) =>
              targetLists.forEach((l) => {
                const cur = it.prices[String(l)];
                const curSide = vat === "E" ? cur?.excl : cur?.incl;
                if (!cur?.has_row || !curSide || !inScope(l, it.stock_id)) return;
                const m = basis === "row" ? modeOf(it.stock_id, l) : basis;
                const base = inMode(m, curSide, it.pack_size);
                upd[key(l, it.stock_id)] = { text: String(adjustPrice(base, pct, step, dir)), pct, ie: vat };
              }),
            );
            const n = Object.keys(upd).length;
            setEntries((prev) => ({ ...prev, ...upd }));
            setDirty(true);
            // Only the last % change is kept, short.
            const basisTxt = basis === "P" ? "pack" : basis === "U" ? "unit" : "row's own";
            setAdjustNote(`${pct > 0 ? "+" : ""}${pct}% on ${basisTxt} price`);
            setAdjustOpen(false);
            noticeWithUndo(`${n} price${n === 1 ? "" : "s"} set to the current price ${pct > 0 ? "+" : ""}${pct}%. Check them, then save.`);
          }}
        />
      )}

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-auto border border-gray-200 rounded">
        <table
          ref={tableRef}
          className="text-xs border-collapse"
          // Fixed, compact column widths (2026-12-03): the grid takes only
          // the room it needs instead of stretching across the screen.
          style={{ tableLayout: "fixed", width: ITEM_COLS.reduce((t, w) => t + w, 0) + gridLists.length * LIST_W }}
        >
          <colgroup>
            {ITEM_COLS.map((w, i) => (
              <col key={i} style={{ width: w }} />
            ))}
            {gridLists.map((l) =>
              LIST_COLS.map((w, i) => <col key={`${l}-${i}`} className={colorOf(l).col} style={{ width: w }} />),
            )}
          </colgroup>
          <thead className="bg-gray-100 sticky top-0 z-10">
            <tr className="text-gray-700">
              <th rowSpan={2} className="px-1 py-1 border-b border-gray-300 sticky z-20 bg-gray-100" style={{ left: 0 }}>
                {editable && (
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={() =>
                      setSelected(allVisibleSelected ? new Set() : new Set(visible.map((i) => i.stock_id)))
                    }
                  />
                )}
              </th>
              <th rowSpan={2} className="px-2 py-1 text-left border-b border-gray-300 sticky z-20 bg-gray-100" style={{ left: stickyLeft[1] }}>
                Code
              </th>
              <th
                rowSpan={2}
                className="px-2 py-1 text-left border-b border-gray-300 sticky z-20 bg-gray-100 shadow-[inset_-1px_0_0_#d1d5db]"
                style={{ left: stickyLeft[2] }}
              >
                Description
              </th>
              <th rowSpan={2} className="px-2 py-1 text-left border-b border-gray-300">Category</th>
              <th rowSpan={2} className="px-2 py-1 text-right border-b border-gray-300">Pack</th>
              <th
                rowSpan={2}
                className="px-2 py-1 text-right border-b border-gray-300"
                title="Evolution average cost excl VAT, 01.HOF_MAK (01.HOF_POL when it has none), per unit or per pack as the line is entered"
              >
                Cost
              </th>
              {gridLists.map((l) => {
                const listMode = listModeShown(l);
                return (
                  <th key={l} colSpan={6} className={`px-2 py-1.5 border-l-4 ${colorOf(l).border} ${colorOf(l).head}`}>
                    <div className="flex items-center justify-center gap-2">
                      <span className="text-sm font-bold">{listNames[l] ?? l}</span>
                      <span className="text-[11px] font-normal opacity-80">
                        {newCount[l] ? `${newCount[l]} new` : "no new prices"}
                      </span>
                      {editable && (
                        <span title={`Enter every ${listNames[l] ?? ""} price as a unit or a pack price`}>
                          <ModeToggle
                            mode={listMode}
                            small
                            onChange={(m) => {
                              remember(`switch ${listNames[l] ?? "the list"} to ${m === "P" ? "pack" : "unit"}`);
                              switchMode(items.map((i) => i.stock_id), m, l);
                            }}
                          />
                        </span>
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
            <tr className="text-gray-600">
              {gridLists.map((l) => (
                <Fragment key={l}>
                  <th className={`px-2 py-1 text-center border-l-4 ${colorOf(l).border} border-b`} title="Enter this line's price as a unit or a pack price">
                    As
                  </th>
                  <th className="px-2 py-1 text-right border-b whitespace-nowrap" title={`Evolution's price now, ${vat === "E" ? "excl" : "incl"} VAT`}>
                    Current <span className="font-normal text-gray-500">{vat === "E" ? "excl" : "incl"}</span>
                  </th>
                  <th className="px-2 py-1 text-right border-b">New</th>
                  <th className="px-2 py-1 text-right border-b" title="The new price the other way round: the unit price a pack price gives, or a pack at the unit price">
                    Gives
                  </th>
                  <th className="px-2 py-1 text-right border-b">Δ%</th>
                  <th
                    className="px-2 py-1 text-right border-b"
                    title="Gross profit % on the price excl VAT and the 01.HOF_MAK average cost — at the new price, else the current one"
                  >
                    GP%
                  </th>
                </Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((it, rowIdx) => (
              <tr key={it.stock_id} className="row-hl border-b border-gray-100">
                <td className="px-1 py-1 text-center sticky z-[5] bg-white" style={{ left: 0 }}>
                  {editable && (
                    <input
                      type="checkbox"
                      checked={selected.has(it.stock_id)}
                      onChange={() =>
                        setSelected((prev) => {
                          const n = new Set(prev);
                          n.has(it.stock_id) ? n.delete(it.stock_id) : n.add(it.stock_id);
                          return n;
                        })
                      }
                    />
                  )}
                </td>
                <td className="px-2 py-1 font-mono sticky z-[5] bg-white" style={{ left: stickyLeft[1] }}>{it.code}</td>
                <td
                  className="row-hl-edge px-2 py-1 truncate sticky z-[5] bg-white shadow-[inset_-1px_0_0_#e5e7eb]"
                  style={{ left: stickyLeft[2] }}
                  title={it.description}
                >
                  {it.description}
                </td>
                <td className="px-2 py-1 truncate text-gray-600">{it.item_group}</td>
                <td className="px-2 py-1 text-right">{fmtNumber(it.pack_size).replace(/[.,]00$/, "")}</td>
                <td className="px-2 py-1 text-right text-gray-700">
                  <CostCell item={it} mode={rowModeShown(it.stock_id)} />
                </td>
                {gridLists.map((l, colIdx) => {
                  const c = cellCalc(it, l);
                  const ch = changeByKey.get(key(l, it.stock_id));
                  const big = c.pct != null && Math.abs(c.pct) > BIG_CHANGE_PCT;
                  const polDiffers =
                    c.cur?.pol_incl != null && c.cur.incl != null && Math.abs(c.cur.pol_incl - c.cur.incl) > 0.000005;
                  const polSide =
                    c.cur?.pol_incl == null ? null : c.ie === "E" ? floor5((c.cur.pol_incl * 100) / (100 + it.tax_rate)) : c.cur.pol_incl;
                  if (!c.hasRow) {
                    return (
                      <td
                        key={l}
                        colSpan={6}
                        className={`px-2 py-1 text-gray-400 italic border-l-4 ${colorOf(l).border}`}
                        title="Evolution has no price for this item on this list in 01.HOF_MAK / 01.HOF_POL — create the row in Evolution first."
                      >
                        not on this list
                      </td>
                    );
                  }
                  const pct = entries[key(l, it.stock_id)]?.pct;
                  // Warehouse fix batch: only the flagged prices can be typed.
                  const cellEdit = editable && inScope(l, it.stock_id);
                  return (
                    <Fragment key={l}>
                      <td className={`px-1 py-1 text-center border-l-4 ${colorOf(l).border}`}>
                        {cellEdit ? (
                          <ModeToggle mode={c.mode} small onChange={(m) => switchMode([it.stock_id], m, l)} />
                        ) : (
                          <span className="text-gray-600">{c.mode === "P" ? "pack" : "unit"}</span>
                        )}
                      </td>
                      <td className="px-2 py-1 text-right whitespace-nowrap">
                        <span className="inline-flex items-center justify-end gap-1">
                          {/* The warehouses' prices differ: an amber dot; click for
                              both prices (2026-12-14, was a second line under it). */}
                          {polDiffers && (
                            <DotPopover dotClass="bg-amber-500" ariaLabel="The warehouses have different prices" width={230}>
                              <div className="mb-1 font-semibold text-amber-800">Different price per warehouse</div>
                              <div className="flex justify-between gap-3 font-mono">
                                <span className="font-sans">01.HOF_MAK</span>
                                {fmtPrice(inMode(c.mode, c.curUnit ?? 0, it.pack_size))}
                              </div>
                              <div className="flex justify-between gap-3 font-mono">
                                <span className="font-sans">01.HOF_POL</span>
                                {fmtPrice(inMode(c.mode, polSide!, it.pack_size))}
                              </div>
                              <div className="mt-1 text-gray-500">
                                {c.mode === "P" ? "Pack" : "Unit"} prices, {c.ie === "E" ? "excl" : "incl"} VAT. Both warehouses get the new price.
                              </div>
                            </DotPopover>
                          )}
                          {c.curUnit != null ? (
                            <VatHover label="Current" incl={c.cur?.incl} excl={c.cur?.excl} packSize={it.pack_size}>
                              {fmtPrice(inMode(c.mode, c.curUnit, it.pack_size))}
                            </VatHover>
                          ) : "—"}
                        </span>
                      </td>
                      <td className="px-1 py-1 text-right">
                        <div className="flex items-center justify-end gap-1">
                        {ch?.changed_at_approval && (
                          <DotPopover dotClass="bg-violet-500" ariaLabel="Changed by the approver">
                            {ch.submitted_incl == null
                              ? "Added by the approver."
                              : <>Approver changed this price · was <b>{fmtPrice(inMode(c.mode, ch.submitted_incl, it.pack_size))}</b> incl VAT</>}
                          </DotPopover>
                        )}
                        <OtherBatchFlag
                          others={othersByKey.get(key(l, it.stock_id)) ?? []}
                          effective={effective}
                          mode={c.mode}
                          packSize={it.pack_size}
                        />
                        {editable && !cellEdit ? (
                          <span className="text-gray-300" title="Not part of this fix: this price stays as it is">
                            —
                          </span>
                        ) : editable ? (
                          <input
                            data-pcell={`${rowIdx}:${colIdx}`}
                            className={`cell-input num ${big ? "!bg-amber-50 !border-amber-400 font-semibold" : c.entered != null ? "!bg-blue-50 !border-blue-400 font-semibold !text-blue-900" : ""}`}
                            // As wide as its number (min ~6 digits), so a dot beside it sits next
                            // to the price, not across an empty box (2026-12-03).
                            style={{ width: `calc(${Math.max(6, (entries[key(l, it.stock_id)]?.text ?? "").length)}ch + 14px)`, maxWidth: 96 }}
                            inputMode="decimal"
                            placeholder={c.mode === "P" ? "pack" : "unit"}
                            value={entries[key(l, it.stock_id)]?.text ?? ""}
                            onFocus={(e) => {
                              e.target.select();
                              typingSnap.current = key(l, it.stock_id);
                            }}
                            onChange={(e) => setEntryAs(l, it.stock_id, c.mode, e.target.value)}
                            onPaste={(e) => onCellPaste(e, rowIdx, colIdx)}
                            onKeyDown={(e) => {
                              if (e.key === "Tab") {
                                // Tab: the next price list's New on this line
                                // (after the last list, the first list on the
                                // next line); Shift+Tab goes back.
                                e.preventDefault();
                                moveAcross(rowIdx, colIdx, e.shiftKey ? -1 : 1);
                              } else if (e.key === "ArrowLeft" && caretAtStart(e.currentTarget)) {
                                // Left: the previous list's New box, unless the
                                // cursor is inside a typed price (then it moves
                                // the cursor, as normal).
                                e.preventDefault();
                                moveAcross(rowIdx, colIdx, -1);
                              } else if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
                                // Same column, the line below / above, like Excel;
                                // lines the item isn't priced on (no box) are skipped.
                                // Up from the top line: the search box.
                                // Moving only moves focus: no value changes.
                                e.preventDefault();
                                const step = e.key === "ArrowUp" ? -1 : 1;
                                for (let r = rowIdx + step; r >= 0 && r < visible.length; r += step) {
                                  if (focusCell(r, colIdx)) return;
                                }
                                if (step < 0) focusSearch();
                              }
                            }}
                          />
                        ) : (
                          <span className="font-semibold">{c.entered != null ? fmtPrice(c.entered) : ""}</span>
                        )}
                        <span className="inline-block w-5 text-left text-[10px] font-normal text-gray-500">
                          {c.entered != null ? (
                            <VatHover label="New" incl={c.newUnit} excl={c.newExcl} packSize={it.pack_size}>
                              {vatLabel(c.ie)}
                            </VatHover>
                          ) : ""}
                        </span>
                        </div>
                        {pct != null && c.entered != null && (
                          <div className="text-[10px] text-gray-500">
                            {pct > 0 ? "+" : ""}
                            {pct}%
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1 text-right whitespace-nowrap overflow-hidden text-ellipsis text-gray-700">
                        {c.newUnit != null && (
                          <VatHover label="New" incl={c.newUnit} excl={c.newExcl} packSize={it.pack_size}>
                            {c.mode === "P" ? `unit ${fmtPrice(c.typedUnit!)}` : `pack ${fmtPrice(inMode("P", c.typedUnit!, it.pack_size))}`}
                          </VatHover>
                        )}
                        {ch && <ApplyBadge change={ch} />}
                      </td>
                      <td
                        className={`px-2 py-1 text-right whitespace-nowrap ${
                          big ? "text-amber-700 font-semibold" : c.pct != null && c.pct < 0 ? "text-red-700" : "text-gray-700"
                        }`}
                      >
                        {c.pct != null ? `${c.pct > 0 ? "+" : ""}${c.pct.toFixed(2)}` : ""}
                      </td>
                      <GpCell now={c.gpNow} next={c.gpNew} pol={c.gpPolNew} />
                    </Fragment>
                  );
                })}
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={6 + gridLists.length * 6} className="px-2 py-6 text-center text-gray-500">
                  {changedOnly ? "No new prices yet — untick “Only items with a new price” to see every item." : "No items."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {batch.status !== "DRAFT" && batch.status !== "SUBMITTED" && batch.status !== "CANCELLED" && (
        <OrderPanels batchId={batch.id} onOpenOrder={onOpenOrder} />
      )}
      {returning && <SendBackModal busy={busy} onClose={() => setReturning(false)} onSend={sendBack} />}

      {pasteOpen && (
        <PasteModal
          items={items}
          lists={listIds.map((id) => ({ id, name: listNames[id] ?? String(id) }))}
          defaultMode={defaultMode}
          onClose={() => setPasteOpen(false)}
          onPaste={(listId, mode, rows) => {
            remember(`paste into ${listNames[listId] ?? "the list"}`);
            switchMode(rows.map((r) => r.stockId), mode, listId);
            setEntries((prev) => {
              const next = { ...prev };
              rows.forEach((r) => {
                if (inScope(listId, r.stockId)) next[key(listId, r.stockId)] = { text: String(r.price), pct: null, ie: vat };
              });
              return next;
            });
            setDirty(true);
            setPasteOpen(false);
            noticeWithUndo(`${rows.length} price${rows.length === 1 ? "" : "s"} pasted into ${listNames[listId] ?? listId}.`);
          }}
        />
      )}
    </div>
  );
}

/** A small button that opens a pop-up below it on click (menus, details).
 *  Same rules as the dots: one open at a time; closes on x, Escape,
 *  scrolling or clicking elsewhere. */
export function MenuPopover({
  trigger,
  triggerClass = "",
  ariaLabel,
  width = 220,
  fit = false,
  onOpen,
  children,
}: {
  trigger: React.ReactNode;
  triggerClass?: string;
  ariaLabel: string;
  /** Fixed width; with `fit` it is the maximum width instead. */
  width?: number;
  /** Size to the content (up to `width`) and hang off the button's right
   *  edge, for buttons near the right of the screen (2026-12-08). */
  fit?: boolean;
  onOpen?: () => void;
  children: React.ReactNode;
}) {
  // top for a pop-up below the button; bottom when it opens upwards (the
  // button is in the lower part of the screen). left, or right with `fit`.
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left?: number; right?: number } | null>(null);
  const [id] = useState(newPopoverId);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    // Scrolling the page closes it; scrolling a list inside it doesn't.
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && boxRef.current?.contains(e.target))) close();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKey);
    const offOther = onOtherOpen(id, close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", onKey);
      offOther();
    };
  }, [pos, id]);
  return (
    <>
      <button
        type="button"
        aria-label={ariaLabel}
        className={triggerClass}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (!pos) {
            announceOpen(id);
            onOpen?.();
          }
          const x = fit
            ? { right: Math.max(8, window.innerWidth - r.right) }
            : { left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) };
          const up = r.bottom > window.innerHeight * 0.6;
          setPos(pos ? null : up ? { bottom: window.innerHeight - r.top + 6, ...x } : { top: r.bottom + 6, ...x });
        }}
      >
        {trigger}
      </button>
      {pos && (
        <div
          ref={boxRef}
          className="fixed z-50 max-h-[60vh] overflow-y-auto rounded border border-gray-200 bg-white px-2.5 py-2 text-left text-xs leading-snug text-gray-700 shadow-md"
          style={
            fit
              ? { top: pos.top, bottom: pos.bottom, right: pos.right, width: "max-content", maxWidth: Math.min(width, window.innerWidth - 16) }
              : { top: pos.top, bottom: pos.bottom, left: pos.left, width }
          }
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button type="button" className="float-right ml-2 text-gray-400 hover:text-gray-700" onClick={() => setPos(null)} aria-label="Close">
            ×
          </button>
          {children}
        </div>
      )}
    </>
  );
}

/** One colour per price list (by its place in the batch): chip, heading band,
 *  a faint column tint and the left edge, so it's always clear which list a
 *  column belongs to (2026-12-03). Literal class names for Tailwind. */
// Column widths in px: tick, Code, Description, Group, Pack, Cost; then per
// price list As, Current, New, Gives, Δ%, GP%.
const ITEM_COLS = [28, 64, 220, 90, 44, 80];
const LIST_COLS = [56, 84, 116, 96, 54, 58];
const LIST_W = LIST_COLS.reduce((t, w) => t + w, 0);

const LIST_COLORS = [
  { chip: "border-blue-300 bg-blue-50 text-blue-800", dot: "bg-blue-500", head: "bg-blue-100 text-blue-900", col: "bg-blue-50/40", border: "border-l-blue-400" },
  { chip: "border-emerald-300 bg-emerald-50 text-emerald-800", dot: "bg-emerald-500", head: "bg-emerald-100 text-emerald-900", col: "bg-emerald-50/40", border: "border-l-emerald-400" },
  { chip: "border-amber-300 bg-amber-50 text-amber-800", dot: "bg-amber-500", head: "bg-amber-100 text-amber-900", col: "bg-amber-50/40", border: "border-l-amber-400" },
  { chip: "border-violet-300 bg-violet-50 text-violet-800", dot: "bg-violet-500", head: "bg-violet-100 text-violet-900", col: "bg-violet-50/40", border: "border-l-violet-400" },
  { chip: "border-rose-300 bg-rose-50 text-rose-800", dot: "bg-rose-500", head: "bg-rose-100 text-rose-900", col: "bg-rose-50/40", border: "border-l-rose-400" },
  { chip: "border-cyan-300 bg-cyan-50 text-cyan-800", dot: "bg-cyan-500", head: "bg-cyan-100 text-cyan-900", col: "bg-cyan-50/40", border: "border-l-cyan-400" },
  { chip: "border-lime-300 bg-lime-50 text-lime-800", dot: "bg-lime-500", head: "bg-lime-100 text-lime-900", col: "bg-lime-50/40", border: "border-l-lime-400" },
  { chip: "border-orange-300 bg-orange-50 text-orange-800", dot: "bg-orange-500", head: "bg-orange-100 text-orange-900", col: "bg-orange-50/40", border: "border-l-orange-400" },
];

function ModeToggle({ mode, onChange, small }: { mode: EntryMode | null; onChange: (m: EntryMode) => void; small?: boolean }) {
  const pad = small ? "px-1.5 py-0" : "px-2 py-0.5";
  return (
    <span className="inline-flex flex-shrink-0 whitespace-nowrap rounded border border-gray-300 overflow-hidden">
      {(["U", "P"] as EntryMode[]).map((m) => (
        <button
          key={m}
          className={`${pad} text-xs ${mode === m ? "bg-blue-600 text-white" : "bg-white text-gray-700 hover:bg-gray-100"}`}
          title={m === "U" ? "Unit price" : "Pack price (converted to a unit price)"}
          onClick={() => onChange(m)}
        >
          {small ? m : m === "U" ? "Unit" : "Pack"}
        </button>
      ))}
    </span>
  );
}

const EVENT_TEXT: Record<PriceBatchEvent["event"], string> = {
  SUBMITTED: "sent for approval",
  WITHDRAWN: "taken back to draft",
  RETURNED: "sent back",
  REVISED: "changed it after it was sent back",
  EDITED: "changed prices",
  APPROVED: "approved & scheduled",
  UNSCHEDULED: "taken back to draft",
  CANCELLED: "cancelled",
};

/** The batch's approval history (who sent / changed / approved / sent back). */
function SendBackModal({
  busy,
  onClose,
  onSend,
}: {
  busy: boolean;
  onClose: () => void;
  onSend: (note: string) => void;
}) {
  const [note, setNote] = useState("");
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 440 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Send This Batch Back</h2>
        </div>
        <p className="text-sm text-gray-600">It goes back to draft. Tell the drafter what to change.</p>
        <textarea
          className="input mt-2"
          rows={3}
          maxLength={400}
          autoFocus
          placeholder="e.g. Checkers 1L milk is too high — use 23.99"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => onSend(note.trim())} disabled={busy || !note.trim()}>
            {busy ? "Sending…" : "Send back"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ApplyBadge({ change }: { change: PriceChange }) {
  if (change.apply_result === "APPLIED")
    return (
      <div className="text-[10px] text-green-700" title={`Written to ${change.rows_updated} warehouse rows ${fmtWhen(change.applied_at)}`}>
        ✓ in Evolution
      </div>
    );
  if (change.apply_result === "NO_ROWS")
    return (
      <div className="text-[10px] text-amber-700 font-semibold" title={change.apply_note ?? ""}>
        not applied: no row
      </div>
    );
  if (change.apply_result === "SUPERSEDED")
    return (
      <div className="text-[10px] text-gray-500" title={change.apply_note ?? ""}>
        replaced
      </div>
    );
  return null;
}

// -- % change -------------------------------------------------------------------

type AdjustBasis = EntryMode | "row";

function AdjustModal({
  selectedItems,
  shownItems,
  lists,
  defaultBasis,
  modeOf,
  vat,
  onApply,
  onClose,
}: {
  selectedItems: CatalogItem[];
  shownItems: CatalogItem[];
  lists: { id: number; name: string }[];
  defaultBasis: EntryMode;
  modeOf: (stockId: number, listId?: number) => EntryMode;
  /** Prices incl or excl VAT: the % is on the current price on that side. */
  vat: VatMode;
  onApply: (a: {
    pct: number;
    step: RoundStep;
    dir: RoundDir;
    scope: "selected" | "shown";
    listIds: number[];
    basis: AdjustBasis;
    clear: boolean;
  }) => void;
  onClose: () => void;
}) {
  const [pctText, setPctText] = useState("");
  const [step, setStep] = useState<RoundStep>("cent");
  const [dir, setDir] = useState<RoundDir>("nearest");
  const [scope, setScope] = useState<"selected" | "shown">(selectedItems.length > 0 ? "selected" : "shown");
  const [picked, setPicked] = useState<number[]>(lists.map((l) => l.id));
  const [basis, setBasis] = useState<AdjustBasis>(defaultBasis);
  const pct = Number(pctText.replace(",", "."));
  const valid = pctText.trim() !== "" && Number.isFinite(pct) && pct !== 0 && pct > -100 && picked.length > 0;
  const rows = scope === "selected" ? selectedItems : shownItems;

  // A few examples of what "Set prices" will do, on the first target list.
  const previewList = picked[0];
  const preview = valid
    ? rows
        .filter((it) => it.prices[String(previewList)]?.has_row && it.prices[String(previewList)]?.[vat === "E" ? "excl" : "incl"])
        .slice(0, 4)
        .map((it) => {
          const curUnit = it.prices[String(previewList)]![vat === "E" ? "excl" : "incl"]!;
          const m = basis === "row" ? modeOf(it.stock_id, previewList) : basis;
          const cur = inMode(m, curUnit, it.pack_size);
          const next = adjustPrice(cur, pct, step, dir);
          const unit = unitFromEntry(m, next, it.pack_size);
          return { it, m, cur, next, unit };
        })
    : [];

  const label = "flex flex-col gap-1 text-xs font-semibold text-gray-600";
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal modal--wide" style={{ minWidth: 600, maxWidth: 720 }}>
        <div className="modal-header">
          <h2 className="modal-title">% Change from the Current Price</h2>
        </div>
        <ul className="text-xs text-gray-600 mb-3 space-y-0.5 list-disc pl-4">
          <li>Starts from the <b>Current</b> price, not a price already typed.</li>
          <li><b>Pack price:</b> pack + %, rounded, then ÷ pack size for the unit price.</li>
          <li><b>Unit price:</b> unit + %, rounded.</li>
        </ul>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label className={label}>
            Change by (%)
            <input
              className="input"
              placeholder="e.g. 6.5 or -3"
              value={pctText}
              autoFocus
              onChange={(e) => setPctText(e.target.value)}
            />
          </label>
          <label className={label}>
            Calculate on
            <select className="input" value={basis} onChange={(e) => setBasis(e.target.value as AdjustBasis)}>
              <option value="P">the pack price</option>
              <option value="U">the unit price</option>
              <option value="row">each row's own setting (U / P)</option>
            </select>
          </label>
          <label className={label}>
            Items
            <select className="input" value={scope} onChange={(e) => setScope(e.target.value as "selected" | "shown")}>
              <option value="selected" disabled={selectedItems.length === 0}>
                the ticked items ({selectedItems.length})
              </option>
              <option value="shown">all items shown ({shownItems.length})</option>
            </select>
          </label>
          <div className={label}>
            Price lists
            <div className="flex flex-wrap gap-x-3 gap-y-1 font-normal text-gray-800">
              {lists.map((l) => (
                <label key={l.id} className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={picked.includes(l.id)}
                    onChange={() =>
                      setPicked((p) => (p.includes(l.id) ? p.filter((x) => x !== l.id) : [...p, l.id]))
                    }
                  />
                  {l.name}
                </label>
              ))}
            </div>
          </div>
          <label className={label}>
            Round to
            <select className="input" value={step} onChange={(e) => setStep(e.target.value as RoundStep)}>
              {(Object.keys(ROUND_STEP_LABELS) as RoundStep[]).map((st) => (
                <option key={st} value={st}>
                  {ROUND_STEP_LABELS[st]}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            Rounding
            <select
              className="input"
              value={dir}
              disabled={step === "none"}
              onChange={(e) => setDir(e.target.value as RoundDir)}
            >
              <option value="nearest">nearest</option>
              <option value="down">down</option>
              <option value="up">up</option>
            </select>
          </label>
        </div>

        {preview.length > 0 && (
          <div className="mt-3 rounded border border-gray-200 text-xs">
            <div className="px-2 py-1 bg-gray-50 font-semibold text-gray-600">
              Preview ({lists.find((l) => l.id === previewList)?.name})
            </div>
            {preview.map(({ it, m, cur, next, unit }) => (
              <div key={it.stock_id} className="px-2 py-1 border-t border-gray-100 flex gap-2">
                <span className="font-mono w-14">{it.code}</span>
                <span className="flex-1 truncate">{it.description}</span>
                <span>
                  {m === "P" ? "pack" : "unit"} {fmtPrice(cur)} → <b>{fmtPrice(next)}</b>
                  {m === "P" && <span className="text-gray-500"> (unit {fmtPrice(unit)})</span>}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="flex justify-between gap-2 mt-4">
          <button
            className="btn btn-secondary"
            disabled={rows.length === 0 || picked.length === 0}
            title="Remove the new prices of these items"
            onClick={() => onApply({ pct: 0, step, dir, scope, listIds: picked, basis, clear: true })}
          >
            Clear their new prices
          </button>
          <div className="flex gap-2">
            <button className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              className="btn btn-primary"
              disabled={!valid || rows.length === 0}
              onClick={() => onApply({ pct, step, dir, scope, listIds: picked, basis, clear: false })}
            >
              Set prices
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// -- Paste from Excel (code + price) ------------------------------------------

function PasteModal({
  items,
  lists,
  defaultMode,
  onPaste,
  onClose,
}: {
  items: CatalogItem[];
  lists: { id: number; name: string }[];
  defaultMode: EntryMode;
  onPaste: (listId: number, mode: EntryMode, rows: { stockId: number; price: number }[]) => void;
  onClose: () => void;
}) {
  const [listId, setListId] = useState(lists[0]?.id);
  const [mode, setMode] = useState<EntryMode>(defaultMode);
  const [text, setText] = useState("");

  const parsed = useMemo(() => {
    const byCode = new Map(items.map((i) => [i.code.trim().toUpperCase(), i]));
    const ok: { stockId: number; price: number }[] = [];
    const unknown: string[] = [];
    const noRow: string[] = [];
    const bad: string[] = [];
    text
      .replace(/\r/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .forEach((line) => {
        const parts = line.split(/\t|;/).map((p) => p.trim()).filter(Boolean);
        const tokens = parts.length >= 2 ? parts : line.split(/\s+/);
        const code = (tokens[0] ?? "").toUpperCase();
        const price = parsePrice(cut5(tokens[tokens.length - 1] ?? ""));
        const it = byCode.get(code) ?? (/^\d+$/.test(code) ? byCode.get(code.padStart(3, "0")) : undefined);
        if (!it) return void unknown.push(code);
        if (price == null) return void bad.push(line);
        if (!it.prices[String(listId)]?.has_row) return void noRow.push(it.code);
        ok.push({ stockId: it.stock_id, price });
      });
    return { ok, unknown, noRow, bad };
  }, [text, items, listId]);

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal modal--wide" style={{ minWidth: 560, maxWidth: 680 }}>
        <div className="modal-header">
          <h2 className="modal-title">Paste Prices from Excel</h2>
        </div>
        <ul className="text-xs text-gray-600 mb-2 space-y-0.5 list-disc pl-4">
          <li>Copy two Excel columns, <b>stock code</b> and <b>price</b> (incl or excl VAT, as the switch at the top), and paste them below.</li>
          <li>For one column of prices, click the first <b>New</b> cell in the grid and paste. It fills down.</li>
        </ul>
        <div className="flex items-center gap-2 text-sm mb-2">
          <span>Into</span>
          <select className="input" style={{ width: 180 }} value={listId} onChange={(e) => setListId(Number(e.target.value))}>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <span>as</span>
          <ModeToggle mode={mode} onChange={setMode} />
          <span>prices</span>
        </div>
        <textarea
          className="input font-mono text-xs"
          rows={12}
          placeholder={"001\t309.00\n002\t396.00"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoFocus
        />
        <div className="text-xs mt-2 space-y-0.5">
          <div className="text-green-700">{parsed.ok.length} price{parsed.ok.length === 1 ? "" : "s"} matched</div>
          {parsed.unknown.length > 0 && (
            <div className="text-red-700">Codes not in this batch's items: {parsed.unknown.slice(0, 20).join(", ")}</div>
          )}
          {parsed.noRow.length > 0 && (
            <div className="text-amber-700">Not on this price list in Evolution: {parsed.noRow.slice(0, 20).join(", ")}</div>
          )}
          {parsed.bad.length > 0 && <div className="text-red-700">No price on: {parsed.bad.slice(0, 5).join(" | ")}</div>}
        </div>
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={parsed.ok.length === 0 || listId == null}
            onClick={() => listId != null && onPaste(listId, mode, parsed.ok)}
          >
            Use {parsed.ok.length} price{parsed.ok.length === 1 ? "" : "s"}
          </button>
        </div>
      </div>
    </div>
  );
}

// -- Cost / GP cells ------------------------------------------------------------

/** Cost in the row's mode; when the lists are mixed (unit on one, pack on
 *  another) the unit cost with the pack cost under it. */
function CostCell({ item, mode }: { item: CatalogItem; mode: EntryMode | null }) {
  const mak = item.cost_mak;
  const pol = item.cost_pol;
  if (mak == null && pol == null) return <span className="text-gray-400" title="No average cost in Evolution">—</span>;
  if (mode == null) {
    // Mixed line (unit on one list, pack on another): both, one per line.
    const c = (mak ?? pol)!;
    return (
      <div
        className="inline-grid grid-cols-[auto_auto] gap-x-1.5 gap-y-0.5 leading-tight"
        title={mak == null ? "01.HOF_POL average cost (no 01.HOF_MAK cost)" : "01.HOF_MAK average cost excl VAT"}
      >
        <span className="text-gray-400 text-left">unit</span>
        <span>{fmtPrice(c)}</span>
        <span className="text-gray-400 text-left">pack</span>
        <span>{fmtPrice(inMode("P", c, item.pack_size))}</span>
      </div>
    );
  }
  const polDiffers = mak != null && pol != null && Math.abs(pol - mak) / mak > 0.005;
  const unitWord = mode === "P" ? "per pack" : "per unit";
  // One cost on the line; when the warehouses differ (or 01.HOF_MAK has no
  // cost) a small amber dot before it, clicked for the details (2026-12-06,
  // like the GP column) so the line stays one short number.
  const flag = polDiffers || mak == null;
  return (
    <span className="inline-flex items-center justify-end gap-1 whitespace-nowrap">
      {flag && (
        <MenuPopover
          ariaLabel="Cost differs between warehouses"
          width={230}
          triggerClass="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 hover:ring-2 hover:ring-amber-200"
          trigger={null}
        >
          <div className="mb-1 font-semibold text-gray-800">Average Cost (Excl VAT, {unitWord})</div>
          <div className="flex justify-between gap-3">
            <span className="text-gray-600">01.HOF_MAK</span>
            <span className="font-mono">{mak != null ? fmtPrice(inMode(mode, mak, item.pack_size)) : "none"}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-gray-600">01.HOF_POL</span>
            <span className="font-mono">{pol != null ? fmtPrice(inMode(mode, pol, item.pack_size)) : "none"}</span>
          </div>
          {mak != null && pol != null && (
            <div className="mt-1 text-amber-800">
              01.HOF_POL is {Math.abs(((pol - mak) / mak) * 100).toFixed(1)}% {pol > mak ? "higher" : "lower"}.
            </div>
          )}
          <div className="mt-1 text-[10px] text-gray-500">
            {mak != null ? "The grid shows 01.HOF_MAK's cost; GP uses it too." : "No 01.HOF_MAK cost, so the grid shows 01.HOF_POL's."}
          </div>
        </MenuPopover>
      )}
      <span>{fmtPrice(inMode(mode, (mak ?? pol)!, item.pack_size))}</span>
    </span>
  );
}

const gpClass = (gp: number) => (gp < 0 ? "text-red-700 font-semibold" : gp < 10 ? "text-amber-700" : "text-gray-800");

/** GP% at the new price (else the current one), on the 01.HOF_MAK cost.
 *  Kept to one short number so it never spills into the next list: "was"
 *  under it when a new price is typed, and a small amber mark when
 *  01.HOF_POL's GP differs. The details show on a click (a small pop-up
 *  under the cell; its X, a click elsewhere, Esc or scrolling closes it). */
function GpCell({ now, next, pol }: { now: number | null; next: number | null; pol: number | null }) {
  const shown = next ?? now;
  const polDiffers = pol != null && shown != null && Math.abs(pol - shown) >= 0.1;
  const lines: [string, string][] =
    shown == null
      ? []
      : [
          [next != null ? "New price, 01.HOF_MAK cost" : "Current price, 01.HOF_MAK cost", `${shown.toFixed(1)}%`],
          ...(next != null && now != null ? ([["Current price", `${now.toFixed(1)}%`]] as [string, string][]) : []),
          ...(pol != null ? ([["01.HOF_POL cost", `${pol.toFixed(1)}%`]] as [string, string][]) : []),
        ];
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [id] = useState(newPopoverId);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    const offOther = onOtherOpen(id, close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
      offOther();
    };
  }, [pos, id]);
  return (
    <td
      className={`px-2 py-1 text-right overflow-hidden ${shown != null ? "cursor-pointer hover:bg-gray-50" : ""}`}
      onClick={(e) => {
        if (shown == null) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (!pos) announceOpen(id);
        setPos(pos ? null : { top: r.bottom + 4, left: Math.max(8, r.right - 220) });
      }}
    >
      {shown == null ? (
        <span className="text-gray-300">—</span>
      ) : (
        <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap">
          {polDiffers && (
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500" aria-label="01.HOF_POL GP differs" />
          )}
          <span className={next != null ? "font-semibold " + gpClass(shown) : shown < 0 ? "text-red-700" : "text-gray-500"}>
            {shown.toFixed(1)}
          </span>
        </span>
      )}
      {next != null && now != null && <div className="text-[10px] text-gray-500 whitespace-nowrap">was {now.toFixed(1)}</div>}
      {pos && (
        <div
          className="fixed z-50 w-[220px] rounded border border-gray-200 bg-white px-3 py-2 text-left text-xs text-gray-800 shadow-lg cursor-default"
          style={{ top: pos.top, left: pos.left }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between mb-1">
            <span className="font-semibold">Gross Profit (GP%)</span>
            <button className="-mr-1 -mt-0.5 text-gray-400 hover:text-gray-700" title="Close" onClick={() => setPos(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {lines.map(([a, b]) => (
            <div key={a} className="flex justify-between gap-3">
              <span className="text-gray-600">{a}</span>
              <span className="font-mono">{b}</span>
            </div>
          ))}
          <div className="mt-1 text-[10px] text-gray-500">On the price excl VAT less the average cost.</div>
        </div>
      )}
    </td>
  );
}

// -- Orders affected (scheduled / applied batches) ----------------------------
//
// Three lists, same layout as Price alerts: a count pill per list → a pop-up
// like the Order Assistant's orders pop-up (click an order for its lines,
// View for the order itself). Every price is Incl VAT.

type PanelKind = "open" | "invoiced" | "use";

const PANEL_TEXT: Record<PanelKind, { title: string; hint: string; none: string; compare: string; alert: boolean }> = {
  open: {
    title: "Open orders on the wrong price",
    hint: "Unprocessed orders not on this batch's price. Fix them in the order.",
    none: "None",
    compare: "Expected (Incl)",
    alert: true,
  },
  invoiced: {
    title: "Invoiced at the wrong price",
    hint: "Invoiced in the last 90 days. Credit or close them in Price alerts.",
    none: "None",
    compare: "Expected (Incl)",
    alert: true,
  },
  use: {
    title: "Orders charged this price before Evolution had it",
    hint: "Saved with the new price before it was written to Evolution.",
    none: "None yet",
    compare: "Evolution price then (Incl)",
    alert: false,
  },
};

const alertToLine = (l: PriceAlertLine): AlertLineLike => ({ ...l, compare: l.expected });

const useToLine = (u: ScheduledPriceUse): AlertLineLike => ({
  ...u,
  compare: u.old_price,
  line_difference: u.old_price != null ? Math.round(u.qty * (u.charged - u.old_price) * 100) / 100 : null,
});

function OrderPanels({ batchId, onOpenOrder }: { batchId: number; onOpenOrder?: (orderNo: string) => void }) {
  const [data, setData] = useState<Record<PanelKind, AlertOrder[] | null>>({ open: null, invoiced: null, use: null });
  const [busy, setBusy] = useState<Set<PanelKind>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [openPanel, setOpenPanel] = useState<PanelKind | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [viewing, setViewing] = useState<string | null>(null);

  const load = useCallback(
    async (which: PanelKind) => {
      setBusy((b) => new Set(b).add(which));
      setError(null);
      try {
        const lines =
          which === "open"
            ? (await api.getAlertOpenOrders(batchId)).map(alertToLine)
            : which === "invoiced"
              ? (await api.getAlertInvoiced({ batchId, includeClosed: true })).map(alertToLine)
              : (await api.getBatchScheduledUse(batchId)).map(useToLine);
        setData((d) => ({ ...d, [which]: groupAlertLines(lines) }));
      } catch (e) {
        setError(extractErrorMsg(e, "Could not load the orders"));
      } finally {
        setBusy((b) => {
          const n = new Set(b);
          n.delete(which);
          return n;
        });
      }
    },
    [batchId],
  );

  // The counts load once when a scheduled / applied batch opens (a click
  // already happened to get here; keyed queries, no polling).
  useEffect(() => {
    load("open");
    load("invoiced");
    load("use");
  }, [load]);

  function Pill({ kind }: { kind: PanelKind }) {
    const orders = data[kind];
    if (orders == null) return <span className="text-gray-400">{busy.has(kind) ? "Checking…" : "—"}</span>;
    if (orders.length === 0)
      return (
        <span className="inline-flex items-center rounded-full border border-green-300 bg-green-50 px-2 py-[1px] text-[11px] font-semibold text-green-700">
          {PANEL_TEXT[kind].none}
        </span>
      );
    const red = PANEL_TEXT[kind].alert;
    return (
      <button
        type="button"
        onClick={() => {
          setExpanded(new Set());
          setOpenPanel(kind);
        }}
        title="Show the orders"
        className={
          "inline-flex items-center gap-1 rounded-full border px-2 py-[1px] text-[11px] font-semibold " +
          (red ? "border-red-300 bg-red-50 text-red-700" : "border-blue-300 bg-blue-50 text-blue-800")
        }
      >
        <ListOrdered className="w-3 h-3" />
        {orders.length} {kind === "invoiced" ? "invoice" : "order"}
        {orders.length === 1 ? "" : "s"}
      </button>
    );
  }

  const orders = openPanel ? data[openPanel] ?? [] : [];

  return (
    <div className="flex flex-col gap-1.5 text-xs">
      {(["open", "invoiced", "use"] as PanelKind[]).map((kind) => (
        <div key={kind} className="flex items-center gap-2 rounded border border-gray-200 px-2 py-1.5">
          <b className="whitespace-nowrap">{PANEL_TEXT[kind].title}</b>
          <Pill kind={kind} />
          <span className="text-gray-500 truncate">{PANEL_TEXT[kind].hint}</span>
        </div>
      ))}
      {error && <div className="text-red-700">{error}</div>}

      {/* Same look as the Order Assistant's orders pop-up (OrdersModal). */}
      {openPanel && (
        <div className="fixed inset-0 z-50 bg-black bg-opacity-30 flex items-center justify-center p-4">
          <div className="bg-white rounded shadow-lg max-w-6xl w-full max-h-[80vh] flex flex-col overflow-hidden">
            <div className="px-4 py-3 border-b bg-gray-50 flex items-start justify-between gap-2">
              <div>
                <div className="text-xs text-gray-500 uppercase tracking-wide">Price batch {batchId}</div>
                <div className="text-sm font-semibold text-gray-900">{PANEL_TEXT[openPanel].title}</div>
                <div className="text-xs text-gray-500">{PANEL_TEXT[openPanel].hint}</div>
              </div>
              <div className="flex items-center gap-1">
                <button className="btn btn-secondary py-0.5" onClick={() => load(openPanel)} disabled={busy.has(openPanel)}>
                  {busy.has(openPanel) ? "Checking…" : "Check again"}
                </button>
                <button
                  onClick={() => setOpenPanel(null)}
                  className="text-gray-400 hover:text-gray-700 text-xl leading-none px-2"
                  title="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto">
              {orders.length === 0 ? (
                <div className="h-32 flex items-center justify-center text-sm text-gray-500">{PANEL_TEXT[openPanel].none}.</div>
              ) : (
                <AlertOrdersTable
                  orders={orders}
                  expanded={expanded}
                  onToggleExpand={(k) =>
                    setExpanded((p) => {
                      const n = new Set(p);
                      if (n.has(k)) n.delete(k);
                      else n.add(k);
                      return n;
                    })
                  }
                  onView={setViewing}
                  compareLabel={PANEL_TEXT[openPanel].compare}
                  alert={PANEL_TEXT[openPanel].alert}
                  showInvoice={openPanel === "invoiced"}
                  showSavedBy={openPanel === "use"}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* The same order pop-up the Order Assistant opens on "View". */}
      {viewing && (
        <OrderSummaryModal
          orderNo={viewing}
          onClose={() => setViewing(null)}
          onEdit={
            onOpenOrder
              ? (no) => {
                  setViewing(null);
                  setOpenPanel(null);
                  onOpenOrder(no);
                }
              : undefined
          }
          onCancel={() => {
            setViewing(null);
            load("open");
            load("use");
          }}
          onDeliveryDateChanged={() => {
            load("open");
            load("use");
          }}
        />
      )}
    </div>
  );
}

type Clash = { code: string; list: string; mine: number; other: OtherBatchPrice };

const OTHER_STATUS: Record<OtherBatchPrice["status"], string> = {
  DRAFT: "draft",
  SUBMITTED: "waiting for approval",
  SCHEDULED: "scheduled",
};

/** Send / Approve: prices another open batch also sets from the same date. */
function ClashNote({ clashes, effective, approving = false }: { clashes: Clash[]; effective: string; approving?: boolean }) {
  if (clashes.length === 0) return null;
  const shown = clashes.slice(0, 8);
  return (
    <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-amber-900">
      <p className="font-semibold">
        {clashes.length} price{clashes.length === 1 ? " is" : "s are"} already set from {fmtDate(effective)} in another batch:
      </p>
      <ul className="mt-1 space-y-0.5 text-xs">
        {shown.map((c, i) => (
          <li key={i}>
            {c.list} {c.code}: batch #{c.other.batch_id} ({OTHER_STATUS[c.other.status]}
            {c.other.created_by ? `, ${c.other.created_by}` : ""}) sets <b>{fmtPrice(c.other.new_incl)}</b>, this batch{" "}
            <b>{fmtPrice(c.mine)}</b>
          </li>
        ))}
        {clashes.length > shown.length && <li>+{clashes.length - shown.length} more</li>}
      </ul>
      <p className="mt-1 text-xs">
        {approving
          ? "The batch approved last wins: approving this one replaces those prices, unless the other batch is approved after it."
          : "Only one price can apply: the batch approved last wins. Make sure this isn't a second load by mistake."}
      </p>
    </div>
  );
}

/** A small dot (optionally with a label beside it) that opens a pop-up on
 *  click, with an x; closes on Escape, scrolling or clicking elsewhere.
 *  No hover. Used for every "there's something to know" mark here. */
export function DotPopover({
  dotClass,
  ariaLabel,
  label,
  width = 250,
  children,
}: {
  dotClass: string;
  ariaLabel: string;
  label?: React.ReactNode;
  width?: number;
  children: React.ReactNode;
}) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [id] = useState(newPopoverId);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    const offOther = onOtherOpen(id, close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
      offOther();
    };
  }, [pos, id]);
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={ariaLabel}
        className="inline-flex flex-shrink-0 items-center gap-1 cursor-pointer"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (!pos) announceOpen(id);
          setPos(pos ? null : { top: r.bottom + 6, left: Math.max(8, Math.min(r.left - 8, window.innerWidth - width - 8)) });
        }}
      >
        <span className={`inline-block w-1.5 h-1.5 rounded-full hover:ring-2 hover:ring-gray-200 ${dotClass}`} />
        {label}
      </button>
      {pos && (
        <div
          className="fixed z-50 rounded border border-gray-200 bg-white px-2 py-1.5 text-left text-[11px] leading-snug text-gray-700 shadow-sm"
          style={{ top: pos.top, left: pos.left, width }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button type="button" className="float-right ml-2 text-gray-400 hover:text-gray-700" onClick={() => setPos(null)} aria-label="Close">
            ×
          </button>
          {children}
        </div>
      )}
    </>
  );
}

/** Dot on a cell that another open batch also prices: amber when it's from
 *  the same date as this batch (a clash), grey for another date. */
function OtherBatchFlag({
  others,
  effective,
  mode,
  packSize,
}: {
  others: OtherBatchPrice[];
  effective: string;
  mode: EntryMode;
  packSize: number;
}) {
  if (others.length === 0) return <span className="inline-block w-1.5 flex-shrink-0" aria-hidden />;
  const clash = others.some((o) => o.effective_date === effective);
  return (
    <DotPopover dotClass={clash ? "bg-amber-500" : "bg-gray-400"} ariaLabel="Also priced in another batch">
      {others.map((o) => (
        <div key={o.batch_id}>
          Batch #{o.batch_id} ({OTHER_STATUS[o.status]}): <b>{fmtPrice(inMode(mode, o.new_incl, packSize))}</b> from{" "}
          {fmtDate(o.effective_date)}
        </div>
      ))}
      {clash && <div className="mt-1 text-amber-800">Same date as this batch: the one approved last wins.</div>}
    </DotPopover>
  );
}
