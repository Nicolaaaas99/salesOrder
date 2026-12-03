import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { dealsApi, type LoadEvent, type PlanAction, type TargetHit, type WriteLogRow } from "../../api/deals";
import { fmtPrice } from "../../utils/price";
import { backdropClose } from "../../utils/backdrop";
import { fmtDate, fmtWhen } from "../PricingScreen";

/** Short date for grids: "Tue 25 Nov". */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString("en-ZA", { day: "numeric", month: "short", year: "2-digit" });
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
      className={`inline-block rounded px-1 text-[10px] font-semibold uppercase ${
        type === "GROUP" ? "bg-sky-100 text-sky-800" : "bg-emerald-100 text-emerald-800"
      }`}
    >
      {type === "GROUP" ? "Group" : "Customer"}
    </span>
  );
}

/** Type-ahead for customers + customer groups. */
export function TargetSearch({
  onPick,
  placeholder = "Add a customer or group…",
  exclude = [],
  width = 280,
}: {
  onPick: (t: TargetHit) => void;
  placeholder?: string;
  exclude?: string[];
  width?: number;
}) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<TargetHit[]>([]);
  const [open, setOpen] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    const term = q.trim();
    if (!term) {
      setHits([]);
      return;
    }
    const n = ++seq.current;
    const t = window.setTimeout(() => {
      dealsApi
        .targets(term)
        .then((r) => n === seq.current && setHits(r))
        .catch(() => n === seq.current && setHits([]));
    }, 250);
    return () => window.clearTimeout(t);
  }, [q]);
  const shown = hits.filter((h) => !exclude.includes(`${h.target_type}:${h.target_id}`));
  return (
    <div className="relative" style={{ width }}>
      <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
      <input
        className="input pl-7"
        placeholder={placeholder}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
      />
      {open && shown.length > 0 && (
        <div className="absolute z-30 mt-1 w-[420px] max-h-80 overflow-auto rounded border border-gray-200 bg-white shadow-lg text-xs">
          {shown.map((h) => (
            <button
              key={`${h.target_type}:${h.target_id}`}
              className="w-full text-left px-2 py-1.5 hover:bg-blue-50 flex items-center gap-2"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onPick(h);
                setQ("");
                setOpen(false);
              }}
            >
              <TargetKind type={h.target_type} />
              <span className="font-mono">{h.code}</span>
              <span className="truncate flex-1">{h.name}</span>
              {h.target_type === "GROUP" && <span className="text-gray-500">{h.members} customers</span>}
              {h.contract_id ? (
                <span className="text-gray-500">contract #{h.contract_id}</span>
              ) : (
                <span className="text-amber-700">no contract yet</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SPAN = (a?: string, b?: string) => `${shortDate(a)} – ${shortDate(b)}`;

/** What one planned / written action does in Evolution, in words. */
export function actionText(a: PlanAction | WriteLogRow, mode?: string | null): string {
  const m = modeLabel(("mode" in a && a.mode) || mode);
  const price = "price" in a ? a.price : (a as WriteLogRow).new_price ?? (a as WriteLogRow).old_price;
  const p = price != null ? `R${fmtPrice(price)} ${m}` : "";
  const oe = a.old_eff ?? undefined, ox = a.old_exp ?? undefined, ne = a.new_eff ?? undefined, nx = a.new_exp ?? undefined;
  switch (a.action) {
    case "ADD":
      return `Add ${p} ${SPAN(ne, nx)}`;
    case "SPLIT":
      return `Carry on the existing ${p} ${SPAN(ne, nx)} (after the new deal)`;
    case "END":
      return `End the existing ${p} (${SPAN(oe, ox)}) on ${shortDate(nx)}`;
    case "MOVE":
      return `Existing ${p} (${SPAN(oe, ox)}) now starts ${shortDate(ne)}`;
    case "SHORTEN":
      return `Existing ${p} (${SPAN(oe, ox)}) becomes ${SPAN(ne, nx)}`;
    case "DELETE":
      return `Remove the existing ${p} (${SPAN(oe, ox)}): the new deal covers it`;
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

const EVENT_TEXT: Record<string, string> = {
  SUBMITTED: "sent for approval",
  WITHDRAWN: "took it back to draft",
  RETURNED: "sent it back",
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
      <div className="modal" style={{ minWidth: 440 }} onClick={(e) => e.stopPropagation()}>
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
export function WriteLogTable({ rows, showTarget }: { rows: WriteLogRow[]; showTarget?: boolean }) {
  if (!rows.length) return <div className="text-xs text-gray-500 px-2 py-3">Nothing written yet.</div>;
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
