import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api/client";
import type { CustomerSummary } from "../api/types";
import { chooseTyped } from "../utils/itemPick";
import { focusNext } from "./ItemPicker";

type Props = {
  value: string;
  onSelect: (account: string) => void;
  /** Called after a customer is picked with Tab or Enter (not the mouse):
   *  the caller moves the cursor on (Sales Order Entry: to the lines).
   *  Without it, Tab moves to the next field as usual. */
  onKeyboardPick?: () => void;
  onChange?: (text: string) => void;
  placeholder?: string;
  onEnter?: () => void;
  /** Restrict results to corporate groups (Spar / Checkers / Boxer /
   *  Pick n Pay / OK). Used by Sales Order Entry; search filters leave it off. */
  corporateOnly?: boolean;
};

type Pos = { top: number; left: number; width: number };

const accountOf = (c: CustomerSummary) => c.account;

/**
 * Customer search box. Enter never guesses (2026-11-13, same rule as the
 * item picker — utils/itemPick.chooseTyped): it takes the row picked with
 * the arrow keys, else the customer whose ACCOUNT is exactly what was typed,
 * else the only match. The top row is no longer pre-highlighted, and a
 * commit never uses results for an earlier keystroke (it waits for the
 * search for exactly what was typed). Mouse hover only shows a highlight.
 * Tab (not in search boxes with onEnter): same rule as Enter — the arrow-key
 * row, else the exact account, else the only customer left; then on.
 */
