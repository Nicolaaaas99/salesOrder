import { useEffect, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { dealsApi, type LoadEvent, type PlanAction, type TargetHit, type WriteLogRow } from "../../api/deals";
import { fmtPrice } from "../../utils/price";
import { backdropClose } from "../../utils/backdrop";
import { fmtDate, fmtWhen } from "../PricingScreen";
import { DEAL_STYLE } from "../../utils/dealStyle";

/** Short date for grids: "Tue 25 Nov". */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString("en-ZA", {
    day: "numeric",
    month: "short",
    year: "2-digit",
  });
}

export function dayBefore(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return toIso(d);
}

export function toIso(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const modeLabel = (m: string | null | undefined) => (m === "E" ? "excl" : "incl");

export function TargetKind({ type }: { type: string }) {
  return (
    <span
      className={`inline-block rounded px-1 text-[10px] font-semibold uppercase ${DEAL_STYLE[type === "GROUP" ? "GROUP" : "CUSTOMER"].chip}`}
    >
      {type === "GROUP" ? "Group" : "Customer"}
    </span>
  );
}

/** Customers / groups that have a contract, for the picker's opening list.
 *  Fetched once and kept for 5 minutes (only on an empty click, never on
 *  a timer). */
let contractCache: { at: number; p: Promise<TargetHit[]> } | null = null;
function contractTargets(): Promise<TargetHit[]> {
  if (contractCache && Date.now() - contractCache.at < 5 * 60_000) return contractCache.p;
  const p = dealsApi.contracts().then((rows) => {
    // Some customers have more than one contract in Evolution. List each
    // customer / group once (duplicate rows also broke the list's keys and
    // left stale rows on screen), with the contract deals go into: the one
    // with the most lines, as the backend's find_contract.
    const best = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const k = `${r.target_type}:${r.target_id}`;
      const cur = best.get(k);
      if (!cur || r.lines > cur.lines) best.set(k, r);
    }
    return [...best.values()]
      .sort((a, b) => Number(b.active + b.future > 0) - Number(a.active + a.future > 0) || a.target_code.localeCompare(b.target_code))
      .map((r) => ({ target_type: r.target_type, target_id: r.target_id, code: r.target_code, name: r.target_name, contract_id: r.id }));
  });
  contractCache = { at: Date.now(), p };
  p.catch(() => (contractCache = null));
  return p;
}

/**
 * Customer / group picker. Works like a dropdown: click to open, type to
 * filter, arrow keys + Enter to pick, Esc to close.
 */
