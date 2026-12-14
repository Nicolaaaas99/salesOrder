import { useEffect, useMemo, useRef, useState } from "react";
import { WarehouseMismatchBanner } from "./WarehouseMismatchBanner";
import { dcMismatchMessage, useMoveLinesOnWarehouseSwitch } from "../utils/warehouse";
import { FileText } from "lucide-react";
import { api } from "../api/client";
import type {
  CustomerDetail,
  Warehouse,
  TaxType,
  SalesOrderCreate,
  SalesOrderDetail,
  SalesOrderSearchResult,
  OrderSource,
  DraftSummary,
  CustomerPrice,
} from "../api/types";
import { CustomerPicker } from "./CustomerPicker";
import { AddressPanel } from "./AddressPanel";
import { OrderInfoPanel } from "./OrderInfoPanel";
import { DocumentInfoPanel } from "./DocumentInfoPanel";
import { LineItemsGrid, inclUnitPrice, makeEmptyLine, orderTotals, type LineRow, type TaxMode } from "./LineItemsGrid";
import { TotalsPanel } from "./TotalsPanel";
import { Toast } from "./Toast";
import { NumberCell } from "./NumberCell";
import { SalesOrderSearchModal } from "./SalesOrderSearchModal";
import { CreditStatus } from "./CreditStatus";
import { useAuth } from "../context/AuthContext";
import { nextBusinessDay, today } from "../utils/date";
import { fmtCurrency, extractErrorMsg } from "../utils/format";
import { SOURCE_DOC_BTN } from "../utils/styles";
import { resolvedPriceSource } from "../utils/history";
import { useCustomerAutoRefresh } from "../utils/useCustomerAutoRefresh";
import { backdropClose } from "../utils/backdrop";
import {
  notifyDraftsChanged,
  repriceLines,
  restoreDate,
  saveDraftWithConfirm,
  type DraftHeader,
  type DraftPayload,
} from "../utils/drafts";

/** What an edited order would save: compared with the order as loaded, so
 *  "Update order" only works once something has changed (2026-12-02). */
function orderSig(h: {
  externalOrder: string; description: string; documentDiscount: number;
  invoiceDate: string; deliveryDate: string;
}, lines: LineRow[]): string {
  return JSON.stringify([
    h.externalOrder.trim(), h.description.trim(), Number(h.documentDiscount) || 0, h.invoiceDate, h.deliveryDate,
    lines
      .filter((l) => l.stock_code)
      .map((l) => [
        l.stock_code, Number(l.quantity) || 0, l.unit_price, l.unit_price_incl ?? null, l.warehouse_code ?? "",
        Number(l.discount_percent) || 0, (l.description ?? "").trim(), l.tax_type_id ?? null, l.project_code ?? "",
      ]),
  ]);
}

/** An order's saved date ("2026-12-04" / "2026-12-04T00:00:00") as a day. */
function orderDay(v: string | null | undefined): string | null {
  return v ? v.slice(0, 10) : null;
}

function fmtDay(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return `${d.getDate()} ${d.toLocaleDateString("en-ZA", { month: "short" })}`;
}

type EditingState = {
  order_no: string;
  mode: "edit" | "template";
  /** The imported PDF the order came from (Order Import), if any. */
  source_document_id?: number | null;
};

type LoadedOrder = {
  detail: SalesOrderDetail;
  customer: CustomerDetail;
};

type Props = {
  initialCustomer?: CustomerDetail | null;
  initialLines?: LineRow[] | null;
  initialLoadedOrder?: LoadedOrder | null;
  /** If set, lines are controlled by the parent — every edit fires onControlledLinesChange. */
  controlledLines?: LineRow[];
  onControlledLinesChange?: (lines: LineRow[]) => void;
  lockedCustomer?: boolean;
  hideOpenButton?: boolean;
  openSearchOnMount?: boolean;
  onClose?: () => void;
  onBack?: () => void;
  onPlaced?: () => void;
  /** Order Assistant only: ids of the suggestions shown for this customer.
   *  Sent with a NEW order so the backend records each suggestion's
   *  decision. Leave undefined everywhere else (plain sales order screen,
   *  edits) — nothing is recorded then. */
  suggestionIds?: number[];
  /** Which screen is hosting this form. Sent with every save so the audit
   *  + contact-log rows record where the order came from. SALES_ORDER_ENTRY
   *  also restricts the customer picker to corporate groups. */
  source: OrderSource;
  /** Reopened draft: its header (dates in the past fall back to the defaults). */
  initialHeader?: DraftHeader | null;
  /** The draft this form continues: re-saved in place, and deleted once the
   *  order is placed. */
  draftId?: number | null;
  onDraftSaved?: (draft: DraftSummary) => void;
  /** Reports the header as it changes (the Order Assistant saves drafts
   *  from its own panel too). */
  onHeaderChange?: (header: DraftHeader) => void;
  /** Extra state the host stores with a draft (Order Assistant: reviewed
   *  categories). */
  draftExtra?: () => Partial<DraftPayload>;
};


const initialLinesFor = (defaultTaxTypeId: number | null = null): LineRow[] =>
  [makeEmptyLine(defaultTaxTypeId)];

