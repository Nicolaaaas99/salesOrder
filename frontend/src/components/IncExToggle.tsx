export type VatMode = "I" | "E";

/** Prices typed incl or excl VAT: the header switch on a deal load and on a
 *  price batch (shared, 2026-12-07). */
export function IncExToggle({ value, onChange, disabled }: { value: VatMode; onChange: (m: VatMode) => void; disabled?: boolean }) {
  return (
    <div className="inline-flex shrink-0 rounded border border-gray-300 overflow-hidden text-[11px] leading-5">
      {(["I", "E"] as VatMode[]).map((m, i) => (
        <button
          key={m}
          type="button"
          disabled={disabled}
          onClick={() => onChange(m)}
          className={`px-1.5 ${i ? "border-l border-gray-300" : ""} ${value === m ? "bg-blue-600 text-white font-semibold" : "bg-white"}`}
        >
          {m === "I" ? "Incl VAT" : "Excl VAT"}
        </button>
      ))}
    </div>
  );
}

/** The small per-line label beside a typed price. */
export const vatLabel = (m: string | null | undefined) => (m === "E" ? "excl" : "incl");