export function TargetSearch({
  onPick,
  placeholder = "Choose a customer or group…",
  exclude = [],
  width = 280,
  autoFocus,
}: {
  onPick: (t: TargetHit) => void;
  placeholder?: string;
  exclude?: string[];
  width?: number | string;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<TargetHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const term = q.trim();
    if (!term) {
      // Nothing typed: opening it lists the customers / groups that already
      // have a contract (current deals first). Typing searches everyone.
      const n = ++seq.current;
      setHits([]);
      if (!open) return setLoading(false);
      setLoading(true);
      contractTargets()
        .then((r) => n === seq.current && setHits(r))
        .catch(() => n === seq.current && setHits([]))
        .finally(() => n === seq.current && setLoading(false));
      return;
    }
    const n = ++seq.current;
    setLoading(true);
    const t = window.setTimeout(() => {
      dealsApi
        .targets(term)
        .then((r) => n === seq.current && setHits(r))
        .catch(() => n === seq.current && setHits([]))
        .finally(() => n === seq.current && setLoading(false));
    }, 250);
    return () => window.clearTimeout(t);
  }, [q, open]);
  // While a search is on its way, drop older rows that don't contain what's
  // typed (e.g. the contract list from the empty click), so the list never
  // shows rows that have nothing to do with the search.
  const typed = q.trim().toLowerCase();
  const shown = hits.filter(
    (h) =>
      !exclude.includes(`${h.target_type}:${h.target_id}`) &&
      (!loading || !typed || h.code.toLowerCase().includes(typed) || h.name.toLowerCase().includes(typed)),
  );
  useEffect(() => setActive(0), [hits]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (h: TargetHit) => {
    onPick(h);
    setQ("");
    setOpen(false);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, shown.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      if (open && shown[active]) {
        e.preventDefault();
        pick(shown[active]);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.stopPropagation();
        setOpen(false);
      }
    }
  };
  const term = q.trim();
  const groups = shown.filter((h) => h.target_type === "GROUP");
  const customers = shown.filter((h) => h.target_type !== "GROUP");
  const row = (h: TargetHit) => {
    const i = shown.indexOf(h);
    return (
      <button
        key={`${h.target_type}:${h.target_id}`}
        data-i={i}
        className={`w-full text-left px-2 py-1.5 flex items-center gap-2 ${i === active ? "bg-blue-100" : "hover:bg-blue-50"}`}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => setActive(i)}
        onClick={() => pick(h)}
      >
        <span className="font-mono w-24 shrink-0 truncate">{h.code}</span>
        <span className="truncate flex-1">{h.name}</span>
        {h.target_type === "GROUP" && (
          <span className="text-gray-500 whitespace-nowrap">
            {h.members} customer{h.members === 1 ? "" : "s"}
          </span>
        )}
        {h.contract_id ? (
          <span className="text-gray-500 whitespace-nowrap">contract #{h.contract_id}</span>
        ) : (
          <span
            className="text-amber-700 whitespace-nowrap"
            title="No volume discount contract in Evolution yet. One is created when a deal load for it is approved (or with New Contract)."
          >
            no contract yet
          </span>
        )}
      </button>
    );
  };
  return (
    <div className="relative" style={{ width }}>
      <div
        className="flex items-center gap-1.5 rounded border border-gray-300 bg-white px-2 cursor-text focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-100"
        onMouseDown={(e) => {
          if (e.target !== inputRef.current) {
            e.preventDefault();
            inputRef.current?.focus();
            setOpen((o) => !o);
          }
        }}
      >
        <Search className="w-3.5 h-3.5 shrink-0 text-gray-400" />
        <input
          ref={inputRef}
          autoFocus={autoFocus}
          className="flex-1 min-w-0 py-1 text-[12.5px] outline-none bg-transparent"
          placeholder={placeholder}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 text-gray-500 transition-transform ${open ? "rotate-180" : ""}`} />
      </div>
      {open && (term || loading || shown.length > 0) && (
        <div
          ref={listRef}
          key={term ? "search" : "contracts"}
          className="absolute left-0 z-30 mt-1 max-h-72 overflow-auto rounded border border-gray-200 bg-white shadow-lg text-xs"
          style={{ minWidth: "100%", width: 480 }}
        >
          {loading && shown.length === 0 ? (
            <div className="px-2 py-2 text-gray-500">{term ? "Searching…" : "Loading…"}</div>
          ) : shown.length === 0 ? (
            <div className="px-2 py-2 text-gray-500">No customers or groups match “{term}”.</div>
          ) : (
            <>
              {!term && (
                <div className="px-2 py-1 text-[11px] text-gray-500 border-b border-gray-100">
                  With a contract, current deals first. Type to search all customers and groups.
                </div>
              )}
              {groups.length > 0 && (
                <>
                  <div className={`sticky top-0 bg-gray-50 px-2 py-1 text-[10px] font-semibold uppercase ${DEAL_STYLE.GROUP.text} border-b border-gray-100`}>
                    Groups
                  </div>
                  {groups.map(row)}
                </>
              )}
              {customers.length > 0 && (
                <>
                  <div className={`sticky top-0 bg-gray-50 px-2 py-1 text-[10px] font-semibold uppercase ${DEAL_STYLE.CUSTOMER.text} border-b border-gray-100`}>
                    Customers
                  </div>
                  {customers.map(row)}
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The "contract on hold" choice, shown as its own boxed row in the contract modals. */
export function OnHoldToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label
      className={`flex items-start gap-2 rounded border px-3 py-2 cursor-pointer ${
        value ? "border-red-300 bg-red-50" : "border-gray-200 bg-gray-50 hover:bg-gray-100"
      }`}
    >
      <input type="checkbox" className="mt-0.5" checked={value} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className={`block text-sm font-semibold ${value ? "text-red-800" : "text-gray-800"}`}>Contract on hold</span>
        <span className="block text-xs text-gray-500">None of this contract's deals apply while it's on hold.</span>
      </span>
    </label>
  );
}

const SPAN = (a?: string, b?: string) => `${shortDate(a)} – ${shortDate(b)}`;

/** What one planned / written action does in Evolution, in words. */
export function actionText(a: PlanAction | WriteLogRow, mode?: string | null): string {
  const m = modeLabel(("mode" in a && a.mode) || mode);
  const price = "price" in a ? a.price : ((a as WriteLogRow).new_price ?? (a as WriteLogRow).old_price);
  const p = price != null ? `R${fmtPrice(price)} ${m}` : "";
  const oe = a.old_eff ?? undefined,
    ox = a.old_exp ?? undefined,
    ne = a.new_eff ?? undefined,
    nx = a.new_exp ?? undefined;
  switch (a.action) {
    case "ADD":
      return `Add ${p} ${SPAN(ne, nx)}`;
    case "SPLIT":
      return `Carry on the existing ${p} ${SPAN(ne, nx)} (after the new deal)`;
    case "END": {
      // Same action in Evolution (a new To date); a later one is an extension
      // (2026-12-14), which may also cover days already past (late approval).
      if (nx && ox && nx > ox) {
        const past =
          "past_from" in a && a.past_from
            ? ` · also covers ${SPAN(a.past_from, (a as PlanAction).past_to ?? undefined)}, already past`
            : "";
        return `Extend the existing ${p} (${SPAN(oe, ox)}) to ${shortDate(nx)}${past}`;
      }
      return `End the existing ${p} (${SPAN(oe, ox)}) on ${shortDate(nx)}`;
    }
    case "MOVE":
      return `Existing ${p} (${SPAN(oe, ox)}) now starts ${shortDate(ne)}`;
    case "SHORTEN":
      return `Existing ${p} (${SPAN(oe, ox)}) becomes ${SPAN(ne, nx)}`;
    case "DELETE":
      return `Remove the existing ${p} (${SPAN(oe, ox)})`;
    case "KEEP":
      return "Already a deal at this price for these dates: nothing to write";
    case "NONE":
      return "No deal after this date: nothing to end";
    case "CONTRACT_NEW":
      return `New contract created${"note" in a && a.note ? `: ${a.note}` : ""}`;
    case "CONTRACT_EDIT":
      return `Contract changed${"note" in a && a.note ? `: ${a.note}` : ""}`;
    default:
      return a.action;
  }
}

export const ACTION_CLS: Record<string, string> = {
  ADD: "text-green-700",
  SPLIT: "text-green-700",
  END: "text-amber-700",
  MOVE: "text-amber-700",
  SHORTEN: "text-amber-700",
  DELETE: "text-red-700",
  KEEP: "text-gray-500",
  NONE: "text-gray-500",
  CONTRACT_NEW: "text-blue-700",
  CONTRACT_EDIT: "text-blue-700",
};

export const EVENT_TEXT: Record<string, string> = {
  SUBMITTED: "sent for approval",
  WITHDRAWN: "took it back to draft",
  RETURNED: "sent it back",
  REVISED: "changed it after it was sent back",
  EDITED: "changed it",
  APPROVED: "approved it (written to Evolution)",
  CANCELLED: "cancelled it",
};

export function LoadHistory({ history }: { history: LoadEvent[] }) {
  const [open, setOpen] = useState(false);
  if (!history.length) return null;
  return (
    <span className="ml-2">
      ·{" "}
      <button className="text-blue-700 hover:underline" onClick={() => setOpen((o) => !o)}>
        history ({history.length})
      </button>
      {open && (
        <ul className="mt-1 ml-1 space-y-0.5 text-gray-700">
          {history.map((h, i) => (
            <li key={i}>
              {fmtWhen(h.at)} — <b>{h.by}</b> {EVENT_TEXT[h.event] ?? h.event.toLowerCase()}
              {h.note && <span className="text-gray-600">: {h.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

export function SendBackModal({ busy, onClose, onSend }: { busy: boolean; onClose: () => void; onSend: (note: string) => void }) {
  const [note, setNote] = useState("");
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", minWidth: 440 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Send This Load Back</h2>
        </div>
        <p className="text-sm text-gray-600">It goes back to draft. Tell the drafter what to change.</p>
        <textarea
          className="input mt-2"
          rows={3}
          maxLength={400}
          autoFocus
          placeholder="e.g. Spar Venda yoghurt deals must end on the 31st"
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

/** The Evolution write log (what a load / contract change wrote). */
export function WriteLogTable({ rows, showTarget, empty }: { rows: WriteLogRow[]; showTarget?: boolean; empty?: string }) {
  if (!rows.length) return <div className="text-xs text-gray-500 px-3 py-3">{empty ?? "Nothing written yet."}</div>;
  return (
    <table className="w-full text-xs border-collapse">
      <thead className="bg-gray-100">
        <tr className="text-left text-gray-700">
          <th className="px-2 py-1">When</th>
          {showTarget && <th className="px-2 py-1">Customer / Group</th>}
          <th className="px-2 py-1">Item</th>
          <th className="px-2 py-1">What Was Written to Evolution</th>
          <th className="px-2 py-1">Line #</th>
          <th className="px-2 py-1">By</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className="border-b border-gray-100">
            <td className="px-2 py-1 whitespace-nowrap">{fmtWhen(r.at)}</td>
            {showTarget && <td className="px-2 py-1 font-mono">{r.target_code}</td>}
            <td className="px-2 py-1 font-mono">{r.stock_code ?? ""}</td>
            <td className={`px-2 py-1 ${ACTION_CLS[r.action] ?? ""}`}>{actionText(r)}</td>
            <td className="px-2 py-1 text-gray-500">{r.line_id ?? ""}</td>
            <td className="px-2 py-1">{r.by}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export { fmtDate };
