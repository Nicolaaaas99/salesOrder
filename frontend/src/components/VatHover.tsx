import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { floor5, fmtPrice } from "../utils/price";
import { inMode } from "../utils/priceAdjust";

/** Both sides of a unit price from one side, the server's maths (5 decimals,
 *  rounded down): incl -> excl = incl x 100 / (100 + VAT); excl -> incl = excl x (1 + VAT). */
export function bothVat(unit: number, ie: string | null | undefined, taxRate: number): { incl: number; excl: number } {
  return ie === "E"
    ? { incl: floor5(unit * (1 + taxRate / 100)), excl: unit }
    : { incl: unit, excl: floor5((unit * 100) / (100 + taxRate)) };
}

/** Click a price to see it incl and excl VAT, unit and pack (2026-12-08):
 *  price batches, deal loads and the contract screen show one side; this
 *  shows both without adding anything to the grid. A faint dotted underline
 *  marks the prices you can click. Closes on a second click, a click
 *  elsewhere, Esc or scrolling. */
export function VatHover({
  incl,
  excl,
  packSize,
  children,
  label,
  show,
}: {
  incl: number | null | undefined;
  excl: number | null | undefined;
  packSize: number;
  children: ReactNode;
  /** Optional first line, e.g. "Current" or "New". */
  label?: string;
  /** Just one price: this VAT side ("I" incl / "E" excl), unit or pack —
   *  the other side of the column clicked, on screens with a column each
   *  (Price Lists, contracts, 2026-12-11). Default: the incl / excl x unit /
   *  pack table. */
  show?: { side: "I" | "E"; pack: boolean };
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; up: boolean } | null>(null);

  useEffect(() => {
    if (!pos) return;
    const close = (ev: Event) => {
      if (ev.type === "mousedown" && ref.current?.contains(ev.target as Node)) return;
      setPos(null);
    };
    const onKey = (ev: KeyboardEvent) => ev.key === "Escape" && setPos(null);
    document.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [pos]);

  if (incl == null && excl == null) return <>{children}</>;

  const toggle = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (pos) return setPos(null);
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const up = r.bottom + 90 > window.innerHeight;
    setPos({ x: r.right, y: up ? r.top - 4 : r.bottom + 4, up });
  };
  const pack = packSize > 1;
  const row = (name: string, v: number | null | undefined) => (
    <tr>
      <td className="pr-3 font-sans text-gray-500">{name}</td>
      <td className="pr-3 text-right">{v != null ? fmtPrice(v) : "—"}</td>
      {pack && <td className="text-right">{v != null ? fmtPrice(inMode("P", v, packSize)) : "—"}</td>}
    </tr>
  );

  return (
    <span
      ref={ref}
      role="button"
      title={pos ? undefined : show ? `Click for ${show.side === "E" ? "excl" : "incl"}` : "Click for incl and excl"}
      className="cursor-pointer underline decoration-dotted decoration-gray-300 underline-offset-2 hover:decoration-gray-500"
      onClick={toggle}
    >
      {children}
      {pos &&
        createPortal(
          <div
            className="pointer-events-none fixed z-[1000] rounded border border-gray-300 bg-white px-2 py-1 text-[11px] text-gray-800 shadow-lg"
            style={{ left: pos.x, top: pos.y, transform: `translate(-100%, ${pos.up ? "-100%" : "0"})` }}
          >
            {show ? (
              <div className="flex items-baseline gap-3 whitespace-nowrap">
                <span className="font-sans text-gray-500">
                  {show.pack ? "Pack" : "Unit"} Price {show.side === "E" ? "Excl" : "Incl"}
                </span>
                <span className="font-mono font-semibold">
                  {(() => {
                    const v = show.side === "E" ? excl : incl;
                    return v != null ? fmtPrice(show.pack ? inMode("P", v, packSize) : v) : "—";
                  })()}
                </span>
              </div>
            ) : (
            <>
            {label && <div className="mb-0.5 font-sans font-semibold text-gray-700">{label}</div>}
            <table className="font-mono">
              <thead>
                <tr className="font-sans text-[10px] text-gray-500">
                  <th></th>
                  <th className="pr-3 text-right font-normal">Unit</th>
                  {pack && <th className="text-right font-normal">Pack of {packSize}</th>}
                </tr>
              </thead>
              <tbody>
                {row("Incl", incl)}
                {row("Excl", excl)}
              </tbody>
            </table>
            </>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
