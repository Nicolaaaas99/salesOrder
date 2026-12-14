import { useEffect, useRef, useState } from "react";
import { ChevronDown, FileSpreadsheet, FileText, Printer } from "lucide-react";
import type { PrintFormat } from "../api/client";

/** "Print ▾": PDF (A4 landscape, opens to print) or Excel (downloads).
 *  Used by price lists and deal contracts (2026-12-13). */
export function PrintMenu({ onPick, title }: { onPick: (f: PrintFormat) => void; title?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const pick = (f: PrintFormat) => {
    setOpen(false);
    onPick(f);
  };
  const item = "flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-blue-50";
  return (
    <span ref={ref} className="relative inline-flex">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-blue-700 hover:bg-blue-50"
        onClick={() => setOpen((o) => !o)}
        title={title}
        aria-expanded={open}
      >
        <Printer className="w-3.5 h-3.5" /> Print
        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded border border-gray-200 bg-white py-1 text-xs text-gray-700 shadow-md">
          <button type="button" className={item} onClick={() => pick("pdf")}>
            <FileText className="w-3.5 h-3.5 text-red-600" /> PDF
          </button>
          <button type="button" className={item} onClick={() => pick("xlsx")}>
            <FileSpreadsheet className="w-3.5 h-3.5 text-green-700" /> Excel
          </button>
        </div>
      )}
    </span>
  );
}
