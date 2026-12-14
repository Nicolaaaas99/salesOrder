import { useEffect, useRef, useState } from "react";
import { notifyReviewsChanged } from "../utils/usePendingReviewCount";
import {
  AlertTriangle, CheckCircle2, FileText, FileUp, Info, Link2, RefreshCw, Send, X,
} from "lucide-react";
import { MenuPopover } from "./PriceBatchEditor";
import { confirmDialog } from "./ConfirmDialog";
import { api } from "../api/client";
import type {
  CustomerDetail,
  EdiOrderDetail,
  ImportLineResult,
  ImportLineStatus,
  ImportPackDecision,
  ImportReviewDetail,
  ImportStoreCheck,
  ImportValidation,
  InventoryItem,
  ParsedOrder,
} from "../api/types";
import { CustomerPicker } from "./CustomerPicker";
import { EdiInbox } from "./EdiInbox";
import { ScheduledPriceFlag, type LineRow } from "./LineItemsGrid";
import { CreditStatus } from "./CreditStatus";
import { DateInput } from "./DateInput";
import { ItemPicker } from "./ItemPicker";
import { useAuth } from "../context/AuthContext";
import { nextBusinessDay, today } from "../utils/date";
import { extractErrorMsg, fmtCurrency, fmtNumber, fmtQty } from "../utils/format";
import { SOURCE_DOC_BTN } from "../utils/styles";
import { fmtPrice, price5 } from "../utils/price";
import { backdropClose } from "../utils/backdrop";
import { DEAL_STYLE, dealKindOf } from "../utils/dealStyle";
import { PropDocChips } from "./proposals/PropDocParts";
import type { PropDocRef } from "../api/proposals";

/**
 * Order Import — turn an emailed purchase order (PDF) into a sales order.
 *
 * 1. Pick the customer, choose the PDF, "Read order".
 * 2. The backend reads the PDF and checks it against Evolution: store code
 *    vs Client.ucARStoreCode, PO number not already captured, every line
 *    matched to a stock item, order price = Evolution price, totals agree.
 *    Crates (999000) are not charged: left off the order and the PO total.
 *    Prices (2026-11-10): same price, or the PO up to 5c above ours -> our
 *    price is charged and the agent can create the order. A bigger gap, or
 *    ours above the PO -> the agent submits the order for review; a
 *    supervisor sets the price per line (PO / ours / typed) and creates it.
 * 3. Lines that didn't match are mapped by picking our item. The mapping is
 *    saved (per corporate group) so the next order matches by itself.
 * 4. Confirm the dates, then Create Order. The backend re-runs every check
 *    and refuses if anything is still open.
 *
 * Shoprite (Checkers) EDI orders come from the inbox below the customer /
 * PDF panels instead of a PDF ("Open"): the order is loaded as the document,
 * the customer carrying its store code is picked, and from there it's the
 * same flow and the same checks (EdiInbox.tsx).
 */

type Props = {
  onBack: () => void;
  /** Open an order submitted for review (supervisor: approve / reject). */
  reviewId?: number | null;
  /** Where orders come from (2026-12-10): "pdf" = Import an Emailed Order
   *  (upload a PO PDF); "edi" = EDI Orders (the inbox). Same
   *  checks, review and create either way; only the way in differs. */
  source?: "pdf" | "edi";
  /** Embedded in the EDI inbox ("Fix here", 2026-12-10): this screen opens
   *  that one EDI order in a compact layout, showing only the lines needing
   *  attention, with the same fixes, review and create. */
  embeddedEdiId?: number | null;
  /** Embedded: the order was created / submitted / closed. */
  onEmbeddedDone?: () => void;
  /** Embedded: the problem line clicked in the inbox, scrolled to and
   *  flashed once the order is checked. */
  focusLine?: number | null;
};

const STATUS_LABEL: Record<ImportLineStatus, string> = {
  OK: "OK",
  UNMATCHED: "Not mapped",
  ITEM_ISSUE: "Item issue",
  NO_PRICE: "No price",
  PRICE_MISMATCH: "Needs review",
  PACK_MISMATCH: "Pack differs",
  VAT_MISMATCH: "VAT differs",
  PARSE_ERROR: "Unreadable",
  EXCLUDED: "Not charged",
  REMOVED: "Removed",
};

/** The PO number when the document doesn't print one (OK Foods): typed
 *  from the e-mail, applied on Enter / leaving the box, then re-checked
 *  (duplicate PO check). Required before the order can be created. */
