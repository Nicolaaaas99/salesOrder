import { ChevronDown } from "lucide-react";
import { MenuPopover } from "./PriceBatchEditor";

/** Item group filter (tick boxes in a drop-down): price batches, price
 *  enquiry, contracts and deal loads (shared 2026-12-09). Empty = all. */
export function GroupFilter({
  groups,
  value,
  onChange,
}: {
  /** The groups to offer (sorted by the caller or here). */
  groups: string[];
  value: Set<string>;
  onChange: (v: Set<string>) => void;
}) {
  const all = [...new Set(groups.filter(Boolean))].sort();
  return (
    <MenuPopover
      ariaLabel="Categories"
      triggerClass={`inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-xs ${
        value.size ? "border-blue-400 bg-blue-50 text-blue-800" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
      }`}
      trigger={
        <>
          {value.size === 0 ? "All categories" : value.size === 1 ? [...value][0] : `${value.size} categories`}
          <ChevronDown className="w-3 h-3" />
        </>
      }
      width={180}
    >
      <button className="mb-1 text-blue-700 hover:underline" onClick={() => onChange(new Set())}>
        All categories
      </button>
      {all.map((g) => (
        <label key={g} className="flex items-center gap-1.5 py-0.5 cursor-pointer">
          <input
            type="checkbox"
            checked={value.has(g)}
            onChange={() => {
              const n = new Set(value);
              n.has(g) ? n.delete(g) : n.add(g);
              onChange(n);
            }}
          />
          {g}
        </label>
      ))}
    </MenuPopover>
  );
}
