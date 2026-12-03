import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WarehouseMismatchBanner } from "./WarehouseMismatchBanner";
import { dcMismatchMessage, useMoveLinesOnWarehouseSwitch } from "../utils/warehouse";
import Select from "react-select";
import AsyncSelect from "react-select/async";
import { Truck, Users, XCircle, Check, FileClock } from "lucide-react";
import { api } from "../api/client";
import type {
  ContactLogEntry,
  ContactOutcome,
  CustomerDetail,
  DraftDetail,
  DraftSummary,
  HistoricalOrder,
  InventoryItem,
  OrderSuggestion,
  SalesOrderSearchResult,
  TaxType,
  WeekTarget,
} from "../api/types";
import {
  ContactOutcomeModal,
  type ContactOutcomeSubmission,
} from "./ContactOutcomeModal";
import { HistoryGrid } from "./HistoryGrid";
import { DraftOrderPanel, type DraftLine } from "./DraftOrderPanel";
import { OrdersModal } from "./OrdersModal";
import { OrderSummaryModal } from "./OrderSummaryModal";
import { CustomerContactStrip } from "./CustomerContactStrip";
import { PerformanceStrip, notifyPerformanceRefresh } from "./PerformanceStrip";
import {
  aggregateOrders,
  productKey,
  isCrateStock,
  resolvedPriceSource,
  type CategoryProduct,
} from "../utils/history";
import { makeEmptyLine, orderTotals, pickDefaultWarehouse, snapToPack } from "./LineItemsGrid";
import { SalesOrderScreen } from "./SalesOrderScreen";
import { useAuth } from "../context/AuthContext";
import { today } from "../utils/date";
import { worstDeliveryTier } from "../utils/deliveryAge";
import { useCustomerAutoRefresh } from "../utils/useCustomerAutoRefresh";
import { useFocusRefresh } from "../utils/useFocusRefresh";
import {
  draftSavedLabel,
  readDraftPayload,
  repriceLines,
  saveDraftWithConfirm,
  type DraftHeader,
} from "../utils/drafts";
import { extractErrorMsg } from "../utils/format";

type Option = { value: string; label: string };

/** Dot colour + label for a customer in the dropdown.
 *  Precedence:
 *    1. PLACED (either from contact log OR Evolution has an open order
 *       today — the latter covers orders placed before this feature went
 *       live, or outside the app entirely)      → green
 *    2. any other logged outcome                 → amber
 *    3. no row, no order                         → red */
function outcomeDot(outcome: ContactOutcome | undefined, hasOrderToday: boolean): { color: string; label: string } {
  if (hasOrderToday || outcome === "PLACED") return { color: "#10b981", label: "Order placed" };
  if (outcome) return { color: "#f59e0b", label: `Logged: ${outcome}` };
  return { color: "#ef4444", label: "Not contacted" };
}

/** Row tint for the AsyncSelect option — subtle version of the dot colour. */
function tintForOutcome(outcome: ContactOutcome | undefined, hasOrderToday: boolean, isFocused: boolean): string {
  if (hasOrderToday || outcome === "PLACED") return isFocused ? "#a7f3d0" : "#d1fae5"; // green-200 / 100
  if (outcome) return isFocused ? "#fde68a" : "#fef3c7";                                 // amber-200 / 100
  return isFocused ? "#eff6ff" : "white";
}

const selectStyles = {
  control: (base: any) => ({
    ...base,
    padding: "1px 6px",
    border: "1px solid #d1d5db",
    borderRadius: "6px",
    boxShadow: "none",
    fontSize: "13px",
    minHeight: "32px",
    "&:hover": { borderColor: "#3b82f6" },
  }),
  menu: (base: any) => ({
    ...base,
    borderRadius: "6px",
    border: "1px solid #e5e7eb",
    boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1)",
    fontSize: "13px",
    zIndex: 40,
  }),
  option: (base: any, state: any) => ({
    ...base,
    fontSize: "13px",
    padding: "4px 8px",
    backgroundColor: state.isFocused ? "#eff6ff" : "white",
    color: "#1f2937",
    "&:active": { backgroundColor: "#dbeafe" },
  }),
};

function draftFromSuggestion(
  s: OrderSuggestion,
  defaultTaxTypeId: number | null,
  preferredWhse: string | null,
): DraftLine {
  const line = makeEmptyLine(defaultTaxTypeId);
  const priced = s.unit_price > 0;
  const pack = s.pack_size || 1;
  return {
    ...line,
    stock_code: s.stock_code,
    item_description: s.item_description || s.description,
    description: s.item_description || s.description,
    warehouse_code: s.is_whse_item ? pickDefaultWarehouse(s.warehouse_codes, preferredWhse) : "",
    warehouse_codes: s.warehouse_codes,
    available: s.available,
    // Suggestion is already snapped to pack size on the backend
    quantity: s.suggested_quantity,
    pack_size: pack,
    uom: s.uom,
    is_uom_item: s.is_uom_item,
    is_whse_item: s.is_whse_item,
    unit_price: s.unit_price,
    unit_price_incl: s.unit_price_incl,
    price_list_broken: s.price_list_broken ?? false,
    scheduled_change_id: s.scheduled_change_id ?? null,
    scheduled_from: s.scheduled_from ?? null,
    price_source: resolvedPriceSource(s.stock_code, s.unit_price, s.price_source),
    price_locked: priced,
    // Customer's tax type wins (Evolution: a 0% customer like ZBF01D pays no VAT on any item); else the item's.
    tax_type_id: defaultTaxTypeId ?? s.default_tax_type_id ?? null,
    discount_percent: 0,
    project_code: "",
    // Flag so the rep has to actively confirm the auto-added suggested qty
    // (via an amber dot on the draft row OR by editing the qty) before the
    // Continue button unlocks. See DraftOrderPanel.
    needs_confirm: true,
  };
}

function draftFromInventoryItem(
  item: InventoryItem,
  quantity: number,
  defaultTaxTypeId: number | null,
  preferredWhse: string | null,
): DraftLine {
  const line = makeEmptyLine(defaultTaxTypeId);
  const pack = item.pack_size || 1;
  return {
    ...line,
    stock_code: item.code,
    item_description: item.description,
    description: item.description,
    warehouse_code: item.is_whse_item
      ? pickDefaultWarehouse(item.warehouse_codes, preferredWhse)
      : "",
    warehouse_codes: item.warehouse_codes,
    available: item.available,
    quantity: snapToPack(quantity, pack),
    pack_size: pack,
    uom: item.uom,
    is_uom_item: item.is_uom_item,
    is_whse_item: item.is_whse_item,
    unit_price: 0, // filled by the caller after resolving customer price
    tax_type_id: defaultTaxTypeId ?? item.default_tax_type_id ?? null, // customer's first
    discount_percent: 0,
    project_code: "",
  };
}

type OrderAssistantProps = {
  /** Switches to the Sales Order Entry tab with the given order pre-loaded.
   *  Supplied by App.tsx so the "Edit this order" button on the summary
   *  modal routes through the same path as Route Overview. */
  onOpenOrder?: (orderNo: string) => void;
  /** The agent's drafts (App.tsx): hints when the customer has one. */
  drafts?: DraftSummary[];
  onOpenDraft?: (d: DraftSummary) => void;
  /** An Order Assistant draft to reopen. */
  pendingDraft?: DraftDetail | null;
  clearPendingDraft?: () => void;
};

