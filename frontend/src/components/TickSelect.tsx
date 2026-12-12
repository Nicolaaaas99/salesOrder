import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { MenuPopover } from "./PriceBatchEditor";

/** A filter drop-down with tick boxes: pick one, several or none (= all).
 *  Order Intake's DC / route / corporate group / agent / category filters
 *  (2026-12-12). Long lists get a search box. */
export function TickSelect({
  options,
  value,
  onChange,
  allLabel,
  plural,
  width,
}: {
  options: string[];
  value: Set<string>;
  onChange: (v: Set<string>) => void;
  /** Shown when nothing is ticked, e.g. "All DCs". */
  allLabel: string;
  /** Shown with a count when several are ticked, e.g. "DCs" -> "3 DCs". */
  plural: string;
  /** The button's width in px. */
  width: number;
}) {
  const [q, setQ] = useState("");
  const active = value.size > 0;
  const term = q.trim().toLowerCase();
  const shown = options.filter((o) => !term || o.toLowerCase().includes(term));
  const label = value.size === 0 ? allLabel : value.size === 1 ? [...value][0] : `${value.size} ${plural}`;
  const flip = (o: string) => {
    const n = new Set(value);
    n.has(o) ? n.delete(o) : n.add(o);
    onChange(n);
  };
  return (
    <MenuPopover
      ariaLabel={allLabel}
      width={Math.max(width, 220)}
      onOpen={() => setQ("")}
      triggerClass={`inline-flex shrink-0 items-center justify-between gap-1 rounded border px-2 text-xs h-[26px] ${
        active ? "border-blue-500 bg-blue-50 text-blue-800 font-semibold" : "border-gray-200 bg-white text-gray-700 hover:border-blue-500"
      }`}
      trigger={
        <span className="inline-flex w-full items-center justify-between gap-1" style={{ width: width - 18 }}>
          <span className="truncate" title={active ? [...value].join(", ") : undefined}>
            {label}
          </span>
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-gray-400" />
        </span>
      }
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <button className="text-blue-700 hover:underline" onClick={() => onChange(new Set())}>
          {allLabel}
        </button>
        {shown.length > 1 && (
          <button
            className="text-gray-500 hover:underline"
            onClick={() => onChange(new Set([...value, ...shown]))}
            title={term ? "Tick every match" : "Tick them all"}
          >
            Tick all{term ? " shown" : ""}
          </button>
        )}
      </div>
      {options.length > 8 && (
        <input className="input mb-1 w-full py-0.5 text-xs" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      )}
      <div className="max-h-72 overflow-y-auto">
        {shown.length === 0 && <div className="py-1 text-gray-400">No matches.</div>}
        {shown.map((o) => (
          <label key={o} className="flex items-center gap-1.5 py-0.5 cursor-pointer">
            <input type="checkbox" checked={value.has(o)} onChange={() => flip(o)} />
            <span className="truncate">{o}</span>
          </label>
        ))}
      </div>
    </MenuPopover>
  );
}