function PoNumberInput({
  value, disabled, onChange,
}: { value: string; disabled: boolean; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const apply = () => {
    const v = draft.trim().slice(0, 50);
    if (v !== value) onChange(v);
  };
  return (
    <div>
      <input
        className={`input h-7 w-48 font-mono text-sm ${value ? "" : "border-amber-500 bg-amber-50"}`}
        value={draft}
        disabled={disabled}
        maxLength={50}
        placeholder="Type the PO number"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={apply}
        onKeyDown={(e) => {
          if (e.key === "Enter") apply();
          if (e.key === "Escape") setDraft(value);
        }}
      />
      <div className="text-xs text-gray-500 mt-0.5">Not on the document: type it from the e-mail</div>
    </div>
  );
}

/** The pack the PO prints for a line (before any correction); 1 = singles. */
function printedPack(l: ImportLineResult): number {
  return l.doc_pack_printed ?? l.doc_pack_size ?? 1;
}

/** Pack sizes are whole numbers: "10", not "10,00". */
function fmtPack(n: number): string {
  return Number.isInteger(n) ? String(n) : fmtNumber(n);
}

const PACK_CAPTION =
  "mb-0.5 text-center text-[9px] font-semibold uppercase tracking-wide text-gray-500";

/** One small captioned box, styled like the price boxes. */
function PackBox({
  caption, value, tone, title,
}: { caption: string; value: React.ReactNode; tone: string; title?: string }) {
  return (
    <div title={title}>
      <div className={PACK_CAPTION}>{caption}</div>
      <div
        className={`h-6 min-w-[2.5rem] px-1.5 rounded border text-xs leading-none flex items-center justify-center ${tone}`}
      >
        {value}
      </div>
    </div>
  );
}

const TONE_PLAIN = "border-gray-200 bg-white text-gray-600";
const TONE_WARN = "border-amber-300 bg-amber-50 text-amber-800";
const TONE_FIXED = "border-blue-300 bg-blue-50 text-blue-700 font-semibold";

/** The pack choice boxes look and work like the price boxes (ChargeCell). */
const choiceBox = (selected: boolean) =>
  `h-6 w-[3.25rem] rounded border text-xs leading-none transition-colors flex items-center justify-center ${
    selected
      ? "border-blue-600 bg-blue-600 text-white font-semibold shadow-sm"
      : "border-gray-300 bg-white text-gray-700 hover:border-blue-400 hover:bg-blue-50"
  } disabled:opacity-50 disabled:hover:bg-white`;

/** Units, the PO's packs x pack size, and how that compares with OUR pack
 *  size (StkItem.ulIIPerCrate).
 *  - Units less than one crate of ours (4 with our crate of 5): pick Ours (one
 *    crate, 5) or Off-pack (the PO's 4), like picking a price. Click the
 *    picked box again to clear it.
 *  - Other pack differences: PO and Ours side by side, for information. */
function QtyPackCell({
  line: l,
  canDecide,
  disabled,
  onDecide,
}: {
  line: ImportLineResult;
  canDecide: boolean;
  disabled: boolean;
  onDecide: (line: ImportLineResult, choice: ImportPackDecision | null) => void;
}) {
  const ours = l.our_pack_size;
  const docPack = l.doc_pack_size ?? 1;
  const choosing = !!l.pack_blocks || !!l.pack_decision;
  const flagged = !!l.pack_conflict || l.pack_fix === "CORRECTED" || !!l.off_pack;

  const packs =
    l.doc_pack_qty != null && l.doc_pack_size != null ? (
      <div className="text-[11px] text-gray-500" title="Packs x pack size on the PO">
        {fmtPack(l.doc_pack_qty)} × {fmtPack(l.doc_pack_size)}
      </div>
    ) : null;

  if (choosing) {
    const poUnits = l.qty_before_pack ?? l.qty;
    const oursSel = l.pack_decision === "ONE_CRATE";
    const offSel = l.pack_decision === "OFF_PACK";
    const pick = (choice: ImportPackDecision, selected: boolean) => onDecide(l, selected ? null : choice);
    // One row (2026-12-07; was stacked under the qty, making the line tall):
    // the two boxes like the price boxes, then the qty.
    return (
      <div className="flex items-end justify-end gap-2 whitespace-nowrap">
        <div className="flex gap-1">
          <div>
            <div className={PACK_CAPTION}>Ours</div>
            <button
              className={choiceBox(oursSel)}
              disabled={disabled || !canDecide}
              title={`One crate of ours (${ours}): more than the PO's ${fmtPack(poUnits)}`}
              onClick={() => pick("ONE_CRATE", oursSel)}
            >
              {ours}
            </button>
          </div>
          <div>
            <div className={PACK_CAPTION}>Off-pack</div>
            <button
              className={choiceBox(offSel)}
              disabled={disabled || !canDecide}
              title={`The PO's ${fmtPack(poUnits)} units as they are (off-pack)`}
              onClick={() => pick("OFF_PACK", offSel)}
            >
              {fmtPack(poUnits)}
            </button>
          </div>
        </div>
        <div className="min-w-[2.5rem] text-right">
          <div className={l.pack_decision ? "" : "font-semibold text-red-700"}>
            {l.pack_decision ? fmtQty(l.qty) : "—"}
          </div>
          {packs}
        </div>
      </div>
    );
  }

  let poTone = TONE_PLAIN;
  let oursTone = TONE_PLAIN;
  if (l.pack_conflict) poTone = oursTone = TONE_WARN;
  else if (l.pack_fix === "CORRECTED") poTone = TONE_FIXED;
  if (!l.pack_conflict && l.off_pack) oursTone = TONE_WARN;

  const qtyText = (
      <div className="text-right">
        {l.qty_before_pack != null ? (
          <div
            className="whitespace-nowrap"
            title={`The PO orders ${fmtPack(l.qty_before_pack)}: rounded down to whole crates of ${ours}`}
          >
            <span className="text-gray-400 line-through">{fmtQty(l.qty_before_pack)}</span>
            <span className="mx-1 text-gray-400">→</span>
            <span className="font-semibold text-amber-800">{fmtQty(l.qty)}</span>
          </div>
        ) : (
          <div>{fmtQty(l.qty)}</div>
        )}
        {packs}
      </div>
  );
  return (
    <div className="flex items-end justify-end gap-2 whitespace-nowrap">
      {flagged && (
        <div className="flex items-end gap-1">
          <PackBox
            caption={l.pack_fix === "CORRECTED" ? "PO (fixed)" : "PO"}
            value={
              l.pack_fix === "CORRECTED"
                ? <>{fmtPack(printedPack(l))}<span className="mx-0.5">→</span>{fmtPack(docPack)}</>
                : fmtPack(docPack)
            }
            tone={poTone}
            title={
              l.pack_fix === "CORRECTED"
                ? `The PO prints ${fmtPack(printedPack(l))}; a supervisor corrected it to ${fmtPack(docPack)}`
                : `Their case is ${fmtPack(docPack)}`
            }
          />
          <PackBox
            caption="Ours"
            value={ours && ours > 1 ? ours : "—"}
            tone={oursTone}
            title={
              l.off_pack && !l.pack_conflict
                ? `${fmtPack(l.qty)} isn't whole crates of ${ours}: off-pack`
                : "Our crate in Evolution"
            }
          />
        </div>
      )}
      {qtyText}
    </div>
  );
}

/** Lines with no product code (Spar) are matched on description + size:
 *  their item code is a fingerprint of that text, not something to show. */
function isDescriptionKey(code: string | null | undefined): boolean {
  return !!code && code.startsWith("D#");
}

function isoToDmy(iso: string | null | undefined): string {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

export function OrderImportScreen({
  onBack, reviewId = null, source = "pdf", embeddedEdiId = null, onEmbeddedDone, focusLine = null,
}: Props) {
  const embedded = embeddedEdiId != null;
  const isEdi = source === "edi" || embedded;
  const { sessionDate } = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);

  const [customer, setCustomer] = useState<CustomerDetail | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [doc, setDoc] = useState<ParsedOrder | null>(null);
  const [result, setResult] = useState<ImportValidation | null>(null);
  // The Shoprite EDI order being imported (instead of a PDF), if any.
  const [edi, setEdi] = useState<EdiOrderDetail | null>(null);

  const [orderDate, setOrderDate] = useState(today());
  const [deliveryDate, setDeliveryDate] = useState(sessionDate ?? nextBusinessDay());
  const [datesConfirmed, setDatesConfirmed] = useState(false);

  const [busy, setBusy] = useState<null | "reading" | "checking" | "creating">(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [createdOrderNo, setCreatedOrderNo] = useState<string | null>(null);
  // Embedded in the inbox: only the lines needing attention, to start with.
  const [onlyProblems, setOnlyProblems] = useState(embeddedEdiId != null);
  const [editingLine, setEditingLine] = useState<number | null>(null);
  // Item just picked for a line, shown straight away while the mapping is
  // saved and the order re-checked (so the pick doesn't look ignored).
  const [pendingMap, setPendingMap] = useState<Record<number, InventoryItem>>({});
  // Set when the PO's store code belongs to a different customer.
  const [storePrompt, setStorePrompt] = useState<ImportStoreCheck | null>(null);
  // Supervisor prices (incl) per line_no. Kept in a ref so every re-check /
  // create sends the latest set. The server ignores them for agents.
  const overridesRef = useRef<Record<number, number>>({});
  // Pack picks on lines that round down to 0 crates (anyone; sent with
  // every re-check / create / review submit).
  const packDecisionsRef = useRef<Record<number, ImportPackDecision>>({});
  // Lines a supervisor removes because of their price problem (line_no).
  // The server ignores them for agents and for lines whose prices agree.
  const removedRef = useRef<number[]>([]);
  function setOverrides(next: Record<number, number>) {
    overridesRef.current = next;
    // A fresh start (new PO / customer) clears the pack decisions and
    // removed lines too.
    if (Object.keys(next).length === 0) {
      packDecisionsRef.current = {};
      removedRef.current = [];
    }
  }
  const [description, setDescription] = useState("Sales Order");
  const [review, setReview] = useState<ImportReviewDetail | null>(null);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitNote, setSubmitNote] = useState("");
  const [submittedId, setSubmittedId] = useState<number | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [rejected, setRejected] = useState(false);

  // The Proposal Document behind each line's price (2026-12-10): asked for
  // after every check (its own small call, so the check stays as fast).
  const [propDocs, setPropDocs] = useState<Record<string, PropDocRef[]>>({});
  useEffect(() => {
    const lines = (result?.lines ?? [])
      .filter((l) => l.stock_code && l.price_source)
      .map((l) => ({ stock_code: l.stock_code!, price_source: l.price_source ?? null }));
    if (!customer || !lines.length) {
      setPropDocs({});
      return;
    }
    let off = false;
    api
      .importPropDocs(customer.account, deliveryDate, lines)
      .then((r) => !off && setPropDocs(r))
      .catch(() => !off && setPropDocs({}));
    return () => {
      off = true;
    };
  }, [result, customer, deliveryDate]);

  async function validate(account: string, document: ParsedOrder, delivery: string) {
    setBusy("checking");
    try {
      setResult(await api.validateImport(
        account, document, delivery, overridesRef.current, reviewId,
        packDecisionsRef.current, removedRef.current,
      ));
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not check the order"));
    } finally {
      setBusy(null);
    }
  }

  /** Store check first: a PO for another store is stopped before the order
   *  is checked or shown, and the user is offered the right customer. */
  async function proceed(account: string, document: ParsedOrder, delivery: string) {
    setBusy("checking");
    setResult(null);
    try {
      const check = await api.checkImportStore(account, document.store_code);
      if (check.store_check === "MISMATCH") {
        setStorePrompt(check);
        setBusy(null);
        return;
      }
      setStorePrompt(null);
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not check the store code"));
      setBusy(null);
      return;
    }
    await validate(account, document, delivery);
  }

  // Review mode: load what the agent submitted and re-check it now.
  useEffect(() => {
    if (reviewId == null) return;
    let alive = true;
    (async () => {
      setBusy("checking");
      try {
        const r = await api.getImportReview(reviewId);
        const cust = await api.getCustomer(r.customer_account);
        if (!alive) return;
        // The agent's pack picks come with the document: take them into
        // the picks (so they can be changed) and off the document.
        packDecisionsRef.current = { ...(r.document.pack_decisions ?? {}) };
        const document = { ...r.document, pack_decisions: {} };
        setReview(r);
        setCustomer(cust);
        setDoc(document);
        setOrderDate(r.order_date ?? today());
        const dd = r.delivery_date ?? nextBusinessDay();
        setDeliveryDate(dd);
        setDescription(r.description || "Sales Order");
        await validate(cust.account, document, dd);
      } catch (e) {
        if (alive) {
          setErrorMsg(extractErrorMsg(e, "Could not open the review"));
          setBusy(null);
        }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewId]);

  async function onSelectCustomer(account: string) {
    setOverrides({});
    try {
      const detail = await api.getCustomer(account);
      setCustomer(detail);
      if (doc) await proceed(detail.account, doc, deliveryDate);
      // EDI: remember the customer for this order, so the inbox checks it
      // (and opens it) with that customer from now on.
      if (edi) {
        api.recheckEdiOrders({ ids: [edi.order.id], account: detail.account }).catch(() => undefined);
      }
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Failed to load customer"));
    }
  }

  /** "Cancel import" (wrong-customer prompt) and "Close" (EDI order): back
   *  to the start, with no customer chosen. The customer picked for the
   *  order was the wrong one, so it must not stay selected (2026-12-09). */
  function cancelImport() {
    setStorePrompt(null);
    setDoc(null);
    setResult(null);
    setEdi(null);
    setCustomer(null);
    setFile(null);
    if (fileRef.current) fileRef.current.value = "";
    setOverrides({});
    setDatesConfirmed(false);
    setCreatedOrderNo(null);
    setSubmittedId(null);
    setRejected(false);
  }

  // Embedded in the inbox: open that EDI order straight away.
  useEffect(() => {
    if (embeddedEdiId != null) openEdi(embeddedEdiId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embeddedEdiId]);

  /** A Shoprite EDI order from the inbox: loaded as the document (like a
   *  PDF that was read), with the customer that carries its store code.
   *  Then the same store check + validation as a PDF. */
  async function openEdi(id: number) {
    setBusy("reading");
    setErrorMsg(null);
    setResult(null);
    setStorePrompt(null);
    try {
      const d = await api.getEdiOrder(id);
      setEdi(d);
      setFile(null);
      setDoc(d.document);
      setOverrides({});
      const od = d.document.order_date ?? today();
      const dd = d.document.delivery_from ?? sessionDate ?? nextBusinessDay();
      setOrderDate(od);
      setDeliveryDate(dd);
      setDatesConfirmed(false);
      if (d.suggested_account) {
        const cust = await api.getCustomer(d.suggested_account);
        setCustomer(cust);
        await proceed(cust.account, d.document, dd);
      } else {
        // No single corporate customer carries the store code: the user
        // picks one (onSelectCustomer runs the checks).
        setCustomer(null);
        setBusy(null);
      }
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not open the Shoprite order"));
      setBusy(null);
    }
  }

  async function onRead() {
    if (!customer || !file) return;
    setBusy("reading");
    setErrorMsg(null);
    setResult(null);
    setEdi(null);
    try {
      const parsed = await api.parseImportPdf(file);
      setDoc(parsed);
      setOverrides({});
      // Dates come off the PO; the user confirms (or changes) them.
      const od = parsed.order_date ?? today();
      const dd = parsed.delivery_from ?? sessionDate ?? nextBusinessDay();
      setOrderDate(od);
      setDeliveryDate(dd);
      setDatesConfirmed(false);
      await proceed(customer.account, parsed, dd);
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not read the order"));
      setBusy(null);
    }
  }

  function onDeliveryDateChange(iso: string) {
    setDeliveryDate(iso);
    setDatesConfirmed(false);
    // Prices / deals are resolved as of the delivery date — re-check.
    if (iso && customer && doc) validate(customer.account, doc, iso);
  }

  // "Already on the order" cue (same as Order Entry): the line flashes blue
  // and scrolls into view. flash.key remounts the row so the animation
  // restarts on repeat picks.
  // The row also shows `message` in a small box until it's dismissed or
  // 5 s pass (the blue flash itself fades in 2 s).
  const [flash, setFlash] = useState<{ line: number; key: number; message: string } | null>(null);
  const flashSeq = useRef(0);
  function flashLine(lineNo: number, message: string) {
    const key = ++flashSeq.current;
    setOnlyProblems(false);
    setFlash({ line: lineNo, key, message });
    requestAnimationFrame(() =>
      document
        .getElementById(`import-line-${lineNo}`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
    setTimeout(() => setFlash((f) => (f?.key === key ? null : f)), 5000);
  }

  // Embedded, opened from a problem line in the inbox: once the order is
  // checked the first time, scroll to that line and flash it (no message,
  // and the "only lines needing attention" filter stays on).
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusLine == null || !result || focusedRef.current) return;
    focusedRef.current = true;
    const key = ++flashSeq.current;
    setFlash({ line: focusLine, key, message: "" });
    requestAnimationFrame(() =>
      document
        .getElementById(`import-line-${focusLine}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );
    setTimeout(() => setFlash((f) => (f?.key === key ? null : f)), 3000);
  }, [focusLine, result]);

  async function mapLine(line: ImportLineResult, item: InventoryItem) {
    if (!customer || !doc) return;
    // Picked the item it's already on — nothing to save.
    if (line.stock_code && line.stock_code === item.code) {
      setEditingLine(null);
      return;
    }
    // Another line is already on this stock item: each of the customer's
    // items maps to its own stock item. Same cue as Order Entry — flash the
    // existing line instead of saving. (The server refuses it too.)
    const dup = result?.lines.find(
      (o) => o.line_no !== line.line_no && !o.excluded && o.stock_code === item.code,
    );
    if (dup) {
      setEditingLine(null);
      flashLine(dup.line_no, `${item.code} is already on this line. Choose a different item for line ${line.line_no}.`);
      return;
    }
    setPendingMap((m) => ({ ...m, [line.line_no]: item }));
    setBusy("checking");
    setEditingLine(null);
    try {
      await api.saveImportMapping({
        customer_account: customer.account,
        supplier_code: line.supplier_code,
        item_code: line.item_code,
        description: line.description,
        stock_code: item.code,
      });
      await validate(customer.account, doc, deliveryDate);
      // EDI: the other open orders with this article get checked again, so
      // the inbox stops listing it as a problem there (in the background).
      if (isEdi && line.item_code) {
        api.recheckEdiOrders({ item_code: line.item_code }).catch(() => undefined);
      }
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not save the mapping"));
      setBusy(null);
    } finally {
      setPendingMap((m) => {
        const next = { ...m };
        delete next[line.line_no];
        return next;
      });
    }
  }

  async function removeMapping(line: ImportLineResult) {
    if (!customer || !doc || line.mapping_id == null) return;
    const theirs = line.supplier_code
      || (isDescriptionKey(line.item_code) ? `"${line.description}"` : line.item_code);
    const ok = await confirmDialog({
      title: "Remove This Mapping?",
      message: (
        <>
          <div className="font-mono text-sm my-1">
            {theirs} → {line.stock_code}
          </div>
          <div className="text-sm text-gray-600">{line.description}</div>
          <div className="text-sm mt-2">
            Their code stops matching our item on every PO from this group. You can map it again from this line.
          </div>
        </>
      ),
      confirmLabel: "Remove mapping",
      tone: "danger",
    });
    if (!ok) return;
    setBusy("checking");
    try {
      await api.deleteImportMapping(line.mapping_id);
      await validate(customer.account, doc, deliveryDate);
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not remove the mapping"));
      setBusy(null);
    }
  }

  /** Supervisor sets (or clears, price = null) the price on a line. */
  function setLinePrice(line: ImportLineResult, price: number | null) {
    if (!customer || !doc) return;
    const next = { ...overridesRef.current };
    if (price == null) delete next[line.line_no];
    else next[line.line_no] = price;
    setOverrides(next);
    // The re-check returns the line with the price applied (and redraws).
    validate(customer.account, doc, deliveryDate);
  }

  /** Supervisor takes a line with a price problem off the order (or puts
   *  it back): a fourth choice next to PO / ours / typed price. */
  function setLineRemoved(line: ImportLineResult, removed: boolean) {
    if (!customer || !doc) return;
    const rest = removedRef.current.filter((n) => n !== line.line_no);
    removedRef.current = removed ? [...rest, line.line_no] : rest;
    validate(customer.account, doc, deliveryDate);
  }

  /** Brings a 0-crate line in as one crate of ours / off-pack
   *  (choice = null clears it). */
  function setPackDecision(line: ImportLineResult, choice: ImportPackDecision | null) {
    if (!customer || !doc) return;
    const next = { ...packDecisionsRef.current };
    if (choice == null) delete next[line.line_no];
    else next[line.line_no] = choice;
    packDecisionsRef.current = next;
    validate(customer.account, doc, deliveryDate);
  }

  function requestBody() {
    return {
      customer_account: customer!.account,
      document: doc!,
      order_date: orderDate,
      due_date: orderDate,
      invoice_date: deliveryDate,
      delivery_date: deliveryDate,
      dates_confirmed: datesConfirmed,
      description: description.trim() || "Sales Order",
      price_overrides: overridesRef.current,
      pack_decisions: packDecisionsRef.current,
      removed_lines: removedRef.current,
      review_id: reviewId,
    };
  }

  async function onSubmitReview() {
    if (!customer || !doc || !result) return;
    setBusy("creating");
    try {
      const r = await api.submitImportReview({ ...requestBody(), note: submitNote.trim() || null });
      setSubmitOpen(false);
      setSubmittedId(r.id);
      notifyReviewsChanged();
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not submit the order for review"));
      validate(customer.account, doc, deliveryDate);
    } finally {
      setBusy(null);
    }
  }

  async function onReject() {
    if (reviewId == null || !rejectNote.trim()) return;
    setBusy("creating");
    try {
      await api.rejectImportReview(reviewId, rejectNote.trim());
      setRejectOpen(false);
      setRejected(true);
      notifyReviewsChanged();
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not reject the order"));
    } finally {
      setBusy(null);
    }
  }

  /** The source document. A Shoprite EDI order opens as our PO PDF, or
   *  (as = "json") as the JSON Shoprite sent. */
  async function viewPo(id: number | null | undefined, as?: "json") {
    if (!id) return;
    try {
      await api.openImportDocument(id, as);
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not open the source document"));
    }
  }

  async function onCreate() {
    if (!customer || !doc || !result) return;
    setBusy("creating");
    setErrorMsg(null);
    try {
      const res = await api.createImportedOrder(requestBody());
      setCreatedOrderNo(res.order_no);
      if (reviewId != null) notifyReviewsChanged();
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Failed to create the sales order"));
      // Something changed underneath (price, duplicate) — show it.
      validate(customer.account, doc, deliveryDate);
    } finally {
      setBusy(null);
    }
  }

  /** After create / submit / reject: embedded -> back to the inbox row's
   *  parent; the EDI screen -> back to its inbox; a PDF -> Sales Orders. */
  function finish() {
    setCreatedOrderNo(null);
    window.dispatchEvent(new CustomEvent("orders:mutated"));
    // The order's stored check is out of date now (in review / created).
    if (edi) api.recheckEdiOrders({ ids: [edi.order.id] }).catch(() => undefined);
    if (embedded) onEmbeddedDone?.();
    else if (isEdi && !reviewMode) cancelImport();
    else onBack();
  }

  const blocking = result?.issues.filter((i) => i.blocking) ?? [];
  const warnings = result?.issues.filter((i) => !i.blocking) ?? [];
  const needsAttention = (l: ImportLineResult) =>
    l.status !== "OK" && l.status !== "EXCLUDED" && l.status !== "REMOVED";
  const problemLines = result?.lines.filter(needsAttention) ?? [];
  const shownLines = (result?.lines ?? []).filter((l) => !onlyProblems || needsAttention(l));
  const priceDiffLines = result?.lines.filter((l) => l.price_differs && !l.excluded) ?? [];
  const canCreate = !!result?.can_create && datesConfirmed && !busy;
  const reviewMode = reviewId != null;
  const reviewOpen = reviewMode && review?.status === "PENDING";
  const reviewLines =
    result?.lines.filter(
      (l) => (l.needs_review && l.price_override == null) || l.status === "PACK_MISMATCH",
    ) ?? [];
  // Supervisor: set prices / decide pack sizes (own import, or an open review).
  // Anyone picks the pack on a line less than one crate of ours (not in a
  // closed review).
  const canDecide = !reviewMode || reviewOpen;
  // Agent: the only problem is price lines -> hand it to a supervisor.
  const canSubmit =
    !reviewMode && !!result?.can_submit_review && datesConfirmed && !busy;
  const poDocId = doc?.document_id ?? review?.document_id ?? null;
  // A Shoprite EDI order (also when it comes back as a price review).
  const isEdiDoc = doc?.format_name === "SHOPRITE_EDI";
  // EDI screen with no order open: only the inbox is shown.
  const inboxOnly = isEdi && !reviewMode && !doc;

  return (
    <div className={embedded ? "edi-embedded" : "screen"}>
      {embedded ? (
        // Compact bar instead of the screen header (inside an inbox row).
        <div className="flex items-center gap-2 flex-wrap px-1 pb-1 text-xs text-gray-600">
          {busy === "reading" && <span>Opening the order…</span>}
          {customer && <span>Checked for <strong>{customer.account}</strong> — {customer.name}</span>}
          {edi?.order.document_id && (
            <span className="ml-auto flex gap-1">
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => viewPo(edi.order.document_id)}
                title="Our PO PDF of the order Shoprite sent"
              >
                <FileText /> Order PDF
              </button>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => viewPo(edi.order.document_id, "json")}
                title="The order exactly as Shoprite sent it"
              >
                <FileText /> Shoprite JSON
              </button>
            </span>
          )}
          {result && (
            <button
              className={`btn btn-secondary btn-sm ${edi?.order.document_id ? "" : "ml-auto"}`}
              disabled={!!busy || !customer || !doc}
              onClick={() => customer && doc && validate(customer.account, doc, deliveryDate)}
              title="Run all the checks again (e.g. after a price was fixed in Evolution)"
            >
              <RefreshCw /> {busy === "checking" ? "Checking…" : "Re-check"}
            </button>
          )}
        </div>
      ) : (
      <div className="screen-header">
        <div className="screen-header-title">
          {/* One step back: an open order (EDI or a read PDF) goes back to
              the import start / Shoprite inbox; from there, to Sales Orders. */}
          <button
            className="btn btn-ghost"
            disabled={busy === "creating"}
            onClick={!reviewMode && doc && !createdOrderNo ? cancelImport : onBack}
            title={
              !reviewMode && doc && !createdOrderNo
                ? isEdi ? "Back to the EDI inbox" : "Back to the start of the import"
                : "Back to Sales Orders"
            }
          >
            ← Back
          </button>
          <h1>
            {reviewMode ? `Price review #${reviewId}` : isEdi ? "EDI Orders" : "Import Order"}
          </h1>
        </div>
        {result && (
          <div className="screen-header-actions">
            {/* An open EDI order has Order PDF / Shoprite JSON in its own
                panel (Documents), so they aren't repeated up here. */}
            {poDocId && !edi && (
              <button
                className={SOURCE_DOC_BTN}
                onClick={() => viewPo(poDocId)}
                title={isEdiDoc ? "Our PO PDF of the order Shoprite sent" : "The purchase order as uploaded"}
              >
                <FileText className="w-3.5 h-3.5" /> {isEdiDoc ? "Order PDF" : "Source Document"}
              </button>
            )}
            {poDocId && isEdiDoc && !edi && (
              <button
                className="btn btn-secondary"
                onClick={() => viewPo(poDocId, "json")}
                title="The order exactly as Shoprite sent it (JSON)"
              >
                <FileText className="w-4 h-4" /> Shoprite JSON
              </button>
            )}
            <button
              className="btn btn-secondary"
              disabled={!!busy || !customer || !doc}
              onClick={() => customer && doc && validate(customer.account, doc, deliveryDate)}
              title="Run all the checks again (e.g. after a price was fixed in Evolution)"
            >
              <RefreshCw className="w-4 h-4" />
              {busy === "checking" ? "Checking…" : "Re-check"}
            </button>
          </div>
        )}
      </div>
      )}

      {/* Embedded with no customer (none, or several, carry the store code):
          the same choice as the EDI order panel, compact. */}
      {embedded && edi && !customer && busy !== "reading" && (
        <section className="panel p-2 text-sm flex items-center gap-2 flex-wrap">
          <span className="text-amber-700">
            Choose the customer for store {edi.order.store_code} {edi.order.store_name}:
          </span>
          {edi.store_customers.filter((c) => c.corporate).map((c) => (
            <button
              key={c.account}
              className="btn btn-secondary btn-sm"
              disabled={!!busy}
              onClick={() => onSelectCustomer(c.account)}
            >
              {c.account} — {c.name}
            </button>
          ))}
          <div className="w-72">
            <CustomerPicker value="" onSelect={onSelectCustomer} corporateOnly />
          </div>
        </section>
      )}

      {/* Step 1: customer + file (review mode: who submitted it and why).
          Shoprite EDI screen: shown once an order is opened from the inbox. */}
      {!inboxOnly && !embedded && (
      <div className="two-col">
        <div className="two-col-stack">
          <section className="panel">
            <header className="panel-header">Customer</header>
            <div className="customer-row">
              <label>Customer</label>
              {reviewMode ? (
                <div className="text-sm py-1">
                  {customer ? `${customer.account} — ${customer.name}` : "…"}
                </div>
              ) : (
                <CustomerPicker
                  value={customer ? `${customer.account} — ${customer.name}` : ""}
                  onSelect={onSelectCustomer}
                  corporateOnly
                />
              )}
            </div>
            {customer && (
              <CreditStatus customer={customer} currentOrderIncl={result?.totals.order_incl ?? 0} />
            )}
          </section>
        </div>
        <div className="two-col-stack">
          {reviewMode ? (
            <section className="panel">
              <header className="panel-header">Submitted for review</header>
              <div className="grid-2 p-3 text-sm">
                <label>Status</label>
                <div className="font-semibold">
                  {review?.status ?? "…"}
                  {review?.order_num && ` — order ${review.order_num}`}
                </div>
                <label>By</label>
                <div>
                  {review?.submitted_by}
                  {review?.submitted_at && ` · ${review.submitted_at.slice(0, 16).replace("T", " ")}`}
                </div>
                <label>Agent's note</label>
                <div className="whitespace-pre-wrap">{review?.submit_note || "—"}</div>
                {review?.review_note && (
                  <>
                    <label>Supervisor</label>
                    <div className="whitespace-pre-wrap">
                      {review.reviewed_by}: {review.review_note}
                    </div>
                  </>
                )}
              </div>
            </section>
          ) : edi ? (
          <section className="panel">
            <header className="panel-header flex items-center gap-2">
              <span>Shoprite EDI Order</span>
              <button
                className="btn btn-ghost text-xs ml-auto"
                disabled={!!busy}
                onClick={cancelImport}
                title="Back to the Shoprite EDI inbox"
              >
                <X className="w-3.5 h-3.5" /> Close
              </button>
            </header>
            <div className="grid-2 p-3 text-sm">
              <label>Order no.</label>
              <div className="font-mono">{edi.order.order_number}</div>
              <label>Store</label>
              <div>
                <span className="font-mono">{edi.order.store_code}</span> {edi.order.store_name}
              </div>
              <label>Lines / total</label>
              <div>
                {edi.order.lines} lines ·{" "}
                {edi.order.total_incl != null ? fmtCurrency(edi.order.total_incl) : "—"} incl
                {edi.order.order_type && ` · ${edi.order.order_type}`}
              </div>
              <label>Documents</label>
              <div className="flex gap-1 flex-wrap">
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!edi.order.document_id}
                  onClick={() => viewPo(edi.order.document_id)}
                  title="Our PO PDF of the order Shoprite sent"
                >
                  <FileText /> Order PDF
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!edi.order.document_id}
                  onClick={() => viewPo(edi.order.document_id, "json")}
                  title="The order exactly as Shoprite sent it"
                >
                  <FileText /> Shoprite JSON
                </button>
              </div>
              {!customer && (
                <>
                  <label>Customer</label>
                  <div className="flex flex-col gap-1">
                    {edi.store_customers.length === 0 ? (
                      <span className="text-amber-700">
                        No customer in Evolution has store code {edi.order.store_code}: choose the
                        customer above.
                      </span>
                    ) : (
                      <>
                        <span className="text-amber-700">Choose the customer for this store:</span>
                        {edi.store_customers.map((c) => (
                          <button
                            key={c.account}
                            className="btn btn-secondary text-xs justify-start"
                            disabled={!c.corporate || !!busy}
                            title={c.corporate ? undefined : "Not a corporate customer: orders can't be imported for it"}
                            onClick={() => onSelectCustomer(c.account)}
                          >
                            {c.account} — {c.name}
                            {!c.corporate && " (not corporate)"}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </section>
          ) : (
          <section className="panel">
            <header className="panel-header">Purchase order (PDF)</header>
            <div className="p-3 flex items-center gap-2 flex-wrap">
              <input
                ref={fileRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setDoc(null);
                  setResult(null);
                  setEdi(null);
                }}
              />
              {/* The customer comes first (2026-12-02): the PO is read and
                  checked for that customer. */}
              <button
                className="btn btn-secondary"
                disabled={!customer}
                title={!customer ? "Choose the customer first" : undefined}
                onClick={() => fileRef.current?.click()}
              >
                <FileUp className="w-4 h-4" />
                {file ? "Change file" : "Choose file"}
              </button>
              <span className={`text-xs truncate max-w-xs ${customer ? "text-gray-700" : "text-amber-700"}`}>
                {!customer ? "Choose the customer first" : file?.name ?? "No file chosen"}
              </span>
              <button
                className="btn btn-primary ml-auto"
                disabled={!customer || !file || !!busy}
                onClick={onRead}
                title={!customer ? "Choose the customer first" : !file ? "Choose the PDF" : ""}
              >
                {busy === "reading" ? "Reading…" : "Read order"}
              </button>
            </div>
          </section>
          )}
        </div>
      </div>
      )}

      {/* Shoprite EDI Orders screen: the inbox is the way in (no PDF).
          Hidden (not unmounted, so the search stays) while an order is open. */}
      {isEdi && !reviewMode && !embedded && (
        <EdiInbox
          onOpen={openEdi}
          busy={!!busy}
          hidden={!!doc}
          renderFix={(id, done, line) => (
            <OrderImportScreen
              source="edi" embeddedEdiId={id} focusLine={line ?? null}
              onEmbeddedDone={done} onBack={done}
            />
          )}
        />
      )}

      {result && doc && (
        <>
          {/* Step 2: header checks + dates (embedded: dates only) */}
          <div className={embedded ? "" : "two-col"}>
            {!embedded && (
            <div className="two-col-stack">
              <section className="panel">
                <header className="panel-header">Order details</header>
                <div className="grid-2 p-3 text-sm">
                  <label>Retailer</label>
                  <div>{doc.retailer}</div>
                  <label>External order no.</label>
                  {!doc.order_no || doc.order_no_typed ? (
                    <PoNumberInput
                      value={doc.order_no}
                      disabled={!!busy || !!createdOrderNo || submittedId != null}
                      onChange={(v) => {
                        const next = { ...doc, order_no: v, order_no_typed: true };
                        setDoc(next);
                        if (customer) validate(customer.account, next, deliveryDate);
                      }}
                    />
                  ) : (
                    <div className="font-mono">{doc.order_no}</div>
                  )}
                  <label>Store</label>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono">{doc.store_code || "—"}</span>
                    {doc.store_name && <span className="text-gray-600">{doc.store_name}</span>}
                    <StoreBadge result={result} />
                  </div>
                  {result.store_check === "MISMATCH" && result.store_code_customers.length > 0 && (
                    <>
                      <label />
                      <div className="flex gap-1 flex-wrap">
                        {result.store_code_customers.map((c) => (
                          <button
                            key={c.account}
                            className="btn btn-secondary text-xs"
                            onClick={() => onSelectCustomer(c.account)}
                          >
                            Use {c.account} — {c.name}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <label>Delivery window</label>
                  <div>
                    {isoToDmy(doc.delivery_from)} – {isoToDmy(doc.delivery_to)}
                  </div>
                  <label>Prices checked as at</label>
                  <div>
                    {isoToDmy(result.price_date)} · warehouse {result.warehouse_code ?? "—"}
                  </div>
                </div>
              </section>
            </div>
            )}
            <div className="two-col-stack">
              <section className="panel">
                <header className="panel-header">Dates</header>
                <div className="grid-2 p-3 text-sm">
                  <label>Order date</label>
                  <DateInput
                    value={orderDate}
                    onChange={(iso) => { setOrderDate(iso); setDatesConfirmed(false); }}
                  />
                  <label>Delivery date</label>
                  <DateInput value={deliveryDate} onChange={onDeliveryDateChange} />
                  <label />
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={datesConfirmed}
                      onChange={(e) => setDatesConfirmed(e.target.checked)}
                    />
                    I've checked the dates
                  </label>
                </div>
              </section>
            </div>
          </div>

          {(blocking.length > 0 || warnings.length > 0) && (
            <section className="panel">
              <div className="p-3 space-y-1">
                {blocking.map((i, k) => (
                  <div key={`b${k}`} className="flex gap-2 text-sm text-red-700">
                    <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    {i.message}
                  </div>
                ))}
                {warnings.map((i, k) => (
                  <div key={`w${k}`} className="flex gap-2 text-sm text-amber-700">
                    <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    {i.message}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Step 3: lines */}
          <section className="panel">
            <header className="panel-header flex items-center">
              <span>
                Lines ({result.lines.length}
                {problemLines.length > 0 && `, ${problemLines.length} need attention`}
                {priceDiffLines.length > 0 &&
                  `, ${priceDiffLines.length} with a PO price different from ours`}
                {reviewLines.length > 0 && `, ${reviewLines.length} need a supervisor`})
              </span>
              <label className="ml-auto flex items-center gap-1 text-xs font-normal">
                <input
                  type="checkbox"
                  checked={onlyProblems}
                  onChange={(e) => setOnlyProblems(e.target.checked)}
                />
                Only lines needing attention
              </label>
            </header>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-gray-100">
                  {/* Headers on one line each (2026-12-10): the table scrolls
                      sideways rather than stacking the words. */}
                  <tr className="text-gray-700 border-b border-gray-300 whitespace-nowrap">
                    <th className="text-left px-2 py-1.5 font-semibold">#</th>
                    <th className="text-left px-2 py-1.5 font-semibold">Their Code / Item</th>
                    <th className="text-left px-2 py-1.5 font-semibold">Their Description</th>
                    <th className="text-left px-2 py-1.5 font-semibold w-72">Our Item</th>
                    <th className="text-right px-2 py-1.5 font-semibold">Qty</th>
                    <th className="text-right px-2 py-1.5 font-semibold">Order Price Incl</th>
                    <th className="text-right px-2 py-1.5 font-semibold">Evolution Incl</th>
                    <th className="text-left px-2 py-1.5 font-semibold">Charge Incl</th>
                    <th className="text-right px-2 py-1.5 font-semibold">Order Line Incl</th>
                    <th className="text-right px-2 py-1.5 font-semibold">Our Line Incl</th>
                    <th className="text-left px-2 py-1.5 font-semibold whitespace-nowrap">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {shownLines.map((l) => {
                    const pending = pendingMap[l.line_no];
                    const showPicker =
                      !pending &&
                      (editingLine === l.line_no ||
                        (l.status === "UNMATCHED" && editingLine === null));
                    return (
                      <tr
                        key={flash?.line === l.line_no ? `flash-${flash.key}` : l.line_no}
                        id={`import-line-${l.line_no}`}
                        className={`border-b border-gray-200 align-top ${
                          flash?.line === l.line_no ? "row-flash-blue " : ""
                        }${
                          l.excluded
                            ? "bg-gray-50 text-gray-400"
                            : l.status !== "OK"
                            ? "bg-red-50"
                            : l.price_differs
                            ? "bg-amber-50"
                            : ""
                        }`}
                      >
                        <td className="px-2 py-1.5 text-gray-500">{l.line_no}</td>
                        <td className="px-2 py-1.5 font-mono">
                          <div>{l.supplier_code || "—"}</div>
                          {isDescriptionKey(l.item_code) ? (
                            <div
                              className="font-sans text-[11px] text-gray-500"
                              title="No code on the order: matched on its description and size"
                            >
                              by description
                            </div>
                          ) : (
                            <div className="text-gray-500">{l.item_code}</div>
                          )}
                          {/* OK Foods: the barcode IS their item code; show it once. */}
                          {l.barcode && l.barcode !== l.item_code && (
                            <div className="text-gray-400" title="Barcode">{l.barcode}</div>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-gray-800 min-w-[11rem]">
                          {/* One line so long names don't stretch the row; the full
                              text is on hover (2026-12-08, one line 2026-12-10). */}
                          <div className="max-w-[18rem] truncate" title={l.description}>{l.description}</div>
                        </td>
                        <td className="px-2 py-1.5">
                          {pending ? (
                            <div className="text-gray-700">
                              <span className="font-mono font-semibold">{pending.code}</span>{" "}
                              {pending.description}
                              <span className="ml-1 text-[10px] text-gray-500">saving…</span>
                            </div>
                          ) : showPicker ? (
                            <div className="flex items-center gap-1">
                              <div className="flex-1">
                                <ItemPicker
                                  value={editingLine === l.line_no ? l.stock_code ?? "" : ""}
                                  onSelect={(item) => mapLine(l, item)}
                                  // "Change" / "Choose item": ready to type at once;
                                  // Escape or clicking away cancels.
                                  autoFocus={editingLine === l.line_no}
                                  onCancel={
                                    editingLine === l.line_no
                                      ? () => setEditingLine(null)
                                      : undefined
                                  }
                                />
                              </div>
                              {editingLine === l.line_no && (
                                <button
                                  className="text-gray-500 hover:text-gray-800"
                                  onClick={() => setEditingLine(null)}
                                  title="Cancel"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ) : l.stock_code ? (
                            <div className="flex items-start gap-1">
                              <div className="flex-1">
                                {/* Two lines at most, like Their Description (2026-12-08);
                                    the "mapped" tag sits after the code so a long name
                                    can't push it out of view. */}
                                <div
                                  className="line-clamp-2"
                                  title={`${l.stock_code} ${l.stock_description ?? ""}`.trim()}
                                >
                                  <span className="font-mono font-semibold">{l.stock_code}</span>
                                  {l.match_source === "MAPPING" && (
                                    <span
                                      className="ml-1 inline-flex items-center gap-0.5 rounded bg-blue-100 text-blue-700 px-1 text-[10px]"
                                      title="Matched through a saved mapping"
                                    >
                                      <Link2 className="w-3 h-3" /> mapped
                                    </span>
                                  )}{" "}
                                  {l.stock_description}
                                </div>
                                {flash?.line === l.line_no && flash.message && (
                                  <div className="relative mt-1.5 inline-flex items-start gap-1.5 rounded border border-blue-300 bg-white px-2 py-1 text-[11px] text-blue-900 shadow-md">
                                    <span className="absolute -top-1 left-3 h-2 w-2 rotate-45 border-l border-t border-blue-300 bg-white" />
                                    <span>{flash.message}</span>
                                    <button
                                      className="text-blue-400 hover:text-blue-800"
                                      onClick={() => setFlash(null)}
                                      title="Dismiss"
                                    >
                                      <X className="w-3 h-3" />
                                    </button>
                                  </div>
                                )}
                              </div>
                              <button
                                className="text-blue-700 hover:underline whitespace-nowrap"
                                onClick={() => setEditingLine(l.line_no)}
                                disabled={!!busy}
                                title="Map this line to a different stock item"
                              >
                                Change
                              </button>
                              {l.mapping_id != null && (
                                <button
                                  className="text-gray-500 hover:text-red-700"
                                  onClick={() => removeMapping(l)}
                                  disabled={!!busy}
                                  title="Remove the saved mapping"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ) : (
                            <button
                              className="text-blue-700 hover:underline"
                              onClick={() => setEditingLine(l.line_no)}
                            >
                              Choose item
                            </button>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          <QtyPackCell
                            line={l}
                            canDecide={canDecide}
                            disabled={!!busy}
                            onDecide={setPackDecision}
                          />
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          {/* Unit prices show up to 5 decimals (utils/price.ts): line-total
                              layouts (Pick n Pay) can give a fraction of a cent. */}
                          {l.doc_unit_incl === 0 && l.doc_unit_excl > 0 ? (
                            <span className="text-gray-500" title="The PO prints excl only: incl is worked out once the item is chosen">—</span>
                          ) : (
                            fmtPrice(l.doc_unit_incl)
                          )}
                          {l.doc_unit_excl > 0 && (
                            <div className="text-gray-500">{fmtPrice(l.doc_unit_excl)} ex</div>
                          )}
                        </td>
                        <td
                          className={`px-2 py-1.5 text-right ${
                            l.status === "PRICE_MISMATCH" ? "text-red-700 font-semibold" : ""
                          }`}
                        >
                          <span className="inline-flex items-center justify-end gap-1">
                            {l.scheduled_change_id && l.scheduled_from && (
                              <ScheduledPriceFlag
                                compact
                                line={{ scheduled_change_id: l.scheduled_change_id, scheduled_from: l.scheduled_from, price_source: "Price List" } as LineRow}
                              />
                            )}
                            {l.evo_unit_incl != null ? fmtPrice(l.evo_unit_incl) : "—"}
                          </span>
                          {l.evo_unit_excl != null && (
                            <div className="text-gray-500 font-normal">
                              {fmtPrice(l.evo_unit_excl)} ex
                            </div>
                          )}
                          {l.price_source &&
                            (dealKindOf(l.price_source) ? (
                              // A deal: the same green / pink chip as everywhere else (2026-12-07).
                              <span
                                className={`mt-0.5 inline-block whitespace-nowrap rounded border px-1 text-[10px] font-semibold leading-4 ${
                                  DEAL_STYLE[dealKindOf(l.price_source)!].chip
                                }`}
                                title={`Our price is the ${l.price_source.toLowerCase()} on the delivery date`}
                              >
                                {dealKindOf(l.price_source) === "GROUP" ? "Group deal" : "Cust deal"}
                              </span>
                            ) : (
                              <div className="text-gray-500 font-normal whitespace-nowrap">{l.price_source}</div>
                            ))}
                          {/* The Proposal Document behind this price: click for its PDFs. */}
                          {l.stock_code && propDocs[l.stock_code]?.length ? (
                            <div className="mt-0.5 font-normal">
                              <PropDocChips refs={propDocs[l.stock_code]} />
                            </div>
                          ) : null}
                          {l.price_list_broken ? (
                            <div
                              className="text-amber-700 font-semibold cursor-help"
                              title={`Price list error: stored incl ${fmtPrice(l.evo_list_incl ?? 0)} doesn't match excl + VAT. Evolution would charge the stored incl; this order charges the correct ${fmtPrice(l.evo_unit_incl ?? 0)}. You can still create the order — please ask for the price list to be fixed.`}
                            >
                              check price list (list {fmtPrice(l.evo_list_incl ?? 0)})
                            </div>
                          ) : (
                            l.evo_list_incl != null &&
                            l.evo_unit_incl != null &&
                            Math.abs(l.evo_list_incl - l.evo_unit_incl) >= 0.005 && (
                              <div
                                className="text-amber-700 font-normal"
                                title="The price list's stored incl doesn't match this line's VAT (e.g. a 0% VAT customer), so the order is charged excl + VAT instead."
                              >
                                list {fmtPrice(l.evo_list_incl)}
                              </div>
                            )
                          )}
                        </td>
                        <td className="px-2 py-1.5">
                          <ChargeCell
                            line={l}
                            canSetPrice={!!result.can_override_prices && (!reviewMode || reviewOpen)}
                            disabled={!!busy}
                            onSetPrice={setLinePrice}
                            onRemove={setLineRemoved}
                          />
                        </td>
                        <td className={`px-2 py-1.5 text-right ${l.excluded ? "line-through" : ""}`}>
                          {fmtNumber(l.doc_line_incl)}
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          {l.unit_incl != null ? fmtNumber(l.line_incl) : "—"}
                        </td>
                        <td className="px-2 py-1.5">
                          <LineStatusCell line={l} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Step 4: totals + create */}
          <section className="panel">
            <header className="panel-header">Totals</header>
            <div className="p-3">
              <table className="text-sm">
                <thead>
                  <tr className="text-gray-600">
                    <th />
                    <th className="text-right px-3 font-semibold">Qty</th>
                    <th className="text-right px-3 font-semibold">Excl</th>
                    <th className="text-right px-3 font-semibold">VAT</th>
                    <th className="text-right px-3 font-semibold">Incl</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="pr-3 text-gray-700">Purchase order</td>
                    <td className="text-right px-3">{fmtOpt(result.totals.doc_qty, fmtNumber)}</td>
                    <td className="text-right px-3">{fmtOpt(result.totals.doc_excl, fmtCurrency)}</td>
                    <td className="text-right px-3">{fmtOpt(result.totals.doc_vat, fmtCurrency)}</td>
                    <td
                      className="text-right px-3"
                      title={result.totals.doc_incl_from_lines
                        ? "The order prints excl only: its incl is each line's excl plus the item's VAT"
                        : undefined}
                    >
                      {fmtOpt(result.totals.doc_incl, fmtCurrency)}
                      {result.totals.doc_incl_from_lines && <span className="text-gray-400">*</span>}
                    </td>
                  </tr>
                  {result.totals.excluded_incl !== 0 && (
                    <tr className="text-gray-600">
                      <td className="pr-3">Less crates (not charged)</td>
                      <td className="text-right px-3">−{fmtQty(result.totals.excluded_qty)}</td>
                      <td />
                      <td />
                      <td className="text-right px-3">−{fmtCurrency(result.totals.excluded_incl)}</td>
                    </tr>
                  )}
                  {(result.totals.removed_incl ?? 0) !== 0 && (
                    <tr className="text-gray-600">
                      <td
                        className="pr-3"
                        title="Lines a supervisor removed because of their price: not on the order, so their PO amount comes off"
                      >
                        Less lines removed (price)
                      </td>
                      <td className="text-right px-3">−{fmtQty(result.totals.removed_qty ?? 0)}</td>
                      <td />
                      <td />
                      <td className="text-right px-3">−{fmtCurrency(result.totals.removed_incl ?? 0)}</td>
                    </tr>
                  )}
                  {(result.totals.pack_round_incl ?? 0) !== 0 && (
                    <tr className="text-gray-600">
                      <td
                        className="pr-3"
                        title="Their case size isn't ours: the units are rounded down to whole crates of ours"
                      >
                        Rounded down to our crates
                      </td>
                      <td className="text-right px-3">
                        {fmtNumber(result.lines.reduce(
                          (n, l) => n + (l.qty_before_pack != null ? l.qty - l.qty_before_pack : 0), 0,
                        ))}
                      </td>
                      <td />
                      <td />
                      <td className="text-right px-3">
                        {fmtCurrency(result.totals.pack_round_incl ?? 0)}
                      </td>
                    </tr>
                  )}
                  {result.totals.price_adjust_incl !== 0 && (
                    <tr className="text-gray-600">
                      <td className="pr-3">Lines not charged at the PO price</td>
                      <td />
                      <td />
                      <td />
                      <td className="text-right px-3">
                        {fmtCurrency(result.totals.price_adjust_incl)}
                      </td>
                    </tr>
                  )}
                  {result.totals.rounding_incl !== 0 && (
                    <tr className="text-gray-600">
                      <td
                        className="pr-3"
                        title="The PO's unit prices are fractions of a cent: we charge them rounded down to the cent, so never more than the PO"
                      >
                        Rounded down to the cent
                      </td>
                      <td />
                      <td />
                      <td />
                      <td className="text-right px-3">
                        {fmtCurrency(result.totals.rounding_incl)}
                      </td>
                    </tr>
                  )}
                  {result.totals.expected_incl != null &&
                    result.totals.expected_incl !== result.totals.doc_incl && (
                      <tr className="text-gray-800 border-t border-gray-200">
                        <td className="pr-3">Purchase order to match</td>
                        <td />
                        <td />
                        <td />
                        <td className="text-right px-3">
                          {fmtCurrency(result.totals.expected_incl)}
                        </td>
                      </tr>
                    )}
                  <tr>
                    <td className="pr-3 text-gray-700">Our order (charged prices)</td>
                    <td className="text-right px-3">{fmtQty(result.totals.order_qty)}</td>
                    <td className="text-right px-3">{fmtCurrency(result.totals.order_excl)}</td>
                    <td className="text-right px-3">{fmtCurrency(result.totals.order_tax)}</td>
                    <td className="text-right px-3">{fmtCurrency(result.totals.order_incl)}</td>
                  </tr>
                  <tr
                    className={`font-semibold ${
                      result.totals.agrees ? "text-green-700" : "text-red-700"
                    }`}
                  >
                    <td className="pr-3">Difference</td>
                    <td />
                    <td />
                    <td />
                    <td className="text-right px-3">
                      {fmtOpt(result.totals.difference_incl, fmtCurrency)}
                    </td>
                  </tr>
                </tbody>
              </table>
              <div className="text-xs text-gray-600 mt-1">
                Totals must agree within {fmtCurrency(result.totals.tolerance)} (cent rounding on
                VAT lines). Prices are checked per line to the cent.
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="customer-row p-3">
              <label>Description</label>
              <input
                className="input"
                value={description}
                maxLength={40}
                disabled={reviewMode && !reviewOpen}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </section>

          <div className="action-bar">
            <span className="text-sm mr-3">
              {reviewMode && !reviewOpen ? (
                <span className="text-gray-700">This review is {review?.status.toLowerCase()}.</span>
              ) : result.can_create ? (
                datesConfirmed ? (
                  <span className="text-green-700 flex items-center gap-1">
                    <CheckCircle2 className="w-4 h-4" /> All checks passed
                  </span>
                ) : (
                  <span className="text-amber-700">Confirm the dates to continue</span>
                )
              ) : result.can_submit_review && !reviewMode ? (
                <span className="text-amber-700">
                  {reviewLines.length} line{reviewLines.length === 1 ? "" : "s"} need a supervisor
                  (price or pack size) — {datesConfirmed ? "submit the order for review" : "confirm the dates, then submit for review"}
                </span>
              ) : reviewMode && reviewLines.length > 0 ? (
                <span className="text-amber-700">Set the price / fix the pack size on the highlighted lines</span>
              ) : (
                <span className="text-red-700">
                  Resolve the items above before the order can be created
                </span>
              )}
            </span>
            {reviewOpen && (
              <button
                className="btn btn-secondary btn-large mr-3"
                disabled={!!busy || !result.can_override_prices}
                onClick={() => setRejectOpen(true)}
                title={result.can_override_prices ? undefined : "Only a supervisor can reject"}
              >
                Reject
              </button>
            )}
            {/* Agents: an order with lines a supervisor must price goes for
                review, so the button is Submit for review even while other
                problems still block it (2026-12-10). Supervisors set those
                prices themselves and create. */}
            {!reviewMode && (result.can_submit_review || (
              !result.can_create && !result.can_override_prices && reviewLines.length > 0
            )) ? (
              <button
                className="btn btn-primary btn-large"
                disabled={!canSubmit}
                onClick={() => setSubmitOpen(true)}
                title={
                  result.can_submit_review
                    ? (datesConfirmed ? undefined : "Confirm the dates first")
                    : "Resolve the other problems above first (only the prices can go to a supervisor)"
                }
              >
                <Send className="w-4 h-4" /> Submit for review
              </button>
            ) : (
              (!reviewMode || reviewOpen) && (
                <button className="btn btn-primary btn-large" disabled={!canCreate} onClick={onCreate}>
                  {busy === "creating"
                    ? "Creating order…"
                    : reviewMode ? "Approve & create order" : "Create Order"}
                </button>
              )
            )}
          </div>
        </>
      )}

      {storePrompt && doc && (
        <div className="modal-backdrop">
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon modal-icon--err">
              <AlertTriangle className="w-7 h-7" />
            </div>
            <h2 className="modal-title">Wrong Customer for This Order</h2>
            <p className="modal-body">
              This order is for store <strong>{storePrompt.store_code}</strong>
              {doc.store_name ? ` (${doc.store_name})` : ""}, but{" "}
              <strong>{storePrompt.customer_account}</strong> — {storePrompt.customer_name} has
              store code <strong>{storePrompt.customer_store_code}</strong>.
              {storePrompt.store_code_customers.length === 0 &&
                ` No customer in Evolution has store code ${storePrompt.store_code}.`}
            </p>
            <div className="flex flex-col gap-2 items-stretch">
              {storePrompt.store_code_customers.map((c) => (
                <button
                  key={c.account}
                  className="btn btn-primary"
                  disabled={!!busy}
                  onClick={() => onSelectCustomer(c.account)}
                >
                  Switch to {c.account} — {c.name}
                </button>
              ))}
              <button
                className="btn btn-secondary"
                onClick={() => {
                  cancelImport();
                  if (embedded) onEmbeddedDone?.();   // close the row in the inbox
                }}
              >
                Cancel import
              </button>
            </div>
          </div>
        </div>
      )}

      {submitOpen && (
        <div className="modal-backdrop" {...backdropClose(() => setSubmitOpen(false))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">Submit for Review</h2>
            <p className="modal-body">
              A supervisor will check the {reviewLines.length} line
              {reviewLines.length === 1 ? "" : "s"} whose PO price differs from
              ours, fix them and create the order.
            </p>
            <textarea
              className="input w-full"
              rows={3}
              maxLength={500}
              placeholder="Note for the supervisor (optional)"
              value={submitNote}
              onChange={(e) => setSubmitNote(e.target.value)}
            />
            <div className="flex gap-2 justify-end mt-3">
              <button className="btn btn-secondary" onClick={() => setSubmitOpen(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={!!busy} onClick={onSubmitReview}>
                {busy ? "Submitting…" : "Submit"}
              </button>
            </div>
          </div>
        </div>
      )}

      {rejectOpen && (
        <div className="modal-backdrop" {...backdropClose(() => setRejectOpen(false))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">Reject This Order</h2>
            <p className="modal-body">The agent will see your reason. No order is created.</p>
            <textarea
              className="input w-full"
              rows={3}
              maxLength={500}
              placeholder="Reason (required)"
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
            />
            <div className="flex gap-2 justify-end mt-3">
              <button className="btn btn-secondary" onClick={() => setRejectOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                disabled={!!busy || !rejectNote.trim()}
                onClick={onReject}
              >
                Reject order
              </button>
            </div>
          </div>
        </div>
      )}

      {(submittedId != null || rejected) && (
        <div className="modal-backdrop" {...backdropClose(finish)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon">
              <CheckCircle2 className="w-7 h-7" />
            </div>
            <h2 className="modal-title">
              {rejected ? "Order rejected" : "Sent for review"}
            </h2>
            <p className="modal-body">
              {rejected
                ? `PO ${doc?.order_no} was rejected. The agent can see your reason.`
                : `PO ${doc?.order_no} is waiting for a supervisor (review #${submittedId}). ` +
                  "It is listed under Sales Orders → Price review."}
            </p>
            <button className="btn btn-primary" onClick={finish}>OK</button>
          </div>
        </div>
      )}

      {createdOrderNo && (
        <div className="modal-backdrop" {...backdropClose(finish)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon">
              <CheckCircle2 className="w-7 h-7" />
            </div>
            <h2 className="modal-title">Sales Order Created</h2>
            <p className="modal-body">
              Order {createdOrderNo} has been created in Evolution for PO {doc?.order_no}.
            </p>
            <button className="btn btn-primary" onClick={finish}>OK</button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="modal-backdrop" {...backdropClose(() => setErrorMsg(null))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon modal-icon--err">
              <AlertTriangle className="w-7 h-7" />
            </div>
            <h2 className="modal-title">Import Problem</h2>
            <p className="modal-body">{errorMsg}</p>
            <button className="btn btn-primary" onClick={() => setErrorMsg(null)}>OK</button>
          </div>
        </div>
      )}
    </div>
  );
}

function fmtOpt(v: number | null, fmt: (n: number) => string): string {
  return v == null ? "—" : fmt(v);
}

/**
 * What the line charges per unit (incl). Supervisors can set the price on a
 * line whose PO price differs from ours: PO, ours, or a typed price. A
 * price above the PO is allowed but marked as a claim risk.
 */
function ChargeCell({
  line,
  canSetPrice,
  disabled,
  onSetPrice,
  onRemove,
}: {
  line: ImportLineResult;
  canSetPrice: boolean;
  disabled: boolean;
  onSetPrice: (line: ImportLineResult, price: number | null) => void;
  /** Supervisor: take a line with a price problem off the order (or back). */
  onRemove: (line: ImportLineResult, removed: boolean) => void;
}) {
  // Text being typed in the "Set" box; null = not editing.
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  if (line.removed) {
    return (
      <div className="flex items-center justify-end gap-2">
        <span
          className="font-semibold text-gray-500"
          title="Removed from the order because of its price: not sent to Evolution, and its PO amount comes off the PO total"
        >
          Removed
        </span>
        {canSetPrice && (
          <button
            className="h-6 rounded border border-gray-300 bg-white px-2 text-xs text-gray-700 hover:border-blue-400 hover:bg-blue-50 disabled:opacity-50"
            disabled={disabled}
            onClick={() => onRemove(line, false)}
            title="Put the line back on the order"
          >
            Put back
          </button>
        )}
      </div>
    );
  }
  if (line.excluded) return <span className="text-gray-400">not charged</span>;
  const charged = line.unit_incl;
  const editable =
    canSetPrice &&
    line.evo_unit_incl != null &&
    (line.price_differs || line.needs_review || line.price_override != null);

  if (!editable) {
    return (
      <span className={line.needs_review ? "font-semibold text-red-700" : "font-semibold"}>
        {charged != null ? fmtNumber(charged) : "—"}
        {line.price_auto && (
          <span
            className="ml-1 text-[10px] font-normal text-gray-500"
            title="Our price, charged automatically: the PO is at most 5c above it"
          >
            (ours)
          </span>
        )}
      </span>
    );
  }

  const set = line.price_override != null;
  const poSel = set && line.price_choice === "PO";
  const oursSel = (set && line.price_choice === "EVOLUTION") || (!set && line.price_auto);
  const typedSel = set && line.price_choice === "OVERRIDE";

  const box = (selected: boolean) =>
    `h-6 w-16 rounded border text-xs leading-none transition-colors ${
      selected
        ? "border-blue-600 bg-blue-600 text-white font-semibold shadow-sm"
        : "border-gray-300 bg-white text-gray-700 hover:border-blue-400 hover:bg-blue-50"
    } disabled:opacity-50`;
  // Clicking the highlighted box again clears the choice.
  const pick = (selected: boolean, price: number) =>
    onSetPrice(line, selected && set ? null : price);

  const applyDraft = () => {
    if (draft == null) return;
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(null);
      return;
    }
    const v = Number(draft.replace(",", ".").trim());
    setDraft(null);
    if (draft.trim() === "") {
      if (typedSel) onSetPrice(line, null);
    } else if (Number.isFinite(v) && v > 0) {
      onSetPrice(line, price5(v));
    }
  };

  // Small caption above each box; the box holds only the price, centred.
  const caption = (text: string) => (
    <div className="mb-0.5 text-center text-[9px] font-semibold uppercase tracking-wide text-gray-500">
      {text}
    </div>
  );

  return (
    <div className="flex gap-1 justify-end">
      <div>
        {caption("PO")}
        <button
          className={`${box(poSel)} flex items-center justify-center`}
          disabled={disabled}
          onClick={() => pick(poSel, line.doc_unit_incl)}
          title={poSel ? "Charging the PO price (click to clear)" : "Charge the PO price"}
        >
          {fmtPrice(line.doc_unit_incl)}
        </button>
      </div>
      <div>
        {caption("Ours")}
        <button
          className={`${box(oursSel)} flex items-center justify-center`}
          disabled={disabled}
          onClick={() => pick(oursSel, line.evo_unit_incl!)}
          title={oursSel ? "Charging our price" : "Charge our Evolution price"}
        >
          {fmtPrice(line.evo_unit_incl!)}
        </button>
      </div>
      <div>
        {caption("Set")}
        <input
          className={`${box(typedSel && draft == null)} block text-center outline-none focus:border-blue-500 ${
            typedSel && draft == null ? "placeholder-blue-200" : "placeholder-gray-400"
          }`}
          title="Type a price (incl) and press Enter; empty it to clear"
          placeholder="—"
          inputMode="decimal"
          disabled={disabled}
          value={draft ?? (typedSel && charged != null ? String(price5(charged)) : "")}
          onFocus={(e) => {
            setDraft(typedSel && charged != null ? String(price5(charged)) : "");
            e.currentTarget.select();
          }}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              cancelled.current = true;
              e.currentTarget.blur();
            }
          }}
          onBlur={applyDraft}
        />
      </div>
      {/* Only lines that need review can be removed: ours above the PO, or
          the PO more than 5c above ours (the server decides and checks it). */}
      {line.removable && (
        <div>
          {caption("Line")}
          <button
            className="h-6 w-16 rounded border border-red-300 bg-white text-xs leading-none text-red-700 transition-colors hover:border-red-500 hover:bg-red-50 disabled:opacity-50"
            disabled={disabled}
            onClick={() => onRemove(line, true)}
            title="Remove this line from the order because of its price problem (claim risk or too big an undercharge). Its PO amount comes off the PO total."
          >
            Remove
          </button>
        </div>
      )}
    </div>
  );
}

/** The Status column: the chip(s) on one line so rows keep their height.
 *  When the line has reasons (issues / notes), the chips are a button with
 *  an (i) and a count; clicking opens a pop-up listing them (2026-12-08). */
export function LineStatusCell({ line: l }: { line: ImportLineResult }) {
  const chips = (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <StatusChip status={l.status} />
      {l.price_differs && l.status === "OK" && (
        <span className="inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold bg-amber-100 text-amber-800 border-amber-200">
          Price differs
        </span>
      )}
    </span>
  );
  const count = l.issues.length + l.notes.length;
  if (count === 0) return chips;
  return (
    <MenuPopover
      ariaLabel="Why this line has this status"
      triggerClass="inline-flex items-center gap-1 whitespace-nowrap rounded hover:opacity-80"
      width={420}
      fit
      trigger={
        <>
          {chips}
          <span className={`inline-flex items-center gap-0.5 text-[10px] font-semibold ${l.issues.length ? "text-red-700" : "text-gray-500"}`}>
            <Info className="w-3.5 h-3.5" />
            {count > 1 && count}
          </span>
        </>
      }
    >
      <div className="font-semibold text-gray-800 mb-1">Line {l.line_no}</div>
      <ul className="space-y-1">
        {l.issues.map((msg, k) => (
          <li key={k} className="text-red-700">• {msg}</li>
        ))}
        {l.notes.map((msg, k) => (
          <li key={`n${k}`} className="text-gray-600">• {msg}</li>
        ))}
      </ul>
    </MenuPopover>
  );
}

function StatusChip({ status }: { status: ImportLineStatus }) {
  const cls =
    status === "OK"
      ? "bg-green-100 text-green-800 border-green-200"
      : status === "EXCLUDED" || status === "REMOVED"
      ? "bg-gray-100 text-gray-600 border-gray-200"
      : "bg-red-100 text-red-800 border-red-200";
  return (
    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}>
      {STATUS_LABEL[status]}
    </span>
  );
}

function StoreBadge({ result }: { result: ImportValidation }) {
  if (result.store_check === "MATCH") {
    return (
      <span className="rounded bg-green-100 text-green-800 px-1.5 text-[10px] font-semibold">
        matches {result.customer_account}
      </span>
    );
  }
  if (result.store_check === "MISMATCH") {
    return (
      <span className="rounded bg-red-100 text-red-800 px-1.5 text-[10px] font-semibold">
        {result.customer_account} is {result.customer_store_code}
      </span>
    );
  }
  return (
    <span className="rounded bg-amber-100 text-amber-800 px-1.5 text-[10px] font-semibold">
      not verified
    </span>
  );
}