function detailToLines(detail: SalesOrderDetail, cust: CustomerDetail): LineRow[] {
  if (detail.lines.length === 0) {
    return initialLinesFor(cust.default_tax_type_id ?? null);
  }
  return detail.lines.map((l) => ({
    stock_code: l.stock_code,
    item_description: l.item_description,
    description: l.description || l.item_description,
    loaded_description: l.description || l.item_description,
    warehouse_code: l.warehouse_code,
    warehouse_codes: l.warehouse_codes ?? [],
    available: 0,
    quantity: l.quantity,
    uom: "",
    is_uom_item: false,
    is_whse_item: l.is_whse_item || !!l.warehouse_code,
    // Both prices come straight from Evolution via the DB (fUnitPriceExcl /
    // fUnitPriceIncl), so no re-derivation is needed on the frontend.
    unit_price: l.unit_price,
    unit_price_incl: l.unit_price_incl,
    // Loaded orders (edit or template) keep their saved price locked so the
    // rep can't override it in the grid.
    price_source: "Loaded Order",
    price_locked: true,
    tax_type_id: l.tax_type_id,
    discount_percent: l.discount_percent || 0,
    project_code: l.project_code || "",
    // Resolved after load (see effect in SalesOrderScreen); if the loaded qty
    // turns out to be non-pack-multiple once pack_size resolves, the effect
    // flips pack_override on so the chip + unlocked snapping behaviour both
    // match the saved intent.
    pack_size: 1,
    pack_override: false,
    // Loaded prices came from Evolution directly (not re-resolved via the
    // view) so we don't know the warehouse they were priced in. Treat as
    // non-fallback; the UI only flags fresh lookups.
    is_fallback_warehouse: false,
  }));
}