export function CustomerPicker({
  value, onSelect,
  onChange, placeholder = "Select a Customer", onEnter, corporateOnly = false, onKeyboardPick,
}: Props) {
  const controlled = onChange !== undefined;
  const [query, setQuery] = useState<string | null>(null);
  const [results, setResults] = useState<CustomerSummary[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(-1); // arrow keys
  const [hoverIdx, setHoverIdx] = useState(-1);         // mouse (visual only)
  const [hint, setHint] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const isTyping = query !== null;
  const shownValue = controlled ? value : (isTyping ? (query as string) : value);
  const searchFor = controlled ? value : (isTyping ? (query as string) : "");

  // Mirrors for the async Enter path.
  const searchForRef = useRef(searchFor);
  searchForRef.current = searchFor;
  const resultsFor = useRef<string | null>(null);
  const resultsRef = useRef<CustomerSummary[]>([]);
  const highlightRef = useRef(-1);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  function setHL(i: number) {
    highlightRef.current = i;
    setHighlightIdx(i);
  }

  function storeResults(forQuery: string, data: CustomerSummary[]) {
    resultsFor.current = forQuery;
    resultsRef.current = data;
    setResults(data);
    setHL(-1);
  }

  useEffect(() => {
    setHint(null);
    setHL(-1);
  }, [searchFor]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const data = await api.searchCustomers(searchFor, 50, { corporate_only: corporateOnly });
        if (alive) storeResults(searchFor, data);
      } finally {
        if (alive) setLoading(false);
      }
    }, 80);
    return () => { alive = false; clearTimeout(t); };
  }, [searchFor, open, corporateOnly]);

  useEffect(() => {
    if (highlightIdx < 0 || !dropdownRef.current) return;
    const row = dropdownRef.current.querySelectorAll(".picker-row")[highlightIdx] as HTMLElement | undefined;
    row?.scrollIntoView({ block: "nearest" });
  }, [highlightIdx]);

  function commitSelection(c: CustomerSummary) {
    onSelectRef.current(c.account);
    setQuery(null);
    setOpen(false);
    setHL(-1);
    setHint(null);
  }

  /** Enter: decide on the results for EXACTLY what's typed. */
  async function commitTyped() {
    const q = searchForRef.current;
    let items: CustomerSummary[];
    if (resultsFor.current === q) {
      items = resultsRef.current;
    } else {
      setLoading(true);
      try {
        items = await api.searchCustomers(q, 50, { corporate_only: corporateOnly });
      } catch {
        setHint("Couldn't search — try again.");
        return;
      } finally {
        setLoading(false);
      }
      if (searchForRef.current !== q) return; // kept typing
      storeResults(q, items);
    }
    const pick = chooseTyped(q, items, highlightRef.current, accountOf);
    if (pick) {
      commitSelection(pick);
      onKeyboardPick?.();
      return;
    }
    if (onEnter) {
      // Search boxes (Sales Order search): Enter with no single customer
      // runs the search on the typed text, as before.
      setOpen(false);
      onEnter();
      return;
    }
    setOpen(true);
    setHint(
      items.length === 0
        ? `No customer matches "${q.trim()}".`
        : `More than one customer matches "${q.trim()}" — use ↑ ↓ and Enter, or click one.`,
    );
  }

  /** Tab (2026-12-02, same as Enter and the item lines): the row picked
   *  with the arrow keys, else the customer whose account is exactly what
   *  was typed, else the ONLY customer left in the list (e.g. "shoprite
   *  thoho"). Never a guess between several. Decided on the results for
   *  exactly what's typed (waits for them if needed). */
  function tabPick(q: string, items: CustomerSummary[]): CustomerSummary | null {
    return chooseTyped(q, items, highlightRef.current, accountOf);
  }

  async function commitTab() {
    const q = searchForRef.current;
    let items: CustomerSummary[];
    if (resultsFor.current === q) {
      items = resultsRef.current;
    } else {
      setLoading(true);
      try {
        items = await api.searchCustomers(q, 50, { corporate_only: corporateOnly });
      } catch {
        setHint("Couldn't search — try again.");
        return;
      } finally {
        setLoading(false);
      }
      if (searchForRef.current !== q) return; // kept typing
      storeResults(q, items);
    }
    const pick = tabPick(q, items);
    if (pick) {
      commitSelection(pick);
      if (onKeyboardPick) onKeyboardPick();
      else focusNext(inputRef.current);
      return;
    }
    setOpen(true);
    setHint(
      items.length === 0
        ? `No customer matches "${q.trim()}".`
        : `More than one customer matches "${q.trim()}" — type more, or use ↑ ↓ and Tab / Enter.`,
    );
  }

  function moveHighlight(step: 1 | -1) {
    // Only within the list for exactly what's typed — never a stale one.
    if (resultsFor.current !== searchForRef.current) return;
    const n = resultsRef.current.length;
    if (n === 0) return;
    const cur = highlightRef.current;
    setHL(cur < 0 ? (step === 1 ? 0 : n - 1) : (cur + step + n) % n);
    setHint(null);
  }

  useLayoutEffect(() => {
    if (!open || !inputRef.current) return;
    const update = () => {
      const r = inputRef.current!.getBoundingClientRect();
      setPos({ top: r.bottom + 2, left: r.left, width: Math.max(r.width, 380) });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      const target = e.target as Node;
      if (
        inputRef.current && !inputRef.current.contains(target) &&
        dropdownRef.current && !dropdownRef.current.contains(target)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  return (
    <>
      <input
        ref={inputRef}
        className="input"
        type="text"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={shownValue}
        onMouseDown={(e) => {
          const el = e.currentTarget;
          const alreadyFocused = document.activeElement === el;
          if (!alreadyFocused) {
            e.preventDefault();
            el.focus();
            el.select();
          }
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          setHint(null);
          if (!controlled) setQuery(null);
        }}
        onChange={(e) => {
          if (controlled) onChange!(e.target.value);
          else setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
            moveHighlight(e.key === "ArrowDown" ? 1 : -1);
          } else if (e.key === "Enter") {
            const typed = searchForRef.current.trim() !== "";
            if (open && (typed || highlightRef.current >= 0)) {
              e.preventDefault();
              if (!typed) {
                const c = resultsFor.current === searchForRef.current ? resultsRef.current[highlightRef.current] : undefined;
                if (c) {
                  commitSelection(c);
                  onKeyboardPick?.();
                }
                return;
              }
              void commitTyped();
            } else if (onEnter) {
              e.preventDefault();
              setOpen(false);
              onEnter();
            }
          } else if (e.key === "Tab" && !e.shiftKey && !onEnter && searchForRef.current.trim() !== "") {
            const q = searchForRef.current;
            if (resultsFor.current === q) {
              const pick = tabPick(q, resultsRef.current);
              if (pick) {
                commitSelection(pick);
                if (onKeyboardPick) {
                  e.preventDefault(); // the caller moves the cursor (to the lines)
                  onKeyboardPick();
                }
                // else the browser's Tab moves on as usual
                return;
              }
            }
            // Results not in yet, or no exact account: stay, decide, then move on.
            e.preventDefault();
            void commitTab();
          } else if (e.key === "Escape") {
            e.preventDefault();
            if (!controlled) setQuery(null);
            setOpen(false);
          }
        }}
      />
      {open && pos && createPortal(
        <div
          ref={dropdownRef}
          className="picker-dropdown"
          style={{ position: "fixed", top: pos.top, left: pos.left, minWidth: pos.width }}
          onMouseLeave={() => setHoverIdx(-1)}
        >
          {hint && (
            <div className="picker-empty" style={{ color: "#b45309", fontWeight: 600 }}>{hint}</div>
          )}
          {loading && <div className="picker-empty">Loading…</div>}
          {!loading && results.length === 0 && !hint && <div className="picker-empty">No customers</div>}
          {!loading &&
            results.map((c, idx) => (
              <div
                key={c.account}
                className={
                  "picker-row" + (idx === highlightIdx || idx === hoverIdx ? " picker-row--highlight" : "")
                }
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => commitSelection(c)}
              >
                <span className="picker-code">{c.account}</span>
                <span className="picker-name">{c.name}</span>
              </div>
            ))}
        </div>,
        document.body
      )}
    </>
  );
}