export function OrderAssistantScreen({
  onOpenOrder,
  drafts = [],
  onOpenDraft,
  pendingDraft = null,
  clearPendingDraft,
}: OrderAssistantProps = {}) {
  const { defaultWarehouseCode, sessionDate, rights } = useAuth();
  const [routes, setRoutes] = useState<Option[]>([]);
  const [selectedRoute, setSelectedRoute] = useState<Option | null>(null);
  // Enter / Tab in the Route box picks the top match, then the cursor goes
  // to the Customer box (2026-12-03). That box is rebuilt per route (keyed),
  // so it's focused once the new one is mounted.
  const customerSelectRef = useRef<any>(null);
  const routeKeyAt = useRef(0);
  const focusCustomerNext = useRef(false);
  useEffect(() => {
    if (!focusCustomerNext.current) return;
    focusCustomerNext.current = false;
    requestAnimationFrame(() => customerSelectRef.current?.focus());
  }, [selectedRoute]);
  const [selectedCustomer, setSelectedCustomer] = useState<Option | null>(null);
  // Customer → number of orders already placed TODAY on this route. Fetched
  // whenever the route changes and after every successful order placement so
  // the badges and confirmation modal stay accurate.
  const [ordersTodayMap, setOrdersTodayMap] = useState<Map<string, number>>(new Map());
  // Customer → latest contact outcome logged TODAY, across ALL routes.
  // Each customer belongs to exactly one route (Client.ulARRoute is 1:1)
  // so a route scope would add nothing here. Fetched once on mount and
  // after every modal save / order placement; drives the dropdown dot
  // colour (red = no row, yellow = any non-placed outcome, green = PLACED)
  // regardless of whether a route is picked. The counter at the top of
  // the picker intersects this with the route's customer list client-side.
  const [contactOutcomes, setContactOutcomes] = useState<Map<string, ContactOutcome>>(new Map());
  // Count of customers on the current route — fed by the route-change effect
  // once the route's customer list has loaded. Lives in state (not just the
  // cache ref) so the "n to call" counter re-renders when the data arrives.
  const [routeCustomerCount, setRouteCustomerCount] = useState(0);
  // While the agent is leaving an opened customer without placing, we hold
  // the deferred navigation here and show the modal. Resolving the modal
  // (outcome save or "opened by mistake") runs `proceed`.
  const [pendingLeave, setPendingLeave] = useState<{ customer: Option; proceed: () => void } | null>(null);
  const [isSavingOutcome, setIsSavingOutcome] = useState(false);
  // Last error from the contact-log POST — shown inside the modal so the
  // agent sees why their save didn't go through (most often: missing
  // INSERT permission on [SOAssistant].dbo._tb_SOCustomerContactLog).
  const [outcomeError, setOutcomeError] = useState<string | null>(null);
  // Set to true when the leave is caused by a successful order placement —
  // the modal is skipped on the immediate state cascade that follows.
  const skipNextLeaveModalRef = useRef(false);
  // When the user clicks a customer that already has orders today, we hold the
  // pending pick here while asking for confirmation.
  const [pendingCustomerPick, setPendingCustomerPick] = useState<Option | null>(null);

  // Unprocessed sales orders for the SELECTED customer (any date, DocState=1).
  // Count feeds the pill next to "Existing orders" in the credit area; list
  // is shown in the view-only orders modal when the pill is clicked.
  const [unprocessedOrders, setUnprocessedOrders] = useState<SalesOrderSearchResult[]>([]);
  const [showUnprocessed, setShowUnprocessed] = useState(false);
  const [viewingSummaryOf, setViewingSummaryOf] = useState<string | null>(null);

  const [customerDetail, setCustomerDetail] = useState<CustomerDetail | null>(
    null
  );
  // Keep customerDetail in sync with Evolution while the rep works through
  // the draft. Covers the "accounts just unblocked them in Evolution — why
  // can't I save?" scenario without wiping the draft via a reselect.
  useCustomerAutoRefresh(customerDetail?.account ?? null, setCustomerDetail);
  const [orders, setOrders] = useState<HistoricalOrder[]>([]);
  const [suggestions, setSuggestions] = useState<OrderSuggestion[]>([]);
  // Management targets for the customer's delivery week (Phase 4) — drive
  // the progress strip in the draft panel. Empty when none are active.
  const [weekTargets, setWeekTargets] = useState<WeekTarget[]>([]);
  const [packSizes, setPackSizes] = useState<Map<string, number>>(new Map());
  const [priceSources, setPriceSources] = useState<Map<string, string>>(new Map());
  // Stock codes that showed up only via active Customer / Group Deals (i.e.
  // the customer has NEVER bought them). Powers the "New" badge next to
  // the stock code so the rep sees deal-only prospects at a glance.
  const [newDealStocks, setNewDealStocks] = useState<Set<string>>(new Set());
  const [taxTypes, setTaxTypes] = useState<TaxType[]>([]);

  const [isLoadingRoutes, setIsLoadingRoutes] = useState(false);
  const [isLoadingOrders, setIsLoadingOrders] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const [draftLines, setDraftLines] = useState<DraftLine[]>([]);
  // The warehouse the customer data was last loaded at (see the load effect).
  const loadedWarehouse = useRef(defaultWarehouseCode);
  // Supervisor switched warehouse mid-order: move + re-price the lines.
  useMoveLinesOnWarehouseSwitch(draftLines, setDraftLines, selectedCustomer?.value, true);
  // Object identity bumps whenever a line is added/merged, so the DraftOrderPanel
  // can focus the Qty cell at the given index each time (not just when length grows).
  const [focusTarget, setFocusTarget] = useState<{ idx: number } | null>(null);
  // Imperative "please scroll the following category header into view" trigger.
  const [focusCategory, setFocusCategory] = useState<{ name: string; bumpKey: number } | null>(null);
  // Imperative "mark this row as picked" trigger — set alongside focusCategory
  // on an in-history pick, so the row inside shows the blue highlight the
  // moment the rep manually opens the category.
  const [focusStockCode, setFocusStockCode] = useState<{ code: string; bumpKey: number } | null>(null);
  // One-shot blue row flash — fires when + is clicked on an item that's
  // already in the draft. Signals "already added, adjust qty in the draft"
  // without silently bumping. Each duplicate click bumps bumpKey so the
  // CSS animation restarts.
  const [focusRowFlash, setFocusRowFlash] = useState<{ code: string; bumpKey: number } | null>(null);
  // Persistent set of categories that need the rep's attention. Written by
  // picker-blocks (one category) and Continue-blocks (all unopened); entries
  // drop as the user opens each category.
  const [pickedCategories, setPickedCategories] = useState<Set<string> | null>(null);
  // Categories the rep has already opened at least once for this customer.
  // Resets when the customer changes. Used by the Continue gate.
  const [openedCategories, setOpenedCategories] = useState<Set<string>>(new Set());
  // Shown briefly when Continue is blocked, pointing at the highlighted
  // categories. Clears on next state change.
  const [continueBlockMsg, setContinueBlockMsg] = useState<string | null>(null);
  // "We blocked that pick — add it from the history" message under the picker.
  // Cleared on the next successful add.
  const [blockedPick, setBlockedPick] = useState<{ code: string; description: string; category: string } | null>(null);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizeSessionKey, setFinalizeSessionKey] = useState(0);

  // -- Drafts ------------------------------------------------------------------
  // The draft this customer's order continues (null: none saved yet).
  const [draftId, setDraftId] = useState<number | null>(null);
  // Header restored from a draft: seeds the finalize sheet.
  const [draftHeader, setDraftHeader] = useState<DraftHeader | null>(null);
  // Latest header from the finalize sheet, saved with a draft from the panel.
  const headerRef = useRef<DraftHeader | null>(null);
  // A draft waiting for its customer to load (see the customer effect).
  const restoreRef = useRef<DraftDetail | null>(null);
  const [restoringDraft, setRestoringDraft] = useState<DraftDetail | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const tt = await api.listTaxTypes().catch(() => []);
      setTaxTypes(tt);
    })();
  }, []);

  useEffect(() => {
    (async () => {
      setIsLoadingRoutes(true);
      setError(null);
      try {
        const data = await api.listHistoryRoutes();
        setRoutes(data.map((r) => ({ value: r.id, label: r.display })));
      } catch (e: any) {
        setError(`Failed to load routes: ${e?.message ?? e}`);
      } finally {
        setIsLoadingRoutes(false);
      }
    })();
  }, []);

  // Fetched globally (no route scope) so the "placed today" check mark and
  // confirmation modal work even before the rep picks a route. Called on mount
  // and after every successful order placement.
  const refreshOrdersToday = useCallback(async () => {
    try {
      const data = await api.listCustomerOrdersToday();
      setOrdersTodayMap(new Map(data.map((d) => [d.account, d.order_count])));
    } catch {
      setOrdersTodayMap(new Map());
    }
  }, []);

  // Prime the map once on mount so same-day badges work out of the gate.
  useEffect(() => {
    refreshOrdersToday();
  }, [refreshOrdersToday]);

  // One cache entry per route — fetched the first time the AsyncSelect's
  // loader needs the route's customer list, then reused for subsequent
  // keystrokes (we filter in-memory). Lives in a ref so the loader can read
  // it synchronously without being tied to React state timing.
  const routeCustomersCacheRef = useRef<Map<string, Option[]>>(new Map());

  // Pull today's contact outcomes (all routes) so the dropdown dots render
  // correctly whether or not a route is selected. Called on mount and
  // after every modal save / order placement so the dots stay in sync.
  const refreshContactOutcomes = useCallback(async () => {
    try {
      const data = await api.listTodayOutcomes();
      setContactOutcomes(
        new Map(data.map((d: ContactLogEntry) => [d.account, d.outcome])),
      );
    } catch {
      setContactOutcomes(new Map());
    }
  }, []);

  useEffect(() => {
    refreshContactOutcomes();
  }, [refreshContactOutcomes]);

  // Gate used by the Customer / Route onChange handlers. If an opened
  // customer is being left without a placed order, the outcome modal
  // intercepts and defers the actual navigation until the agent either
  // picks an outcome or presses "Opened by mistake".
  const tryLeaveCurrentCustomer = useCallback(
    (proceed: () => void) => {
      if (!selectedCustomer || skipNextLeaveModalRef.current) {
        skipNextLeaveModalRef.current = false;
        proceed();
        return;
      }
      setPendingLeave({ customer: selectedCustomer, proceed });
    },
    [selectedCustomer],
  );

  // Route change: refresh the orders-today map, and if the current customer
  // isn't in the new route's list clear them. Doesn't touch customer on
  // route-cleared (null) — that case is handled in the Route selector's
  // onChange so we can distinguish "typed in customer dropdown" (keep
  // customer) from "user clicked the X" (clear customer).
  useEffect(() => {
    if (!selectedRoute) {
      setRouteCustomerCount(0);
      return;
    }
    let cancelled = false;
    (async () => {
      let list = routeCustomersCacheRef.current.get(selectedRoute.value);
      if (!list) {
        try {
          const data = await api.listHistoryCustomers(selectedRoute.value);
          list = data.map((c) => ({ value: c.id, label: `${c.id} — ${c.display}` }));
          routeCustomersCacheRef.current.set(selectedRoute.value, list);
        } catch {
          list = [];
        }
      }
      if (cancelled) return;
      setRouteCustomerCount(list.length);
      setSelectedCustomer((prev) =>
        prev && list!.some((c) => c.value === prev.value) ? prev : null
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedRoute]);

  // AsyncSelect loader. For the route case we fetch once per route (cached in
  // the ref above) and filter in-memory — one network call per route change,
  // zero per keystroke. For the no-route case we hit the backend search per
  // input (debounced by AsyncSelect) so the rep can find any customer.
  const loadCustomerOptions = useCallback(
    async (input: string): Promise<Option[]> => {
      const term = input.trim().toLowerCase();
      if (selectedRoute) {
        let list = routeCustomersCacheRef.current.get(selectedRoute.value);
        if (!list) {
          try {
            const data = await api.listHistoryCustomers(selectedRoute.value);
            list = data.map((c) => ({ value: c.id, label: `${c.id} — ${c.display}` }));
            routeCustomersCacheRef.current.set(selectedRoute.value, list);
          } catch {
            return [];
          }
        }
        return term ? list.filter((o) => o.label.toLowerCase().includes(term)) : list;
      }
      try {
        const data = await api.searchCustomers(term, 50);
        return data.map((c) => ({ value: c.account, label: `${c.account} — ${c.name}` }));
      } catch {
        return [];
      }
    },
    [selectedRoute],
  );

  useEffect(() => {
    // A supervisor switched warehouse with this customer open: reload the
    // per-warehouse data (suggestions, deal items, prices) but keep the
    // order being built — its lines are moved + re-priced by
    // useMoveLinesOnWarehouseSwitch, and its draft / header stay.
    const warehouseOnly = !!selectedCustomer && loadedWarehouse.current !== defaultWarehouseCode;
    loadedWarehouse.current = defaultWarehouseCode;
    if (!selectedCustomer) {
      setOrders([]);
      setSuggestions([]);
      setWeekTargets([]);
      setPackSizes(new Map());
      setPriceSources(new Map());
      setNewDealStocks(new Set());
      setCustomerDetail(null);
      setDraftLines([]);
      setDraftId(null);
      setDraftHeader(null);
      setDraftSavedAt(null);
      headerRef.current = null;
      restoreRef.current = null;
      setRestoringDraft(null);
      setIsLoadingOrders(false);
      setOpenedCategories(new Set());
      setPickedCategories(null);
      setBlockedPick(null);
      setContinueBlockMsg(null);
      return;
    }
    // Reopening a draft for this customer? Its lines / header come back once
    // the customer has loaded (below).
    const restoring =
      !warehouseOnly && restoreRef.current?.customer_account === selectedCustomer.value
        ? restoreRef.current
        : null;
    if (!warehouseOnly) {
      restoreRef.current = null;
      if (!restoring) setRestoringDraft(null);
      setDraftId(null);
      setDraftHeader(null);
      setDraftSavedAt(null);
      headerRef.current = null;
      // Fresh customer — rep hasn't reviewed any categories yet.
      setOpenedCategories(new Set());
      setPickedCategories(null);
      setBlockedPick(null);
      setContinueBlockMsg(null);
    }

    // Cleared or changed while this load was in flight: drop its results
    // (otherwise the old customer's history shows with nobody selected).
    let cancelled = false;
    (async () => {
      setIsLoadingOrders(true);
      setError(null);
      try {
        const [ordersData, suggestionsData, detail, dealItems, weekTargetsData] = await Promise.all([
          api.listHistoryOrders(selectedCustomer.value),
          // record=true: this presentation is persisted so the rep's
          // accept / modify / reject decision is captured on save.
          api.listOrderSuggestions(selectedCustomer.value, sessionDate!, undefined, undefined, defaultWarehouseCode, true),
          api.getCustomer(selectedCustomer.value).catch(() => null),
          api
            .listCustomerDealItems(selectedCustomer.value, sessionDate!, defaultWarehouseCode)
            .catch(() => []),
          // Targets are an add-on — never let them block the screen.
          api.listWeekTargets(selectedCustomer.value, sessionDate!).catch(() => [] as WeekTarget[]),
        ]);
        if (cancelled) return;

        // Inject synthetic 0-qty "orders" for dealed stocks the customer
        // has never purchased, so the HistoryGrid still surfaces them
        // (with their category + deal badge) and the rep can offer them.
        const stocksInHistory = new Set<string>();
        ordersData.forEach((o) =>
          o.items.forEach((it) => it.stockCode && stocksInHistory.add(it.stockCode)),
        );
        const todayIso = today();
        // Targeted stocks the customer has never bought (e.g. a launch push)
        // also need a grid row, otherwise the suggestion has nowhere to show.
        // The row's description must match the suggestion's so the
        // productKey lookup lines up.
        const targetOnly = suggestionsData.filter(
          (s) => s.source === "TARGET" && !stocksInHistory.has(s.stock_code),
        );
        const targetDesc = new Map(targetOnly.map((s) => [s.stock_code, s.description]));
        const dealOnlyOrders = dealItems
          .filter((d) => d.stock_code && !stocksInHistory.has(d.stock_code))
          .map((d, i) => ({
            orderNum: `__deal_${d.stock_code}_${i}`,
            orderDate: todayIso,
            route: "",
            customerName: "",
            items: [
              {
                stockCode: d.stock_code,
                description: targetDesc.get(d.stock_code) ?? d.description,
                category: d.category,
                quantity: 0,
                exclAmount: 0,
                vat: 0,
                inclAmount: 0,
                onOrder: false,
              },
            ],
            itemCount: 1,
            totalQuantity: 0,
            totalExclAmount: 0,
            totalVat: 0,
            totalInclAmount: 0,
          }));

        const dealStocks = new Set(dealOnlyOrders.map((o) => o.items[0].stockCode));
        const targetOnlyOrders = targetOnly
          .filter((s) => !dealStocks.has(s.stock_code))
          .map((s, i) => ({
            orderNum: `__target_${s.stock_code}_${i}`,
            orderDate: todayIso,
            route: "",
            customerName: "",
            items: [
              {
                stockCode: s.stock_code,
                description: s.description,
                category: s.category,
                quantity: 0,
                exclAmount: 0,
                vat: 0,
                inclAmount: 0,
                onOrder: false,
              },
            ],
            itemCount: 1,
            totalQuantity: 0,
            totalExclAmount: 0,
            totalVat: 0,
            totalInclAmount: 0,
          }));

        setOrders([...ordersData, ...dealOnlyOrders, ...targetOnlyOrders]);
        setSuggestions(suggestionsData);
        setWeekTargets(weekTargetsData);
        setCustomerDetail(detail);
        setNewDealStocks(
          new Set(dealOnlyOrders.map((o) => o.items[0].stockCode)),
        );

        // When the customer carries an AR route and the dropdown isn't already
        // on it, snap the Route selector to match. The route-watching effect
        // below is adjusted so it won't clear the just-picked customer.
        if (detail?.route && detail.route !== selectedRoute?.value) {
          const match = routes.find((r) => r.value === detail.route);
          if (match) setSelectedRoute(match);
        }

        const codes = new Set<string>();
        suggestionsData.forEach((s) => codes.add(s.stock_code));
        ordersData.forEach((o) =>
          o.items.forEach((it) => it.stockCode && codes.add(it.stockCode))
        );
        // Deal-only stocks need pricing + source too so the Deal badge
        // and the resolved price flow through the same path as history.
        dealItems.forEach((d) => d.stock_code && codes.add(d.stock_code));
        if (codes.size > 0) {
          try {
            const map = await api.getPackSizes([...codes]);
            if (cancelled) return;
            // Seed with suggestion pack sizes (which the backend already snapped against)
            suggestionsData.forEach((s) => {
              if (s.pack_size) map[s.stock_code] = s.pack_size;
            });
            setPackSizes(new Map(Object.entries(map)));
          } catch {
            setPackSizes(new Map());
          }
          try {
            const priceMap = await api.getCustomerPrices(
              selectedCustomer.value,
              [...codes],
              sessionDate!,
              defaultWarehouseCode,
            );
            if (cancelled) return;
            const srcMap = new Map<string, string>();
            Object.entries(priceMap).forEach(([code, p]) => {
              if (p.source) srcMap.set(code, p.source);
            });
            setPriceSources(srcMap);
          } catch {
            setPriceSources(new Map());
          }
        } else {
          setPackSizes(new Map());
          setPriceSources(new Map());
        }

        if (restoring) {
          // The draft's lines, priced as they are today. If prices can't be
          // fetched the lines come back unpriced, which blocks Continue.
          const payload = readDraftPayload(restoring);
          const lines = await repriceLines(
            payload.lines, selectedCustomer.value, sessionDate!, defaultWarehouseCode,
          ).catch(() =>
            payload.lines.map((l) => ({
              ...l, unit_price: 0, unit_price_incl: 0, price_source: "None", price_locked: false, scheduled_change_id: null, scheduled_from: null,
              ...(defaultWarehouseCode && l.stock_code ? { warehouse_code: defaultWarehouseCode } : {}),
            })),
          );
          if (cancelled) return;
          setDraftLines(lines);
          setOpenedCategories(new Set(payload.openedCategories ?? []));
          setDraftId(restoring.id);
          setDraftHeader(payload.header ?? null);
          headerRef.current = payload.header ?? null;
          // Remount the finalize sheet so it picks up the draft's header.
          setFinalizeSessionKey((k) => k + 1);
        }
      } catch {
        if (!cancelled) setError("Failed to load history / suggestions.");
      } finally {
        if (!cancelled) {
          setIsLoadingOrders(false);
          setRestoringDraft(null);
        }
      }
    })();

    if (!warehouseOnly) setDraftLines([]);
    return () => {
      cancelled = true;
    };
    // defaultWarehouseCode: a supervisor switched warehouse — suggestions,
    // deal items and prices are per warehouse, so reload them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCustomer, sessionDate, defaultWarehouseCode]);

  // Suggestion quantities tick down live as the user drafts lines for the
  // same stock code. When the remaining suggestion reaches 0, the item drops
  // out of the map entirely so the row loses its blue "suggested" treatment —
  // visually signalling it's been fulfilled.
  const suggestionsMap = useMemo(() => {
    const draftQtyByStock = new Map<string, number>();
    draftLines.forEach((l) => {
      if (!l.stock_code) return;
      draftQtyByStock.set(
        l.stock_code,
        (draftQtyByStock.get(l.stock_code) || 0) + (l.quantity || 0)
      );
    });

    const m = new Map<string, OrderSuggestion>();
    suggestions.forEach((s) => {
      const drafted = draftQtyByStock.get(s.stock_code) || 0;
      const remaining = s.suggested_quantity - drafted;
      if (remaining > 0) {
        m.set(productKey(s.stock_code, s.description), {
          ...s,
          suggested_quantity: remaining,
        });
      }
    });
    return m;
  }, [suggestions, draftLines]);

  // Ids of every suggestion shown for this customer (recorded presentation).
  // Sent with the order so the backend can mark each one accepted /
  // modified / rejected. Empty array (not undefined) when nothing was
  // suggested, so manual-only orders are still recorded as MANUAL_ADD.
  const presentedSuggestionIds = useMemo(
    () =>
      suggestions
        .map((s) => s.suggestion_id)
        .filter((id): id is number => typeof id === "number"),
    [suggestions],
  );

  // Route progress counter shown at the top of the Customer picker. Total
  // comes from the route-customer-count state (populated once the list has
  // loaded). "Placed" uses the same fallback as the dropdown dot — any
  // customer with an Evolution order today counts as PLACED even without a
  // contact-log row (handles pre-feature orders and orders placed outside
  // this app). "Contacted" counts non-placed logged outcomes. The remainder
  // is "to call".
  const routeProgress = useMemo(() => {
    const route = selectedRoute?.value ?? null;
    const customerList = route
      ? routeCustomersCacheRef.current.get(route)
      : undefined;
    let placed = 0;
    let contacted = 0;
    (customerList ?? []).forEach((c) => {
      const outcome = contactOutcomes.get(c.value);
      const hasOrderToday = (ordersTodayMap.get(c.value) ?? 0) > 0;
      if (hasOrderToday || outcome === "PLACED") {
        placed += 1;
      } else if (outcome) {
        contacted += 1;
      }
    });
    const remaining = Math.max(0, routeCustomerCount - placed - contacted);
    return { total: routeCustomerCount, placed, contacted, remaining };
  }, [contactOutcomes, routeCustomerCount, ordersTodayMap, selectedRoute]);

  const defaultTaxTypeId = customerDetail?.default_tax_type_id ?? null;

  // stock_code → drafted qty. Powers the "This Order" column in the grid and
  // suppresses the problem-row highlight once a qty is on the draft.
  const draftQuantities = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of draftLines) {
      if (!l.stock_code) continue;
      m.set(l.stock_code, (m.get(l.stock_code) ?? 0) + (l.quantity || 0));
    }
    return m;
  }, [draftLines]);

  // Items the customer has purchased before. Picking one of these in the
  // Item Picker is blocked — the rep must go through the history grid so
  // they see the pattern, deals, and suggestion before adding.
  //
  // Mirrors the filter in `aggregateOrders` (utils/history.ts) that drops
  // crate and 999000 lines from the grid — otherwise their category would
  // appear in the "unopened" set but have no row for the rep to open,
  // locking the Continue button forever.
  const historyIndex = useMemo(() => {
    const stocks = new Set<string>();
    const stockToCategory = new Map<string, string>();
    for (const o of orders) {
      for (const l of o.items) {
        if (!l.stockCode) continue;
        if (isCrateStock(l.stockCode)) continue;
        stocks.add(l.stockCode);
        if (!stockToCategory.has(l.stockCode) && l.category) {
          stockToCategory.set(l.stockCode, l.category);
        }
      }
    }
    return { stocks, stockToCategory };
  }, [orders]);

  const addLine = useCallback(
    (line: DraftLine) => {
      // Already in the draft? Don't silently bump the quantity — a repeated
      // + click is almost always an accidental double-tap. Flash the row so
      // the rep can see it's theirs and adjust the qty in the draft panel.
      const existingIdx = draftLines.findIndex(
        (l) => l.stock_code === line.stock_code
      );
      if (existingIdx >= 0) {
        setFocusRowFlash((prev) => ({
          code: line.stock_code,
          bumpKey: (prev?.bumpKey ?? 0) + 1,
        }));
        return;
      }

      const targetIdx = draftLines.length;
      setDraftLines((prev) => {
        // Concurrent-safety re-check: if the state changed between the outer
        // check and this updater running, bail without duplicating.
        if (prev.some((l) => l.stock_code === line.stock_code)) return prev;
        return [...prev, line];
      });
      // New object identity each call so the panel's effect re-fires even when
      // targetIdx happens to be unchanged across repeated adds.
      setFocusTarget({ idx: targetIdx });

      // If the line arrives without a resolved price (bare / inventory-only
      // path) and we know the customer, fetch the current price and lock it.
      // Suggestions already come priced from the backend so this is a no-op
      // for them.
      const needsPrice =
        !line.price_locked && line.unit_price === 0 && !!line.stock_code;
      if (needsPrice && customerDetail?.account) {
        const account = customerDetail.account;
        const code = line.stock_code;
        api
          .getCustomerPrices(account, [code], sessionDate!, defaultWarehouseCode)
          .then((map) => {
            const p = map[code];
            // Store BOTH prices on the draft line — excl is the computational
            // invariant, incl is the exact Price List incl used by the
            // SalesOrderScreen's Tax Mode display. `resolvedPriceSource`
            // enforces the "zero price on a Price-List row = not found"
            // rule for non-crates.
            const excl = p?.excl_price ?? 0;
            const incl = p?.incl_price ?? 0;
            const source = resolvedPriceSource(code, excl, p?.source ?? null);
            setDraftLines((prev) =>
              prev.map((l) =>
                l.stock_code === code
                  ? {
                      ...l,
                      unit_price: excl,
                      unit_price_incl: incl,
                      price_source: source,
                      price_locked: excl > 0,
                      is_fallback_warehouse: p?.is_fallback_warehouse ?? false,
                      price_list_broken: p?.price_list_broken ?? false,
                      scheduled_change_id: p?.scheduled_change_id ?? null,
                      scheduled_from: p?.scheduled_from ?? null,
                    }
                  : l
              )
            );
          })
          .catch(() => {
            const source = resolvedPriceSource(code, 0, null);
            setDraftLines((prev) =>
              prev.map((l) =>
                l.stock_code === code
                  ? { ...l, price_source: source, price_locked: false, is_fallback_warehouse: false }
                  : l
              )
            );
          });
      }
    },
    [customerDetail?.account, draftLines]
  );

  const handleAddToOrder = useCallback(
    async (
      product: CategoryProduct,
      _category: string,
      suggestion: OrderSuggestion | undefined
    ) => {
      if (suggestion) {
        addLine(draftFromSuggestion(suggestion, defaultTaxTypeId, defaultWarehouseCode));
        return;
      }

      // Non-suggested item — fetch inventory for warehouse/tax info,
      // and default qty to last non-zero week's quantity.
      const weekKeys = Object.keys(product.weeks).sort();
      const lastNonZeroKey = [...weekKeys]
        .reverse()
        .find((k) => (product.weeks[k] || 0) > 0);
      const qty = lastNonZeroKey ? product.weeks[lastNonZeroKey] : 1;

      try {
        const results = await api.searchInventory(product.stockCode);
        const match =
          results.find((r) => r.code === product.stockCode) ?? results[0];
        if (match) {
          addLine(draftFromInventoryItem(match, qty, defaultTaxTypeId, defaultWarehouseCode));
          return;
        }
      } catch {
        /* fall through to bare add */
      }

      // Fallback: bare line the rep can complete manually.
      const pack = packSizes.get(product.stockCode) || 1;
      addLine({
        ...makeEmptyLine(defaultTaxTypeId),
        stock_code: product.stockCode,
        item_description: product.description,
        description: product.description,
        quantity: snapToPack(qty, pack),
        pack_size: pack,
      });
    },
    [addLine, defaultTaxTypeId, defaultWarehouseCode, packSizes]
  );

  const handleAddAllSuggested = useCallback(() => {
    // Iterate the live map (which has already subtracted drafted qty) so this
    // button only tops up the remaining suggestion instead of double-adding.
    suggestionsMap.forEach((s) => {
      addLine(draftFromSuggestion(s, defaultTaxTypeId, defaultWarehouseCode));
    });
  }, [suggestionsMap, addLine, defaultTaxTypeId, defaultWarehouseCode]);

  const handleUpdateLine = useCallback(
    (index: number, patch: Partial<DraftLine>) => {
      setDraftLines((prev) =>
        prev.map((l, i) => (i === index ? { ...l, ...patch } : l))
      );
    },
    []
  );

  const handleRemoveLine = useCallback((index: number) => {
    setDraftLines((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleClearAll = useCallback(() => setDraftLines([]), []);

  // Reopen a draft (from Drafts, the next-day prompt or the hint below):
  // select its customer; the customer effect restores the lines.
  useEffect(() => {
    if (!pendingDraft) return;
    const draft = pendingDraft;
    clearPendingDraft?.();
    const option: Option = {
      value: draft.customer_account,
      label: `${draft.customer_account} — ${draft.customer_name}`,
    };
    const go = () => {
      restoreRef.current = draft;
      setRestoringDraft(draft);
      setFinalizeOpen(false);
      setSelectedCustomer(option);
    };
    // Same customer already open: no "what happened?" prompt for it.
    if (selectedCustomer?.value === draft.customer_account) go();
    else tryLeaveCurrentCustomer(go);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingDraft]);

  const handleSaveDraft = useCallback(async () => {
    if (!customerDetail) return;
    const filled = draftLines.filter((l) => l.stock_code);
    if (filled.length === 0) return;
    // Same gate as Continue: no draft while the customer's DC doesn't match.
    const dcBlock = dcMismatchMessage(customerDetail, defaultWarehouseCode, rights);
    if (dcBlock) {
      setContinueBlockMsg(dcBlock.replace("before placing the order", "before saving a draft"));
      return;
    }
    setSavingDraft(true);
    setError(null);
    try {
      const saved = await saveDraftWithConfirm({
        id: draftId,
        source: "ORDER_ASSISTANT",
        customer_account: customerDetail.account,
        customer_name: customerDetail.name,
        line_count: filled.length,
        total_incl: orderTotals(filled, taxTypes, "Inclusive", headerRef.current?.documentDiscount ?? 0).incl,
        payload: {
          version: 1,
          header: headerRef.current,
          lines: filled,
          openedCategories: [...openedCategories],
        },
      });
      if (saved) {
        setDraftId(saved.id);
        setDraftSavedAt(new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
      }
    } catch (e) {
      setError(extractErrorMsg(e, "Could not save the draft"));
    } finally {
      setSavingDraft(false);
    }
  }, [customerDetail, draftLines, draftId, taxTypes, openedCategories, defaultWarehouseCode, rights]);

  // Another draft of this agent for the customer that's open (not the one
  // being continued): offer to open it instead of starting over.
  const otherDraft = useMemo(
    () =>
      selectedCustomer
        ? drafts.find(
            (d) => d.customer_account === selectedCustomer.value
              && d.id !== draftId && d.id !== restoringDraft?.id,
          ) ?? null
        : null,
    [drafts, selectedCustomer, draftId, restoringDraft],
  );

  const handleAddItem = useCallback(
    (item: InventoryItem) => {
      // Enforce "add in-history items from the history grid". The point of
      // the app is that reps review each customer's purchase cadence before
      // adding — the picker is only for genuinely new products.
      if (historyIndex.stocks.has(item.code)) {
        const category = historyIndex.stockToCategory.get(item.code) ?? "";
        setBlockedPick({ code: item.code, description: item.description, category });
        if (category) {
          setPickedCategories((prev) => {
            const next = new Set(prev ?? []);
            next.add(category);
            return next;
          });
          setFocusCategory((prev) => ({
            name: category,
            bumpKey: (prev?.bumpKey ?? 0) + 1,
          }));
          setFocusStockCode((prev) => ({
            code: item.code,
            bumpKey: (prev?.bumpKey ?? 0) + 1,
          }));
        }
        return;
      }
      // New product — safe to add straight from the picker.
      // Crates get a default qty of 1 so the Continue gate doesn't grey out:
      // regular items are added at qty 0 by design (rep must set it from the
      // history pattern), but crates aren't in history and nothing else
      // would populate the qty — leaving it 0 would strand the rep.
      const defaultQty = isCrateStock(item.code) ? 1 : 0;
      addLine(draftFromInventoryItem(item, defaultQty, defaultTaxTypeId, defaultWarehouseCode));
      setBlockedPick(null);
    },
    [addLine, defaultTaxTypeId, defaultWarehouseCode, historyIndex]
  );

  // Record the category as reviewed and drop it from the "needs attention"
  // set so the blue highlight disappears automatically.
  const handleCategoryOpened = useCallback((name: string) => {
    setOpenedCategories((prev) => {
      if (prev.has(name)) return prev;
      const next = new Set(prev);
      next.add(name);
      return next;
    });
    setPickedCategories((prev) => {
      if (!prev || !prev.has(name)) return prev;
      const next = new Set(prev);
      next.delete(name);
      return next.size > 0 ? next : null;
    });
    setContinueBlockMsg(null);
  }, []);

  // Categories the Continue gate requires the rep to open. Must be
  // the exact set the HistoryGrid displays — otherwise the gate can
  // demand an "unopenable" category (one that historyIndex knows
  // about but the grid never renders because of filtering / empty-
  // category "Uncategorized" bucketing). Deriving from the same
  // `aggregateOrders` call the grid uses keeps the two in lockstep.
  const displayedCategories = useMemo(
    () => Object.keys(aggregateOrders(orders).categories),
    [orders],
  );
  const unopenedCategories = useMemo(
    () => displayedCategories.filter((c) => !openedCategories.has(c)),
    [displayedCategories, openedCategories],
  );

  const handleContinue = useCallback(() => {
    if (!customerDetail || draftLines.length === 0) return;
    // Gate: the customer's DC (card) must be the warehouse we capture from.
    const dcBlock = dcMismatchMessage(customerDetail, defaultWarehouseCode, rights);
    if (dcBlock) {
      setContinueBlockMsg(dcBlock);
      return;
    }
    // Gate: the rep must have opened every category in the customer's
    // history at least once before placing the order. The blue highlight
    // on each unopened category points them at what's left to review.
    if (unopenedCategories.length > 0) {
      setPickedCategories(new Set(unopenedCategories));
      setFocusCategory((prev) => ({
        name: unopenedCategories[0],
        bumpKey: (prev?.bumpKey ?? 0) + 1,
      }));
      setContinueBlockMsg(
        unopenedCategories.length === 1
          ? "Review the highlighted category before continuing."
          : `Review the ${unopenedCategories.length} highlighted categories before continuing.`,
      );
      return;
    }
    setContinueBlockMsg(null);
    setFinalizeOpen(true);
  }, [customerDetail, draftLines.length, unopenedCategories, defaultWarehouseCode, rights]);

  const handleFinalizeClose = useCallback(() => setFinalizeOpen(false), []);

  // Fetch all unprocessed orders (any date, DocState=1) for the selected
  // customer. Runs when the customer changes so the pill count next to
  // "Existing orders" is ready the moment the credit area renders. Also
  // callable after a cancel so the modal + badge drop the vanished order.
  const refreshUnprocessedOrders = useCallback(async () => {
    if (!selectedCustomer) {
      setUnprocessedOrders([]);
      return;
    }
    try {
      const data = await api.searchSalesOrders({
        account: selectedCustomer.value,
        states: [1],
      });
      setUnprocessedOrders(data);
    } catch {
      setUnprocessedOrders([]);
    }
  }, [selectedCustomer]);

  useEffect(() => {
    refreshUnprocessedOrders();
  }, [refreshUnprocessedOrders]);

  // Keep the Order Assistant in sync with cross-user / cross-tab changes:
  //   • `orders:mutated` fires from this app whenever an order is created,
  //     updated, cancelled, or has its delivery date changed.
  //   • `focus` catches the "another rep cancelled while I was elsewhere"
  //     case — tabbing back to the window re-fetches everything, at most
  //     once per 30 s (reps alt-tab to Evolution constantly).
  const refreshAll = useCallback(() => {
    refreshOrdersToday();
    refreshUnprocessedOrders();
  }, [refreshOrdersToday, refreshUnprocessedOrders]);
  useEffect(() => {
    window.addEventListener("orders:mutated", refreshAll);
    return () => window.removeEventListener("orders:mutated", refreshAll);
  }, [refreshAll]);
  useFocusRefresh(refreshAll);

  const handleFinalizePlaced = useCallback(() => {
    // Hard reset after a successful placement — close the finalize sheet and
    // clear BOTH the route and customer selections so the rep lands on a
    // fully fresh start. Clearing the customer cascades (via effect) to
    // reset orders, suggestions, customerDetail and draftLines.
    //
    // The outcome modal normally fires when a customer is deselected; mark
    // this leave as skip-worthy so it doesn't ask "what happened?" right
    // after the agent placed the order. PLACED is written server-side.
    skipNextLeaveModalRef.current = true;
    setFinalizeOpen(false);
    setSelectedCustomer(null);
    setSelectedRoute(null);
    // Bump session key so the finalize modal remounts fresh next time (dates,
    // description, discount reset to defaults).
    setFinalizeSessionKey((k) => k + 1);
    // Refresh the "orders today" badges + the dropdown dots so the just-placed
    // order shows up as green next to the customer immediately.
    refreshOrdersToday();
    refreshContactOutcomes();
    // No second success modal — SalesOrderScreen already showed one with the
    // actual order number before it fired onPlaced.
  }, [refreshOrdersToday, refreshContactOutcomes]);

  const handleOutcomeSubmit = useCallback(
    async (sub: ContactOutcomeSubmission) => {
      if (!pendingLeave) return;
      setIsSavingOutcome(true);
      setOutcomeError(null);
      try {
        await api.logContactOutcome({
          customer_account: pendingLeave.customer.value,
          route_code: selectedRoute?.value ?? null,
          outcome: sub.outcome,
          note: sub.note || null,
          follow_up_date: sub.follow_up_date || null,
          // The session date is the delivery date the rep is prepping
          // for. Stamping it onto the row lets the Deliveries report
          // filter by delivery day (not call day) — so a NO_ORDER logged
          // today for a tomorrow-delivery call list shows up when the
          // report is scoped to tomorrow.
          delivery_date: sessionDate ?? null,
        });
        // Bump the performance strip — a new call → distinct-customer
        // count could tick up. Order save already dispatches the
        // orders:mutated event the strip listens to separately.
        notifyPerformanceRefresh();
      } catch (e: any) {
        // Keep the modal open so the agent can see what failed and retry.
        // The most common cause is the backend's SQL login not having
        // INSERT on [SOAssistant].dbo._tb_SOCustomerContactLog — surface
        // the actual server message so the admin can fix it.
        const detail =
          e?.response?.data?.detail ??
          e?.message ??
          "Save failed. Try again or press 'Opened by mistake' to exit.";
        setOutcomeError(String(detail));
        setIsSavingOutcome(false);
        return;
      }
      setIsSavingOutcome(false);
      const proceed = pendingLeave.proceed;
      setPendingLeave(null);
      refreshContactOutcomes();
      proceed();
    },
    [pendingLeave, selectedRoute, refreshContactOutcomes],
  );

  const handleOutcomeMistake = useCallback(() => {
    if (!pendingLeave) return;
    const proceed = pendingLeave.proceed;
    setPendingLeave(null);
    setOutcomeError(null);
    proceed();
  }, [pendingLeave]);

  return (
    <div className="h-full bg-gray-50 p-2 flex flex-col">
      {pendingLeave && (
        <ContactOutcomeModal
          customerLabel={pendingLeave.customer.label}
          isSaving={isSavingOutcome}
          errorMessage={outcomeError}
          onSubmit={handleOutcomeSubmit}
          onMistake={handleOutcomeMistake}
        />
      )}

      {pendingCustomerPick && (
        <div className="fixed inset-0 z-50 bg-black bg-opacity-30 flex items-center justify-center p-4">
          <div className="bg-white rounded shadow-lg max-w-md w-full p-4">
            <h3 className="font-semibold text-gray-900 text-sm mb-2">
              Customer Already Has Orders Today
            </h3>
            <p className="text-sm text-gray-700 mb-4">
              <strong>{pendingCustomerPick.label}</strong> already has{" "}
              <strong>{ordersTodayMap.get(pendingCustomerPick.value) ?? 0}</strong>{" "}
              order(s) placed today. Do you want to place another one?
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setPendingCustomerPick(null)}
                className="px-3 py-1 text-sm border border-gray-300 rounded hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setSelectedCustomer(pendingCustomerPick);
                  setPendingCustomerPick(null);
                }}
                className="px-3 py-1 text-sm bg-blue-600 text-white rounded hover:bg-blue-700"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {showUnprocessed && selectedCustomer && (
        <OrdersModal
          customer={{
            id: selectedCustomer.value,
            display: selectedCustomer.label.replace(/^[^—]+—\s*/, ""),
          }}
          date="all unprocessed"
          orders={unprocessedOrders}
          isLoading={false}
          onClose={() => setShowUnprocessed(false)}
          onViewOrder={(no) => setViewingSummaryOf(no)}
        />
      )}

      {viewingSummaryOf && (
        <OrderSummaryModal
          orderNo={viewingSummaryOf}
          onClose={() => setViewingSummaryOf(null)}
          onEdit={
            onOpenOrder
              ? (no) => {
                  onOpenOrder(no);
                  setViewingSummaryOf(null);
                  setShowUnprocessed(false);
                }
              : undefined
          }
          onCancel={() => {
            setViewingSummaryOf(null);
            setShowUnprocessed(false);
            // Refresh everything the cancelled order touches so the UI drops
            // it immediately: the unprocessed list / badge for this customer,
            // and the "orders today" map (which may have included it).
            refreshUnprocessedOrders();
            refreshOrdersToday();
          }}
          onDeliveryDateChanged={() => {
            // Delivery date change doesn't move the order out of
            // Unprocessed, so just refresh the lists that display the date.
            refreshUnprocessedOrders();
          }}
        />
      )}

      <div className="max-w-[1600px] mx-auto w-full flex-1 min-h-0 flex flex-col gap-2">
        {/* Top row: Route + Customer pickers inlined into the Performance
            strip (today / week / month cards). The pickers are the compact
            versions — single row each, no header labels, tight padding —
            so everything fits on one row at normal screen widths. */}
        <div className="flex-shrink-0">
          <PerformanceStrip
            leading={
              <>
                {/* flex-1 + min-w so these two pickers absorb whatever
                    horizontal space is left after the cards + pinned
                    targets lay out — the strip auto-wraps on narrow
                    viewports via `flex-wrap`. basis-0 keeps the two
                    pickers equal-width when they're on the same row. */}
                <div className="bg-white rounded border p-1.5 shadow-sm flex-1 basis-0 min-w-[200px] flex flex-col justify-center">
                  <div className="text-[9px] uppercase tracking-wide text-gray-500 font-semibold flex items-center gap-1 mb-1">
                    <Truck className="w-3 h-3 text-blue-600" />
                    Route
                  </div>
                  <Select
                    options={routes}
                    value={selectedRoute}
                    onChange={(opt) => {
                      const next = opt as Option | null;
                      // Switching away from a route with an opened
                      // customer → force an outcome entry (or an "opened
                      // by mistake" escape) before the switch takes
                      // effect. Clearing the route also clears the
                      // customer, so the same gate applies.
                      const byKey = Date.now() - routeKeyAt.current < 500;
                      tryLeaveCurrentCustomer(() => {
                        if (next && byKey) focusCustomerNext.current = true;
                        setSelectedRoute(next);
                        if (!next) setSelectedCustomer(null);
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Tab") routeKeyAt.current = Date.now();
                    }}
                    placeholder="Search..."
                    isDisabled={isLoadingRoutes}
                    isLoading={isLoadingRoutes}
                    styles={selectStyles}
                    isSearchable
                    isClearable
                  />
                </div>

                <div className="bg-white rounded border p-1.5 shadow-sm flex-1 basis-0 min-w-[200px] flex flex-col justify-center">
                  <div className="text-[9px] uppercase tracking-wide text-gray-500 font-semibold flex items-center gap-1 mb-1">
                    <Users className="w-3 h-3 text-green-600" />
                    Customer
                  </div>
                  <AsyncSelect
                    ref={customerSelectRef}
                    key={selectedRoute?.value ?? "all"}
                    cacheOptions={!!selectedRoute}
                    defaultOptions
                    loadOptions={loadCustomerOptions}
                    value={selectedCustomer}
                    styles={{
                      ...selectStyles,
                      option: (base: any, state: any) => {
                        const account = (state.data as Option).value;
                        const outcome = contactOutcomes.get(account);
                        const hasOrderToday = (ordersTodayMap.get(account) ?? 0) > 0;
                        const tint = tintForOutcome(outcome, hasOrderToday, state.isFocused);
                        return {
                          ...selectStyles.option(base, state),
                          backgroundColor: tint,
                        };
                      },
                    }}
              onChange={(opt) => {
                const next = opt as Option | null;
                if (next && next.value === selectedCustomer?.value) return;
                tryLeaveCurrentCustomer(() => {
                  if (!next) {
                    setSelectedCustomer(null);
                    setSelectedRoute(null);     // clearing the customer also clears the route
                    return;
                  }
                  const count = ordersTodayMap.get(next.value) ?? 0;
                  if (count > 0 && next.value !== selectedCustomer?.value) {
                    setPendingCustomerPick(next);
                    return;
                  }
                  setSelectedCustomer(next);
                });
              }}
              formatOptionLabel={(opt) => {
                const o = opt as Option;
                const outcome = contactOutcomes.get(o.value);
                const hasOrderToday = (ordersTodayMap.get(o.value) ?? 0) > 0;
                const dot = outcomeDot(outcome, hasOrderToday);
                const isGreen = hasOrderToday || outcome === "PLACED";
                return (
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="flex-shrink-0 inline-block w-2.5 h-2.5 rounded-full"
                      style={{ backgroundColor: dot.color }}
                      aria-label={dot.label}
                    />
                    <span className="truncate">{o.label}</span>
                    {isGreen && (
                      <Check
                        className="flex-shrink-0 w-5 h-5 text-emerald-600 ml-auto"
                        strokeWidth={3.5}
                        aria-label="Order placed today"
                      />
                    )}
                  </div>
                );
              }}
                    placeholder={
                      selectedRoute ? "Search customer in route..." : "Search any customer..."
                    }
                    isClearable
                  />
                </div>
              </>
            }
          />
        </div>

        {/* Top strip: route progress + this customer's saved draft, each as
            wide as its content. */}
        {(routeProgress.total > 0 || restoringDraft || (otherDraft && onOpenDraft)) && (
          <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
          {/* Route progress chips moved out of the Customer header — now
              their own compact strip, only shown when a route is selected. */}
          {routeProgress.total > 0 && (
            <div className="bg-white rounded border shadow-sm px-2 py-1 flex items-center gap-3 text-xs text-gray-700 flex-shrink-0 w-fit">
              <span className="text-[10px] uppercase tracking-wide text-gray-500 font-semibold">
                Route progress
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                {routeProgress.placed} placed
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-amber-500" />
                {routeProgress.contacted} contacted
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-red-500" />
                {routeProgress.remaining} to call
              </span>
            </div>
          )}

          {restoringDraft && (
            <div className="px-2 py-1 bg-blue-50 border border-blue-200 text-blue-800 rounded flex items-center gap-2 text-xs flex-shrink-0 w-fit">
              <span className="inline-block w-3 h-3 rounded-full border-2 border-blue-300 border-t-blue-700 animate-spin" />
              Loading draft…
            </div>
          )}
          {!restoringDraft && otherDraft && onOpenDraft && (
            <div className="px-2 py-1 bg-amber-50 border border-amber-300 text-amber-900 rounded flex items-center gap-2 text-xs flex-shrink-0 w-fit">
              <FileClock className="w-3.5 h-3.5 flex-shrink-0" />
              <span>
                You have a draft for this customer ({otherDraft.line_count} line
                {otherDraft.line_count === 1 ? "" : "s"}, saved {draftSavedLabel(otherDraft)}).
              </span>
              <button
                className="px-2 py-0.5 rounded bg-amber-600 text-white font-semibold hover:bg-amber-700"
                onClick={() => onOpenDraft(otherDraft)}
              >
                Open draft
              </button>
            </div>
          )}

          </div>
        )}

        {customerDetail && (
          <CustomerContactStrip
            customer={customerDetail}
            onUpdated={setCustomerDetail}
          />
        )}
        <WarehouseMismatchBanner
          customer={customerDetail}
          onCustomerUpdated={setCustomerDetail}
          onPickAnother={() => {
            // Nothing was done with this customer: skip the call-outcome prompt.
            skipNextLeaveModalRef.current = true;
            setSelectedCustomer(null);
          }}
        />

        {error && (
          <div className="p-1 bg-red-100 border border-red-300 text-red-800 rounded flex items-center text-xs flex-shrink-0">
            <XCircle className="w-3 h-3 mr-1 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Split pane: history grid | draft */}
        {/* grid-rows-[minmax(0,1fr)] pins the single row to the available
            height. Without it the implicit row is content-sized, so a long
            draft grows the row past the viewport and pushes the Continue
            button below the fold. */}
        <div className="grid grid-cols-[1fr_380px] grid-rows-[minmax(0,1fr)] gap-2 flex-1 min-h-0">
          <HistoryGrid
            orders={orders}
            isLoading={isLoadingOrders}
            emptyMessage={
              selectedCustomer
                ? "No history for this customer"
                : selectedRoute
                ? "Select a customer to see suggestions"
                : "Select a route to begin"
            }
            suggestions={suggestionsMap}
            priceSources={priceSources}
            newDealStocks={newDealStocks}
            onAddToOrder={handleAddToOrder}
            onAddAllSuggested={handleAddAllSuggested}
            draftQuantities={draftQuantities}
            focusCategory={focusCategory ?? undefined}
            focusStockCode={focusStockCode ?? undefined}
            pickedCategories={pickedCategories}
            onCategoryOpened={handleCategoryOpened}
            heightStyle="100%"
          />

          <div className="h-full min-h-0">
            <DraftOrderPanel
              customer={customerDetail}
              lines={draftLines}
              onUpdateLine={handleUpdateLine}
              onRemoveLine={handleRemoveLine}
              onClearAll={handleClearAll}
              onAddItem={handleAddItem}
              onContinue={handleContinue}
              onSaveDraft={handleSaveDraft}
              savingDraft={savingDraft}
              draftSavedAt={draftSavedAt}
              isDraft={draftId != null}
              taxTypes={taxTypes}
              focusTarget={focusTarget}
              unprocessedCount={unprocessedOrders.length}
              unprocessedWorstTier={worstDeliveryTier(unprocessedOrders, today())}
              onShowUnprocessed={() => setShowUnprocessed(true)}
              blockedPick={blockedPick}
              onDismissBlocked={() => setBlockedPick(null)}
              continueBlockMsg={continueBlockMsg}
              onDismissContinueBlock={() => setContinueBlockMsg(null)}
              focusRowFlash={focusRowFlash}
              weekTargets={weekTargets}
            />
          </div>
        </div>

        {customerDetail && (
          <div
            className="modal-backdrop modal-backdrop--sheet"
            style={{ display: finalizeOpen ? "flex" : "none" }}
          >
            <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
              <SalesOrderScreen
                key={`${customerDetail.account}-${finalizeSessionKey}`}
                initialCustomer={customerDetail}
                controlledLines={draftLines}
                onControlledLinesChange={setDraftLines}
                suggestionIds={presentedSuggestionIds}
                source="ORDER_ASSISTANT"
                draftId={draftId}
                initialHeader={draftHeader}
                onHeaderChange={(h) => {
                  headerRef.current = h;
                }}
                onDraftSaved={(d) => {
                  setDraftId(d.id);
                  setDraftSavedAt(new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
                }}
                draftExtra={() => ({ openedCategories: [...openedCategories] })}
                lockedCustomer
                hideOpenButton
                onClose={handleFinalizeClose}
                onPlaced={handleFinalizePlaced}
              />
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
