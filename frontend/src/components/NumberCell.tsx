import { useEffect, useRef, useState } from "react";

type Props = {
  value: number;
  onChange: (v: number) => void;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  min?: number;
  max?: number;
  step?: number;
  /** If set (> 1), the value is snapped to the nearest multiple of this on blur. */
  snapStep?: number;
  /** If true, clicking the input moves the caret to the end so backspacing works
   *  immediately. Doesn't affect keyboard focus (tab/arrow) which already lands
   *  at the end by default. */
  cursorToEnd?: boolean;
  /** If true, selects the whole value on click AND on keyboard focus — one
   *  backspace / typed digit replaces the lot. Takes precedence over
   *  `cursorToEnd` when both are set. */
  selectOnFocus?: boolean;
  /** Decimals kept / shown (default 2). Unit PRICES use 5 — the Evolution
   *  price default (utils/price.ts). */
  decimals?: number;
};

const DEFAULT_DECIMALS = 2;

function roundTo(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function trimDecimals(raw: string, decimals: number): string {
  const dot = raw.indexOf(".");
  if (dot === -1) return raw;
  return raw.slice(0, dot + 1 + decimals);
}

function snapToStep(n: number, step: number): number {
  if (!step || step <= 1 || n <= 0) return n;
  const packs = Math.max(1, Math.round(n / step));
  return packs * step;
}

export function NumberCell({ value, onChange, className, placeholder = "0", disabled, title, snapStep, cursorToEnd, selectOnFocus, decimals = DEFAULT_DECIMALS }: Props) {
  const round2 = (n: number) => roundTo(n, decimals);
  const inputPattern = new RegExp(`^\\d*\\.?\\d{0,${decimals}}$`);
  const trimTo2Decimals = (raw: string) => trimDecimals(raw, decimals);
  // Round `value` before stringifying so float noise like 11.200999999999999
  // doesn't make it into the input text.
  const [text, setText] = useState<string>(() => {
    const r = round2(value);
    return r === 0 ? "" : String(r);
  });
  const lastValue = useRef(value);

  useEffect(() => {
    if (value !== lastValue.current) {
      lastValue.current = value;
      const r = round2(value);
      setText(r === 0 ? "" : String(r));
    }
  }, [value]);

  function commit(raw: string) {
    setText(raw);
    const n = raw === "" || raw === "." ? 0 : parseFloat(raw);
    const clean = isNaN(n) ? 0 : round2(n);
    lastValue.current = clean;
    onChange(clean);
  }

  function onBlur() {
    if (!snapStep || snapStep <= 1) return;
    const snapped = snapToStep(lastValue.current, snapStep);
    if (snapped !== lastValue.current) {
      lastValue.current = snapped;
      setText(snapped === 0 ? "" : String(snapped));
      onChange(snapped);
    }
  }

  // When the user clicks the input, the browser places the caret where they
  // clicked. If `cursorToEnd` is on, override that so backspace deletes the
  // last char immediately (useful for Qty-style fields with short values).
  function moveCaretToEnd(el: HTMLInputElement) {
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }

  // Highlights the whole value so one keystroke replaces it. Fires on both
  // mouse click AND programmatic/keyboard focus so tab-in behaves the same
  // as click.
  function selectAll(el: HTMLInputElement) {
    el.select();
  }

  return (
    <input
      className={className}
      type="text"
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      disabled={disabled}
      title={title}
      onBlur={onBlur}
      onFocus={selectOnFocus ? (e) => selectAll(e.currentTarget) : undefined}
      onMouseUp={
        selectOnFocus
          ? (e) => {
              // Browsers deselect on mouseup after a focus-triggered select.
              // Preventing default + re-selecting keeps the highlight visible.
              e.preventDefault();
              selectAll(e.currentTarget);
            }
          : cursorToEnd
          ? (e) => moveCaretToEnd(e.currentTarget)
          : undefined
      }
      onChange={(e) => {
        const raw = e.target.value;
        if (raw !== "" && !inputPattern.test(raw)) return;
        commit(raw);
      }}
      onPaste={(e) => {
        const pasted = e.clipboardData.getData("text");
        const cleaned = pasted.replace(/[^\d.]/g, "");
        const firstDot = cleaned.indexOf(".");
        const singleDot = firstDot === -1
          ? cleaned
          : cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, "");
        const normalized = trimTo2Decimals(singleDot);
        if (normalized) {
          e.preventDefault();
          commit(normalized);
        }
      }}
    />
  );
}