export function SalesOrderScreen({
  initialCustomer = null,
  initialLines = null,
  initialLoadedOrder = null,
  controlledLines,
  onControlledLinesChange,
  lockedCustomer = false,
  hideOpenButton = false,
  openSearchOnMount = false,
  onClose,
  onBack,
  onPlaced,
  suggestionIds,
  source,
  initialHeader = null,
  draftId = null,
  onDraftSaved,
  onHeaderChange,
  draftExtra,
}: Props) {
  const isControlled =
    controlledLines !== undefined && onControlledLinesChange !== undefined;

  const seedCustomer = initialLoadedOrder?.customer ?? initialCustomer;
  const seed = initialLoadedOrder?.detail ?? null;

  // Session date was picked at login and applies to the Invoice/Delivery date
  // of every new sales order placed in this session (typically the next day).
  // Order Date and Due Date default to today — those are "when was this placed"
  // fields, not "when does it ship". Falls back to next-business-day for safety
  // if SalesOrderScreen is somehow mounted outside the AuthProvider gate.
  const { sessionDate, forceExtOrderNum, defaultWarehouseCode, rights } = useAuth();
  const sessionDateDefault = sessionDate ?? nextBusinessDay();
  const todayDefault = today();

  const [customer, setCustomer] = useState<CustomerDetail | null>(seedCustomer);

  // Live-refresh credit limit / terms / overdue amounts from Evolution so a
  // rep who gets blocked (OVER LIMIT / OVER TERMS) and then has accounts
  // unblock the customer in Evolution sees the change without reselecting
  // (which would wipe the draft). Fires on focus, every 5s, and on demand
  // right before saving (see onPlaceOrder).
  const { refreshNow: refreshCustomer } = useCustomerAutoRefresh(
    customer?.account ?? null,
    setCustomer,
  );

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [taxTypes, setTaxTypes] = useState<TaxType[]>([]);

  // New orders: Order/Due default to today, Invoice/Delivery to the session
  // date. An order opened for EDITING keeps its own dates (2026-12-02 — they
  // used to reset to the session date, so saving could move the delivery).
  const editSeed = seed && !seed.is_archived ? seed : null;
  // The delivery date the edited order was loaded with. Delivering today or
  // earlier (trucks loaded): PRICES-ONLY edit, everything else locked; the
  // only change is Update Prices (2026-12-02).
  const [loadedDelivery, setLoadedDelivery] = useState<string | null>(orderDay(editSeed?.delivery_date));
  // The edited order as loaded (null: not editing an existing order).
  const [loadedSig, setLoadedSig] = useState<string | null>(() =>
    editSeed && initialLoadedOrder
      ? orderSig(
          {
            externalOrder: editSeed.external_order ?? "",
            description: editSeed.description || "Sales Order",
            documentDiscount: editSeed.discount_percent ?? 0,
            invoiceDate: orderDay(editSeed.invoice_date) ?? restoreDate(initialHeader?.invoiceDate, sessionDate ?? nextBusinessDay()),
            deliveryDate: orderDay(editSeed.delivery_date) ?? restoreDate(initialHeader?.deliveryDate, sessionDate ?? nextBusinessDay()),
          },
          detailToLines(initialLoadedOrder.detail, initialLoadedOrder.customer),
        )
      : null,
  );
  const [orderDate, setOrderDate] = useState(orderDay(editSeed?.order_date) ?? todayDefault);
  const [dueDate, setDueDate] = useState(orderDay(editSeed?.due_date) ?? todayDefault);
  const [invoiceDate, setInvoiceDate] = useState(
    orderDay(editSeed?.invoice_date) ?? restoreDate(initialHeader?.invoiceDate, sessionDateDefault),
  );
  const [deliveryDate, setDeliveryDate] = useState(
    orderDay(editSeed?.delivery_date) ?? restoreDate(initialHeader?.deliveryDate, sessionDateDefault),
  );
  const [externalOrder, setExternalOrder] = useState(
    seed?.external_order ?? initialHeader?.externalOrder ?? "",
  );
  const [documentDiscount, setDocumentDiscount] = useState(
    seed?.discount_percent ?? initialHeader?.documentDiscount ?? 0,
  );
  const [description, setDescription] = useState(
    seed?.description || initialHeader?.description || "Sales Order",
  );
  // The draft this form continues (null: not saved as a draft yet).
  const [currentDraftId, setCurrentDraftId] = useState<number | null>(draftId);
  useEffect(() => setCurrentDraftId(draftId), [draftId]);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  useEffect(() => {
    onHeaderChange?.({ externalOrder, description, documentDiscount, invoiceDate, deliveryDate });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalOrder, description, documentDiscount, invoiceDate, deliveryDate]);
  // SAVE basis: every new order (including one copied from an archived
  // template) is saved tax-INCLUSIVE, like Evolution's own users — the incl
  // unit price is what Evolution charges (qty x incl). Editing an existing
  // order keeps that order's own mode, so its totals don't shift by cents.
  const [saveMode, setSaveMode] = useState<TaxMode>(
    seed && !seed.is_archived ? seed.tax_mode : "Inclusive",
  );
  // DISPLAY toggle only (which price / line total the grid shows).
  const [taxMode, setTaxMode] = useState<TaxMode>(
    seed && !seed.is_archived ? seed.tax_mode : "Inclusive",
  );

  const defaultTaxTypeId = customer?.default_tax_type_id ?? null;

  const [internalLines, setInternalLines] = useState<LineRow[]>(() => {
    if (initialLoadedOrder) {
      return detailToLines(initialLoadedOrder.detail, initialLoadedOrder.customer);
    }
    if (initialLines && initialLines.length > 0) return initialLines;
    return initialLinesFor(seedCustomer?.default_tax_type_id ?? null);
  });
  const lines = isControlled ? (controlledLines as LineRow[]) : internalLines;
  // Mirror `lines` into a ref so controlled-mode functional updaters always
  // see the latest value, even when fired from stale async-callback closures
  // (e.g. an item picker's price fetch resolving after the next render —
  // without this, the resolve would reset `lines` to pre-pick state and the
  // just-picked line would vanish).
  const linesRef = useRef<LineRow[]>(lines);
  useEffect(() => {
    linesRef.current = lines;
  }, [lines]);

  const setLines = (updater: LineRow[] | ((prev: LineRow[]) => LineRow[])) => {
    if (isControlled) {
      const next =
        typeof updater === "function"
          ? (updater as (p: LineRow[]) => LineRow[])(linesRef.current)
          : updater;
      // Keep the ref in sync with what the parent will have after the next
      // render — rapid-fire updaters in the same tick must see each other.
      linesRef.current = next;
      onControlledLinesChange!(next);
    } else {
      // React handles functional-form staleness for us.
      setInternalLines(updater as any);
    }
  };
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<{ title: string; body: string } | null>(null);

  const [editing, setEditing] = useState<EditingState | null>(
    seed
      ? {
          order_no: seed.order_no,
          mode: seed.is_archived ? "template" : "edit",
          source_document_id: seed.source_document_id,
        }
      : null
  );
  // Supervisor switched warehouse while capturing a NEW order: move the
  // lines to the new warehouse and re-price them. A loaded order keeps its
  // saved lines; inside the Order Assistant's finalize sheet (controlled
  // lines) the Order Assistant does it.
  useMoveLinesOnWarehouseSwitch(lines, setLines, customer?.account, !isControlled && editing?.mode !== "edit", deliveryDate);
  // Set when a loaded order (edit or template) came back with no lines —
  // shown as a warning instead of a silently empty grid.
  const [loadedOrderEmpty, setLoadedOrderEmpty] = useState<string | null>(
    seed && seed.lines.length === 0 ? seed.order_no : null
  );
  const [searchOpen, setSearchOpen] = useState(openSearchOnMount);
  const [loadingOrder, setLoadingOrder] = useState(false);

  useEffect(() => {
    (async () => {
      const [w, tt] = await Promise.all([
        api.listWarehouses().catch(() => []),
        api.listTaxTypes().catch(() => []),
      ]);
      setWarehouses(w);
      setTaxTypes(tt);
    })();
  }, []);

  // Resolve pack sizes for any line whose pack_size hasn't been populated yet
  // (e.g. a line loaded from an existing SalesOrderDetail). Does NOT snap the
  // existing qty — only arms the input so future edits respect the constraint.
  useEffect(() => {
    const needed = Array.from(
      new Set(
        lines
          .filter((l) => l.stock_code && (!l.pack_size || l.pack_size === 1))
          .map((l) => l.stock_code),
      ),
    );
    if (needed.length === 0) return;
    let cancelled = false;
    api
      .getPackSizes(needed)
      .then((map) => {
        if (cancelled) return;
        setLines((prev) =>
          prev.map((l) => {
            const pack = map[l.stock_code];
            if (!pack || pack <= 1) return l;
            if (l.pack_size && l.pack_size !== 1) return l;
            const offPack = l.quantity > 0 && l.quantity % pack !== 0;
            return { ...l, pack_size: pack, pack_override: l.pack_override || offPack };
          }),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines.map((l) => l.stock_code).join("|")]);

  // Lines already on the order when the customer CHANGES were priced for
  // the previous customer — re-price them for the new one (2026-11-13).
  // Place order / Save draft wait until this is done.
  const [repricing, setRepricing] = useState(false);
  // Picking the customer with Tab / Enter puts the cursor in the lines.
  const [focusLinesKey, setFocusLinesKey] = useState(0);

  async function onSelectCustomer(account: string) {
    try {
      const previous = customer?.account ?? null;
      const detail = await api.getCustomer(account);
      setCustomer(detail);

      const newDefault = detail.default_tax_type_id ?? null;
      setLines((prev) =>
        // A customer with its own tax type puts every line on it (Evolution).
        prev.map((l) => (newDefault != null || l.tax_type_id == null ? { ...l, tax_type_id: newDefault ?? l.tax_type_id } : l))
      );

      const codes = [...new Set(linesRef.current.filter((l) => l.stock_code).map((l) => l.stock_code))];
      if (previous !== detail.account && codes.length > 0) {
        setRepricing(true);
        try {
          const map = await api.getCustomerPrices(detail.account, codes, deliveryDate, defaultWarehouseCode);
          // Functional + matched by code: lines edited meanwhile keep their edits.
          setLines((prev) =>
            prev.map((l) => {
              if (!l.stock_code || !codes.includes(l.stock_code)) return l;
              const p = map[l.stock_code];
              const excl = p?.excl_price ?? 0;
              return {
                ...l,
                unit_price: excl,
                unit_price_incl: p?.incl_price ?? 0,
                price_source: resolvedPriceSource(l.stock_code, excl, p?.source ?? null),
                price_locked: excl > 0,
                is_fallback_warehouse: p?.is_fallback_warehouse ?? false,
                price_list_broken: p?.price_list_broken ?? false,
                scheduled_change_id: p?.scheduled_change_id ?? null,
                scheduled_from: p?.scheduled_from ?? null,
              };
            }),
          );
        } catch {
          // Couldn't price for the new customer: clear the old prices so the
          // order can't be placed with the previous customer's prices.
          setLines((prev) =>
            prev.map((l) =>
              l.stock_code && codes.includes(l.stock_code)
                ? { ...l, unit_price: 0, unit_price_incl: 0, price_source: "None", price_locked: false, scheduled_change_id: null, scheduled_from: null }
                : l,
            ),
          );
          setErrorMsg("Couldn't re-price the lines for this customer — re-pick the items or try again.");
        } finally {
          setRepricing(false);
        }
      }
    } catch (e: any) {
      setErrorMsg(e?.message ?? "Failed to load customer");
    }
  }

  // Prices follow the order's DELIVERY date: a price batch scheduled from
  // the 20th is charged on an order delivered on/after the 20th, whatever
  // the session date (2026-11-17). When the delivery date changes on a new
  // order, every line is re-priced for it. A loaded order being EDITED
  // keeps its saved prices (new lines picked on it use the delivery date).
  const pricedFor = useRef(deliveryDate);
  useEffect(() => {
    const before = pricedFor.current;
    pricedFor.current = deliveryDate;
    if (before === deliveryDate || !deliveryDate || !customer || editing?.mode === "edit") return;
    const codes = [...new Set(linesRef.current.filter((l) => l.stock_code).map((l) => l.stock_code))];
    if (codes.length === 0) return;
    const account = customer.account;
    let cancelled = false;
    setRepricing(true);
    api
      .getCustomerPrices(account, codes, deliveryDate, defaultWarehouseCode)
      .then((map) => {
        if (cancelled) return;
        setLines((prev) =>
          prev.map((l) => {
            if (!l.stock_code || !codes.includes(l.stock_code)) return l;
            const p = map[l.stock_code];
            const excl = p?.excl_price ?? 0;
            return {
              ...l,
              unit_price: excl,
              unit_price_incl: p?.incl_price ?? 0,
              price_source: resolvedPriceSource(l.stock_code, excl, p?.source ?? null),
              price_locked: excl > 0,
              is_fallback_warehouse: p?.is_fallback_warehouse ?? false,
              price_list_broken: p?.price_list_broken ?? false,
              scheduled_change_id: p?.scheduled_change_id ?? null,
              scheduled_from: p?.scheduled_from ?? null,
            };
          }),
        );
      })
      .catch(() => {
        if (cancelled) return;
        setLines((prev) =>
          prev.map((l) =>
            l.stock_code && codes.includes(l.stock_code)
              ? { ...l, unit_price: 0, unit_price_incl: 0, price_source: "None", price_locked: false, scheduled_change_id: null, scheduled_from: null }
              : l,
          ),
        );
        setErrorMsg("Couldn't re-price the lines for the new delivery date — re-pick the items or try again.");
      })
      .finally(() => {
        if (!cancelled) setRepricing(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryDate]);

  // An archived order used as a TEMPLATE is a new order: its lines are
  // re-priced for the new order's delivery date at the capture warehouse
  // (2026-12-02 — they used to keep the archived order's old prices, so a
  // copy of last month's order was saved at last month's prices).
  function repriceTemplate(rows: LineRow[], account: string, asOf: string) {
    if (!rows.some((l) => l.stock_code)) return;
    setRepricing(true);
    repriceLines(rows, account, asOf, defaultWarehouseCode)
      .then((priced) => setLines(priced))
      .catch(() => {
        setLines((prev) =>
          prev.map((l) =>
            l.stock_code
              ? { ...l, unit_price: 0, unit_price_incl: 0, price_source: "None", price_locked: false, scheduled_change_id: null, scheduled_from: null }
              : l,
          ),
        );
        setErrorMsg("Couldn't price the template's lines for today — re-pick the items or try again.");
      })
      .finally(() => setRepricing(false));
  }
  // Opened straight on an archived order (from another screen).
  useEffect(() => {
    if (initialLoadedOrder && initialLoadedOrder.detail.is_archived) {
      repriceTemplate(detailToLines(initialLoadedOrder.detail, initialLoadedOrder.customer), initialLoadedOrder.customer.account, deliveryDate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Header boxes, in order (2026-12-02): Enter goes to the next box, like
  // Tab; Tab / Enter in Delivery Date goes to the order lines.
  const HEADER_FIELDS = ["ext", "order", "due", "invoice", "delivery"];
  function onHeaderKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const el = e.target as HTMLElement;
    const field = el.getAttribute("data-field");
    if (!field || !(el instanceof HTMLInputElement)) return;
    const forward = e.key === "Enter" || (e.key === "Tab" && !e.shiftKey);
    if (!forward) return;
    if (field === "delivery") {
      if (!customer) return; // no lines yet: Tab / Enter as usual
      e.preventDefault();
      el.blur(); // commits the typed date first
      setFocusLinesKey((k) => k + 1);
      return;
    }
    if (e.key !== "Enter") return; // Tab: the browser moves to the next box
    const next = HEADER_FIELDS[HEADER_FIELDS.indexOf(field) + 1];
    const box = next ? e.currentTarget.querySelector<HTMLInputElement>(`[data-field="${next}"]`) : null;
    if (!box) return;
    e.preventDefault();
    box.focus();
    box.select();
  }

  // EDITING an order (2026-12-02): its prices are never changed by
  // themselves. The lines are checked against the right price for the
  // order's delivery date (deal / price list / scheduled change, at each
  // line's warehouse); lines that differ are listed with an "Update Prices"
  // button. Re-checked when the delivery date or the lines change.
  type PriceFix = { idx: number; code: string; now: number; right: number; p: CustomerPrice };
  const [priceFixes, setPriceFixes] = useState<PriceFix[]>([]);
  const priceSig = lines.map((l) => `${l.stock_code}|${l.warehouse_code}|${l.unit_price}|${l.unit_price_incl}`).join(";");
  useEffect(() => {
    if (editing?.mode !== "edit" || !customer || !deliveryDate) {
      setPriceFixes([]);
      return;
    }
    const account = customer.account;
    const incl = saveMode === "Inclusive";
    const byWhse = new Map<string, string[]>();
    linesRef.current.forEach((l) => {
      if (!l.stock_code) return;
      const w = l.warehouse_code || defaultWarehouseCode || "";
      byWhse.set(w, [...new Set([...(byWhse.get(w) ?? []), l.stock_code])]);
    });
    if (byWhse.size === 0) {
      setPriceFixes([]);
      return;
    }
    let cancelled = false;
    Promise.all(
      [...byWhse.entries()].map(([w, codes]) =>
        api.getCustomerPrices(account, codes, deliveryDate, w || null).then((m) => [w, m] as const),
      ),
    )
      .then((results) => {
        if (cancelled) return;
        const maps = new Map(results);
        const fixes: PriceFix[] = [];
        linesRef.current.forEach((l, idx) => {
          if (!l.stock_code) return;
          const p = maps.get(l.warehouse_code || defaultWarehouseCode || "")?.[l.stock_code];
          if (!p || !(p.excl_price > 0)) return; // no price to compare with
          const now = incl ? l.unit_price_incl ?? 0 : l.unit_price;
          const right = incl ? p.incl_price : p.excl_price;
          if (Math.abs(now - right) >= 0.000005) fixes.push({ idx, code: l.stock_code, now, right, p });
        });
        setPriceFixes(fixes);
      })
      .catch(() => !cancelled && setPriceFixes([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.mode, editing?.order_no, customer?.account, deliveryDate, saveMode, priceSig]);

  // The lines to highlight in the grid, with the right price in the grid's
  // display basis (the Excl / Incl toggle).
  const priceFlags = useMemo(
    () =>
      priceFixes.length
        ? new Map(priceFixes.map((f) => [f.idx, taxMode === "Inclusive" ? f.p.incl_price : f.p.excl_price]))
        : null,
    [priceFixes, taxMode],
  );

  const pricesOnly = editing?.mode === "edit" && !!loadedDelivery && loadedDelivery <= today();

  function applyPriceFixes() {
    const byIdx = new Map(priceFixes.map((f) => [f.idx, f]));
    setLines((prev) =>
      prev.map((l, idx) => {
        const f = byIdx.get(idx);
        if (!f || l.stock_code !== f.code) return l;
        const p = f.p;
        return {
          ...l,
          unit_price: p.excl_price,
          unit_price_incl: p.incl_price,
          price_source: resolvedPriceSource(l.stock_code, p.excl_price, p.source ?? null),
          price_locked: true,
          is_fallback_warehouse: p.is_fallback_warehouse ?? false,
          price_list_broken: p.price_list_broken ?? false,
          scheduled_change_id: p.scheduled_change_id ?? null,
          scheduled_from: p.scheduled_from ?? null,
        };
      }),
    );
  }

  function resetForm() {
    setCustomer(null);
    setOrderDate(todayDefault);
    setDueDate(todayDefault);
    setInvoiceDate(sessionDateDefault);
    setDeliveryDate(sessionDateDefault);
    setExternalOrder("");
    setDocumentDiscount(0);
    setDescription("Sales Order");
    setSaveMode("Inclusive");
    setTaxMode("Inclusive");
    setLines(initialLinesFor());
    setErrorMsg(null);
    setEditing(null);
    setLoadedOrderEmpty(null);
    setCurrentDraftId(null);
    setDraftNotice(null);
  }

  async function loadOrder(result: SalesOrderSearchResult) {
    setSearchOpen(false);
    setLoadingOrder(true);
    setErrorMsg(null);
    try {
      const [detail, cust] = await Promise.all([
        api.getSalesOrder(result.order_no, result.doc_state),
        api.getCustomer(result.customer_account),
      ]);
      applyLoadedOrder(detail, cust);
    } catch (e: any) {
      setErrorMsg(e?.response?.data?.detail ?? e?.message ?? "Failed to load sales order");
    } finally {
      setLoadingOrder(false);
    }
  }

  function applyLoadedOrder(detail: SalesOrderDetail, cust: CustomerDetail) {
    const mode: "edit" | "template" = detail.is_archived ? "template" : "edit";
    setCustomer(cust);
    // Editing: the order's own dates. Template (a NEW order): the defaults.
    const own = mode === "edit";
    setOrderDate((own && orderDay(detail.order_date)) || todayDefault);
    setDueDate((own && orderDay(detail.due_date)) || todayDefault);
    setInvoiceDate((own && orderDay(detail.invoice_date)) || sessionDateDefault);
    setDeliveryDate((own && orderDay(detail.delivery_date)) || sessionDateDefault);
    setExternalOrder(detail.external_order || "");
    setDocumentDiscount(detail.discount_percent || 0);
    setDescription(detail.description || "Sales Order");
    const loadedMode: TaxMode = mode === "edit" ? detail.tax_mode : "Inclusive";
    setSaveMode(loadedMode);
    setTaxMode(loadedMode);
    setLines(detailToLines(detail, cust));
    setLoadedDelivery(own ? orderDay(detail.delivery_date) : null);
    setLoadedSig(
      own
        ? orderSig(
            {
              externalOrder: detail.external_order || "",
              description: detail.description || "Sales Order",
              documentDiscount: detail.discount_percent || 0,
              invoiceDate: orderDay(detail.invoice_date) || sessionDateDefault,
              deliveryDate: orderDay(detail.delivery_date) || sessionDateDefault,
            },
            detailToLines(detail, cust),
          )
        : null,
    );
    if (mode === "template") repriceTemplate(detailToLines(detail, cust), cust.account, sessionDateDefault);
    setLoadedOrderEmpty(detail.lines.length === 0 ? detail.order_no : null);
    setCurrentDraftId(null);
    setDraftNotice(null);
    setEditing({
      order_no: detail.order_no,
      mode,
      source_document_id: detail.source_document_id,
    });
  }

  async function onPlaceOrder() {
    setErrorMsg(null);

    if (!customer) { setErrorMsg("Select a customer first."); return; }
    if (repricing) { setErrorMsg("Still re-pricing the lines for this customer — try again in a moment."); return; }

    // Just-in-time refresh — the 5s poll and focus listener cover most cases,
    // but we guarantee the credit/terms check runs against live Evolution
    // state at the moment of save. Falls back to the cached detail if the
    // fetch fails (e.g. transient network blip) so a flaky network doesn't
    // block the rep from saving.
    const fresh = await refreshCustomer();
    const current = fresh ?? customer;

    const breakdown =
      `Outstanding invoices: ${fmtCurrency(current.total_outstanding)}. ` +
      `Existing sales orders: ${fmtCurrency(current.total_ordered)}. ` +
      `Credit limit: ${fmtCurrency(current.credit_limit)}.`;

    const isUpdate = editing?.mode === "edit" && !!editing?.order_no;

    // A new order must come from the customer's own DC (customer card).
    // `current` is the just-fetched customer, so a DC fixed a moment ago counts.
    if (!isUpdate) {
      const dcBlock = dcMismatchMessage(current, defaultWarehouseCode, rights);
      if (dcBlock) {
        setErrorMsg(dcBlock);
        return;
      }
    }

    // Only hard-block when the customer is flagged CheckTerms = 1. CheckTerms = 0
    // customers can place orders even if over credit/terms — the OVER LIMIT and
    // OVER TERMS badges in the UI already warn the rep. `current` is the just-
    // fetched copy so a last-second unblock in Evolution is honoured.
    if (current.check_terms) {
      if (!isUpdate && current.over_terms) {
        const termDesc = current.terms_days > 0 ? `${current.terms_days} days` : "current period";
        setErrorMsg(
          `${current.name} is over their payment terms (${termDesc}) with ` +
          `${fmtCurrency(current.overdue_amount)} in overdue invoices. ` +
          `Sales order cannot be created.`
        );
        return;
      }

      if (current.over_credit_limit) {
        setErrorMsg(
          `${current.name} is already over their credit limit by ` +
          `${fmtCurrency(-current.available_credit)}. ${breakdown} ` +
          `Sales order cannot be created.`
        );
        return;
      }
    }

    if (forceExtOrderNum && !externalOrder.trim()) {
      setErrorMsg(
        "External Order Number is required (set by Evolution's sales-order config)."
      );
      return;
    }

    const filledLines = lines.filter((l) => l.stock_code);
    if (filledLines.length === 0) {
      setErrorMsg("Add at least one line with an item.");
      return;
    }
    // Zero-price lines are allowed (promos, samples, free lines). Quantity
    // still has to be positive — a zero-qty line is a no-op.
    const badLine = filledLines.find((l) => l.quantity <= 0);
    if (badLine) {
      setErrorMsg(`Line "${badLine.stock_code}" must have a quantity greater than 0.`);
      return;
    }

    if (current.check_terms && current.credit_limit > 0) {
      const { incl: orderIncl } = orderTotals(filledLines, taxTypes, saveMode, documentDiscount);
      if (orderIncl > current.available_credit) {
        setErrorMsg(
          `This order (${fmtCurrency(orderIncl)}) would push ${current.name} ` +
          `over their credit limit. Available credit: ${fmtCurrency(current.available_credit)}. ${breakdown}`
        );
        return;
      }
    }

    const payload: SalesOrderCreate = {
      customer_account: current.account,
      order_date: orderDate,
      due_date: dueDate,
      invoice_date: invoiceDate,
      delivery_date: deliveryDate,
      external_order: externalOrder || null,
      default_project_code: null,
      discount_percent: documentDiscount,
      // The SAVE basis, never the display toggle. Inclusive: each line's
      // unit_price is the incl Evolution charges (inclUnitPrice — the same
      // figure the grid and totals show). Exclusive (editing an older
      // exclusive order): the excl, as before.
      tax_mode: saveMode,
      description: description || null,
      lines: filledLines.map((l) => ({
        stock_code: l.stock_code,
        // Never blank: an emptied description saves as the item's own.
        description: (l.description || "").trim() || l.loaded_description || l.item_description || null,
        warehouse_code: l.warehouse_code || null,
        quantity: l.quantity,
        unit_price: saveMode === "Inclusive" ? inclUnitPrice(l, taxTypes) : l.unit_price,
        tax_type_id: l.tax_type_id,
        discount_percent: l.discount_percent || 0,
        project_code: null,
        // Charged a scheduled price-list price Evolution doesn't have yet:
        // recorded against the change after the save.
        scheduled_change_id:
          l.price_source === "Price List" && l.price_locked ? l.scheduled_change_id ?? null : null,
      })),
      ...(!isUpdate && suggestionIds !== undefined ? { suggestion_ids: suggestionIds } : {}),
      source,
      // Placing the order finishes its draft (deleted server-side).
      ...(!isUpdate && currentDraftId != null ? { draft_id: currentDraftId } : {}),
    };

    setSubmitting(true);
    try {
      const res = isUpdate
        ? await api.updateOrder(editing!.order_no, payload)
        : await api.placeOrder(payload);
      if (payload.draft_id != null) {
        setCurrentDraftId(null);
        notifyDraftsChanged();
      }
      // orders:mutated dispatch moved to dismissModal so the strip
      // numbers only start animating once the success modal is gone
      // — otherwise the modal covers the strip and the user misses
      // the animation entirely.
      setSuccessMsg({
        title: isUpdate ? "Sales Order Updated" : "Sales Order Created",
        body: isUpdate
          ? `Order ${res.order_no} has been updated in Evolution.`
          : `Order ${res.order_no} has been created in Evolution.`,
      });
    } catch (e: any) {
      setErrorMsg(extractErrorMsg(e, "Failed to save sales order"));
    } finally {
      setSubmitting(false);
    }
  }

  // Drafts: new orders only (an edit of a saved order is already in Evolution).
  const canSaveDraft = editing?.mode !== "edit" && source !== "ORDER_IMPORT";

  async function onSaveDraft() {
    setErrorMsg(null);
    if (!customer) { setErrorMsg("Select a customer first."); return; }
    if (repricing) { setErrorMsg("Still re-pricing the lines for this customer — try again in a moment."); return; }
    const filled = lines.filter((l) => l.stock_code);
    if (filled.length === 0) {
      setErrorMsg("Add at least one item before saving a draft.");
      return;
    }
    // Same gate as placing the order: no draft while the DC doesn't match.
    const dcBlock = dcMismatchMessage(customer, defaultWarehouseCode, rights);
    if (dcBlock) {
      setErrorMsg(dcBlock.replace("before placing the order", "before saving a draft"));
      return;
    }
    const payload: DraftPayload = {
      version: 1,
      header: { externalOrder, description, documentDiscount, invoiceDate, deliveryDate },
      lines: filled,
      ...(draftExtra?.() ?? {}),
    };
    setSavingDraft(true);
    try {
      const saved = await saveDraftWithConfirm({
        id: currentDraftId,
        source: source === "ORDER_ASSISTANT" ? "ORDER_ASSISTANT" : "SALES_ORDER_ENTRY",
        customer_account: customer.account,
        customer_name: customer.name,
        line_count: filled.length,
        total_incl: orderTotals(filled, taxTypes, saveMode, documentDiscount).incl,
        payload,
      });
      if (saved) {
        setCurrentDraftId(saved.id);
        onDraftSaved?.(saved);
        setDraftNotice(
          `Draft saved at ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}. `
          + "Carry on, or open it later from Drafts at the top.",
        );
      }
    } catch (e) {
      setErrorMsg(extractErrorMsg(e, "Could not save the draft"));
    } finally {
      setSavingDraft(false);
    }
  }

  function dismissModal() {
    setSuccessMsg(null);
    // Fire orders:mutated here (not inside the save handler) so the
    // Performance strip only refetches + animates after the success
    // modal has closed and the Order Assistant underneath is visible
    // again. Downstream screens (DeliveriesScreen) also listen, but
    // they just bump a refresh key — the small delay doesn't matter
    // to them.
    window.dispatchEvent(new CustomEvent("orders:mutated"));
    if (onPlaced) {
      onPlaced();
    } else {
      resetForm();
    }
  }

  const currentOrderIncl = orderTotals(
    lines.filter((l) => l.stock_code),
    taxTypes, saveMode, documentDiscount,
  ).incl;

  const headerTitle = editing
    ? editing.mode === "edit"
      ? `Edit Sales Order ${editing.order_no}`
      : `New Sales Order (from template ${editing.order_no})`
    : "New Sales Order";

  const editUnchanged =
    editing?.mode === "edit" &&
    loadedSig != null &&
    orderSig({ externalOrder, description, documentDiscount, invoiceDate, deliveryDate }, lines) === loadedSig;
  const saveLabel = editing?.mode === "edit"
    ? (submitting ? "Updating…" : "Update Order")
    : (submitting ? "Placing order…" : "Place Order");

  return (
    <div className="screen">
      <div className="screen-header">
        <div className="screen-header-title">
          {onBack && (
            <button
              className="btn btn-ghost"
              onClick={onBack}
              title="Back to Sales Orders"
            >
              <BackIcon />
              Back
            </button>
          )}
          <h1>{headerTitle}</h1>
        </div>
        <div className="screen-header-actions">
          {editing?.source_document_id && (
            <button
              className={SOURCE_DOC_BTN}
              onClick={() =>
                api
                  .openImportDocument(editing.source_document_id!)
                  .catch((e) => setErrorMsg(extractErrorMsg(e, "Could not open the source document")))
              }
              title="Open the document this order was imported from"
            >
              <FileText className="w-3.5 h-3.5" />
              Source Document
            </button>
          )}
          {editing && !lockedCustomer && (
            <button className="btn btn-secondary" onClick={resetForm} title="Discard current order">
              Cancel
            </button>
          )}
          {!hideOpenButton && !onBack && (
            <button
              className="btn btn-secondary"
              onClick={() => setSearchOpen(true)}
              disabled={loadingOrder}
            >
              <OpenIcon />
              {loadingOrder ? "Loading…" : "Open"}
            </button>
          )}
          {onClose && (
            <button
              className="btn btn-secondary"
              onClick={onClose}
              title="Close"
              aria-label="Close"
            >
              <CloseIcon />
              Close
            </button>
          )}
        </div>
      </div>

      {editing?.mode === "template" && (
        <div className="banner banner-info">
          Loaded archived order <strong>{editing.order_no}</strong> as a template.
          Saving will create a new sales order, at the prices for its delivery date (not the old order's).
        </div>
      )}

      <Toast message={draftNotice} onClose={() => setDraftNotice(null)} />

      {loadedOrderEmpty && (
        <div className="banner banner-err">
          Order <strong>{loadedOrderEmpty}</strong> has no lines in the
          database, so there is nothing to copy. Add the lines manually or
          open a different order.
        </div>
      )}

      <fieldset disabled={pricesOnly} className="contents">
      <div className="two-col">
        <div className="two-col-stack">
          <section className="panel">
            <header className="panel-header">Customer</header>
            <div className="customer-row">
              <label>Customer</label>
              {lockedCustomer && customer ? (
                <div className="customer-locked" title="Customer is set by the draft">
                  <strong>{customer.account}</strong> — {customer.name}
                </div>
              ) : (
                <CustomerPicker
                  value={customer ? `${customer.account} — ${customer.name}` : ""}
                  onSelect={onSelectCustomer}
                  onKeyboardPick={() => setFocusLinesKey((k) => k + 1)}
                  corporateOnly={source === "SALES_ORDER_ENTRY"}
                />
              )}
            </div>
            {customer && <CreditStatus customer={customer} currentOrderIncl={currentOrderIncl} />}
          </section>
          {!isControlled && editing?.mode !== "edit" && (
            <WarehouseMismatchBanner
              customer={customer}
              onCustomerUpdated={setCustomer}
              onPickAnother={lockedCustomer ? onClose : () => setCustomer(null)}
            />
          )}
          <AddressPanel customer={customer} />
        </div>
        <div className="two-col-stack" onKeyDown={onHeaderKeyDown}>
          <OrderInfoPanel
            externalOrder={externalOrder}
            orderDate={orderDate}
            dueDate={dueDate}
            externalOrderRequired={forceExtOrderNum}
            onChange={(p) => {
              if (p.externalOrder !== undefined) setExternalOrder(p.externalOrder);
              if (p.orderDate !== undefined) setOrderDate(p.orderDate);
              if (p.dueDate !== undefined) setDueDate(p.dueDate);
            }}
          />
          <DocumentInfoPanel
            invoiceDate={invoiceDate}
            deliveryDate={deliveryDate}
            onChange={(p) => {
              if (p.invoiceDate !== undefined) setInvoiceDate(p.invoiceDate);
              if (p.deliveryDate !== undefined) setDeliveryDate(p.deliveryDate);
            }}
          />
        </div>
      </div>
      </fieldset>

      {priceFixes.length > 0 && (
        <div className="self-start inline-flex items-center gap-2 rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs text-amber-900">
          <b>
            {priceFixes.length} line{priceFixes.length === 1 ? "" : "s"} not on the {fmtDay(deliveryDate)} price
          </b>
          <button className="btn btn-primary py-0.5 px-2 text-xs" onClick={applyPriceFixes}>
            Update Prices
          </button>
        </div>
      )}

      <LineItemsGrid
        lines={lines}
        warehouses={warehouses}
        taxTypes={taxTypes}
        defaultTaxTypeId={defaultTaxTypeId}
        taxMode={taxMode}
        basis={saveMode}
        customerAccount={customer?.account ?? null}
        onChange={setLines}
        priceDate={deliveryDate}
        focusLinesKey={focusLinesKey}
        priceFlags={priceFlags}
        lockedMessage={
          !customer ? "Pick a customer first — the lines unlock once a customer is selected."
          : repricing ? "Re-pricing the lines…"
          : pricesOnly ? `Delivers ${fmtDay(loadedDelivery!)}: only the prices can be updated.`
          : null
        }
      />

      <section className="panel bottom-bar">
        <div className="bottom-fields">
          <label>Description</label>
          <input className="input" value={description} disabled={pricesOnly} onChange={(e) => setDescription(e.target.value)} />

          <label>Discount %</label>
          <NumberCell
            className="input"
            value={documentDiscount}
            disabled={pricesOnly}
            onChange={setDocumentDiscount}
          />

          {/* Tax Mode toggle is DISPLAY-ONLY — it changes how the Price column
              and Line-total column are shown, but doesn't touch stored values.
              Totals follow the SAVE basis (`saveMode`: Inclusive for new
              orders), never this toggle. */}
          <label>Tax Mode</label>
          <div className="segmented">
            <button
              type="button"
              className={taxMode === "Exclusive" ? "active" : ""}
              onClick={() => setTaxMode("Exclusive")}
            >
              Exclusive
            </button>
            <button
              type="button"
              className={taxMode === "Inclusive" ? "active" : ""}
              onClick={() => setTaxMode("Inclusive")}
            >
              Inclusive
            </button>
          </div>
        </div>
        <TotalsPanel
          lines={lines}
          taxTypes={taxTypes}
          basis={saveMode}
          documentDiscount={documentDiscount}
        />
      </section>

      <div className="action-bar">
        {canSaveDraft && (
          <button
            className="btn btn-secondary btn-large"
            onClick={onSaveDraft}
            disabled={submitting || savingDraft || !customer}
            title="Save this order to finish later (deleted automatically after 3 days)"
          >
            {savingDraft ? "Saving draft…" : currentDraftId != null ? "Update draft" : "Save draft"}
          </button>
        )}
        <button
          className="btn btn-primary btn-large"
          onClick={onPlaceOrder}
          disabled={submitting || editUnchanged}
          title={editUnchanged ? "Nothing has changed on this order yet" : undefined}
        >
          <SaveIcon />
          {saveLabel}
        </button>
      </div>

      {searchOpen && (
        <SalesOrderSearchModal
          onClose={() => setSearchOpen(false)}
          onSelect={loadOrder}
        />
      )}

      {successMsg && (
        <div className="modal-backdrop" {...backdropClose(dismissModal)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon">
              <svg
                width="28" height="28" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
              >
                <path d="M20 6L9 17l-5-5" />
              </svg>
            </div>
            <h2 className="modal-title">{successMsg.title}</h2>
            <p className="modal-body">{successMsg.body}</p>
            <button className="btn btn-primary" onClick={dismissModal}>OK</button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="modal-backdrop" {...backdropClose(() => setErrorMsg(null))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon modal-icon--err">
              <svg
                width="28" height="28" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <h2 className="modal-title">Couldn't Place Order</h2>
            <p className="modal-body">{errorMsg}</p>
            <button className="btn btn-primary" onClick={() => setErrorMsg(null)}>OK</button>
          </div>
        </div>
      )}
    </div>
  );
}


function SaveIcon() {
  return (
    <svg
      width="18" height="18" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    >
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
      <polyline points="17 21 17 13 7 13 7 21" />
      <polyline points="7 3 7 8 15 8" />
    </svg>
  );
}

function OpenIcon() {
  return (
    <svg
      width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    >
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg
      width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    >
      <line x1="19" y1="12" x2="5" y2="12" />
      <polyline points="12 19 5 12 12 5" />
    </svg>
  );
}
