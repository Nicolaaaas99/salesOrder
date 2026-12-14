import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Bell, HeartHandshake, Plus, RefreshCw, Scale, Search, Tags, Zap } from "lucide-react";
import { Toast } from "./Toast";
import { api, type MyBadges } from "../api/client";
import type { PriceBatchSummary, PriceListOption, PricingStatus } from "../api/types";
import { extractErrorMsg } from "../utils/format";
import { defaultEvoDate, nextBusinessDay, today } from "../utils/date";
import { DateInput } from "./DateInput";
import { confirmDialog } from "./ConfirmDialog";
import { PriceBatchEditor } from "./PriceBatchEditor";
import {
  PriceEnquiry,
  PriceListList,
  PriceListScreen,
  initialEnquiry,
  openPriceList,
  type EnquiryState,
  type PriceListState,
} from "./PriceEnquiry";
import { TabBtn } from "./deals/DealsScreen";
import { CountBadge } from "./CountBadge";
import { ProposalsTab } from "./proposals/ProposalsTab";
import { PriceReviewScreen } from "./PriceReviewScreen";
import { PriceAlertsScreen, type PriceAlertsTab } from "./PriceAlertsScreen";
import { OrderImportScreen } from "./OrderImportScreen";
import { DealsScreen } from "./deals/DealsScreen";
import { DealLoadEditor } from "./deals/DealLoadEditor";
import { HubCard } from "./SalesOrderTab";
import { useAuth } from "../context/AuthContext";
import { backdropClose } from "../utils/backdrop";

/**
 * Pricing tab: a landing page with a card per area, each behind an access
 * right (Users & Roles): Price batches + Price alerts ("pricing.draft";
 * "pricing.approve" also approves / schedules), Price review
 * ("pricereview.own" = own imports, "pricereview.approve" = all).
 *
 * Price-list changes are captured as BATCHES: an effective date, one or more
 * price lists side by side, and a unit or pack price per item. A scheduled
 * batch is charged by the app for deliveries on/after its effective date
 * straight away, and written to Evolution on the day (SQL Agent job 00:05,
 * the backend's start-up, or "Apply now" here).
 *
 * PERFORMANCE: loads on open / Refresh only — no timers.
 */
type Filter = "open" | "APPLIED" | "CANCELLED" | "all";
type Section = "home" | "batches" | "review" | "alerts" | "deals" | "enquiry";
type BatchTab = "batches" | "lists" | "propdocs";

/** Same limit as the backend (services/price_lists.py MAX_LISTS_PER_BATCH). */
export const MAX_LISTS_PER_BATCH = 8;

export function PricingScreen({
  onOpenOrder,
  badges,
}: {
  onOpenOrder?: (orderNo: string) => void;
  /** Imports / batches waiting (badges on the cards). */
  badges?: MyBadges;
} = {}) {
  const { can } = useAuth();
  const canManage = can("pricing.draft");
  const canApprove = can("pricing.approve");
  const reviewsAll = can("pricereview.approve");
  const canReview = reviewsAll || can("pricereview.own");
  const canDeals = can("deals.draft");
  const dealBadge = (badges?.deals_to_approve ?? 0) + (badges?.deals_sent_back ?? 0);
  const batchBadge = (badges?.batches_to_approve ?? 0) + (badges?.batches_sent_back ?? 0);
  const [section, setSection] = useState<Section>("home");
  const [openId, setOpenId] = useState<number | null>(null);
  const [reviewId, setReviewId] = useState<number | null>(null);
  const [listKey, setListKey] = useState(0);
  // Where the batch editor's Back goes (the batch list, or Price alerts).
  const [batchFrom, setBatchFrom] = useState<Section>("batches");
  const [reviewKey, setReviewKey] = useState(0);
  // The Price Alerts tab, kept here so Back from a batch opened there
  // (e.g. "Fix in a price batch" on Warehouse Prices) returns to it.
  const [alertsTab, setAlertsTab] = useState<PriceAlertsTab>("open");
  const [dealLoadId, setDealLoadId] = useState<number | null>(null);
  // Price Enquiry (2026-12-09, own card): its state is kept here so Back
  // from a batch / contract opened there returns to the same enquiry.
  const [enquiry, setEnquiry] = useState<EnquiryState>(initialEnquiry);
  const [enquiryContract, setEnquiryContract] = useState<{ id: number; lines?: number[] } | null>(null);
  // Price Batches' two tabs (2026-12-10, like Contracts / Deal Loads) and the
  // price list open from either place.
  const [batchTab, setBatchTab] = useState<BatchTab>("lists");
  const [plist, setPlist] = useState<PriceListState | null>(null);
  // The Proposal Document open on the Proposal Documents tab: kept here so
  // Back from a list / contract / batch opened from its lines returns to it.
  const [propDocId, setPropDocId] = useState<number | null>(null);
  // A contract opened from Price Enquiry, or from a Proposal Document's deal
  // line in Price Batches: Back returns there.
  if (enquiryContract != null && (section === "enquiry" || section === "batches") && canDeals) {
    return (
      <DealsScreen
        openContractId={enquiryContract.id}
        openContractLines={enquiryContract.lines}
        onBack={() => setEnquiryContract(null)}
        badges={{ to_approve: badges?.deals_to_approve ?? 0, sent_back: badges?.deals_sent_back ?? 0 }}
      />
    );
  }
  if (section === "review" && reviewId != null) {
    return (
      <div className="h-full overflow-y-auto">
        <OrderImportScreen
          key={`review-${reviewId}-${reviewKey}`}
          reviewId={reviewId}
          onBack={() => setReviewId(null)}
        />
      </div>
    );
  }
  // A deal load opened from Price Alerts ("Fix Our Price" / "in deal load
  // #"): Back returns to the same Price Alerts tab.
  if (dealLoadId != null && (section === "alerts" || section === "batches") && canDeals) {
    return (
      <DealLoadEditor
        loadId={dealLoadId}
        onBack={() => setDealLoadId(null)}
      />
    );
  }
  if (openId != null && (section === "batches" || section === "alerts" || section === "enquiry")) {
    return (
      <PriceBatchEditor
        batchId={openId}
        onOpenOrder={onOpenOrder}
        onBack={() => {
          setOpenId(null);
          setListKey((k) => k + 1);
          setSection(batchFrom);
        }}
      />
    );
  }
  // One price list: from Price Batches → Price Lists, or a price-list link
  // in Price Enquiry (Back returns there, like a contract opened from it).
  if (plist != null && (section === "batches" || section === "enquiry") && canManage) {
    return (
      <PriceListScreen
        key={plist.listId}
        state={plist}
        setState={(fn) => setPlist((s) => (s ? fn(s) : s))}
        backLabel={section === "enquiry" ? "Price Enquiry" : "Price Lists"}
        onBack={() => setPlist(null)}
        onOpenBatch={(id) => {
          setBatchFrom(section);
          setOpenId(id);
        }}
      />
    );
  }
  if (section === "batches" && canManage) {
    return (
      <div className="h-full overflow-y-auto">
        <BatchList
          key={listKey}
          canApprove={canApprove}
          onOpen={(id) => {
            setBatchFrom("batches");
            setOpenId(id);
          }}
          onBack={() => setSection("home")}
          tab={batchTab}
          onTab={setBatchTab}
          onOpenList={(id, code) => setPlist(openPriceList(id, code))}
          onOpenContract={canDeals ? (id) => setEnquiryContract({ id }) : undefined}
          onOpenDealLoad={canDeals ? setDealLoadId : undefined}
          propDocId={propDocId}
          onPropDoc={setPropDocId}
          badge={batchBadge}
        />
      </div>
    );
  }
  if (section === "enquiry" && canManage) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="screen">
          <div className="screen-header">
            <div className="screen-header-title">
              <button className="btn btn-ghost" onClick={() => setSection("home")} title="Back to Pricing">
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
              <h1>Price Enquiry</h1>
            </div>
          </div>
          <PriceEnquiry
            state={enquiry}
            setState={setEnquiry}
            onOpenBatch={(id) => {
              setBatchFrom("enquiry");
              setOpenId(id);
            }}
            onOpenContract={canDeals ? (id, lines) => setEnquiryContract({ id, lines }) : undefined}
            onOpenList={(id, code) => setPlist(openPriceList(id, code))}
          />
        </div>
      </div>
    );
  }
  if (section === "alerts" && canManage) {
    return (
      <PriceAlertsScreen
        tab={alertsTab}
        onTabChange={setAlertsTab}
        onBack={() => {
          setAlertsTab("open");
          setSection("home");
        }}
        onOpenOrder={onOpenOrder}
        onOpenBatch={(id) => {
          setBatchFrom("alerts");
          setOpenId(id);
        }}
        onOpenBatches={() => {
          setListKey((k) => k + 1);
          setSection("batches");
        }}
        onOpenDealLoad={canDeals ? setDealLoadId : undefined}
      />
    );
  }
  if (section === "deals" && canDeals) {
    return (
      <DealsScreen
        onBack={() => setSection("home")}
        badges={{ to_approve: badges?.deals_to_approve ?? 0, sent_back: badges?.deals_sent_back ?? 0 }}
        // A Proposal Document's list price / price batch opens in Price Batches.
        onOpenPriceList={
          canManage
            ? (id, code) => {
                setSection("batches");
                setBatchTab("propdocs");
                setPlist(openPriceList(id, code));
              }
            : undefined
        }
        onOpenPriceBatch={
          canManage
            ? (id) => {
                setSection("batches");
                setBatchTab("propdocs");
                setBatchFrom("batches");
                setOpenId(id);
              }
            : undefined
        }
      />
    );
  }
  if (section === "review" && canReview) {
    return (
      <div className="h-full overflow-y-auto">
        <PriceReviewScreen
          onBack={() => setSection("home")}
          onOpenReview={(id) => {
            setReviewKey((k) => k + 1);
            setReviewId(id);
          }}
        />
      </div>
    );
  }
  return (
    <div className="h-full bg-gray-50 overflow-y-auto">
      <div className="max-w-5xl mx-auto w-full p-6">
        <header className="mb-5">
          <h1 className="text-xl font-semibold text-gray-900">Pricing</h1>
          <p className="text-sm text-gray-600">Price list changes and price problems on orders.</p>
        </header>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {canManage && (
            <HubCard
              icon={<Tags className="w-6 h-6" />}
              iconClass="bg-blue-100 text-blue-700"
              title="Price Batches"
              badge={batchBadge}
              description={
                canApprove
                  ? "Draft, approve and schedule new price-list prices."
                  : "Draft new price-list prices and send them for approval."
              }
              onClick={() => setSection("batches")}
            />
          )}
          {canDeals && (
            <HubCard
              icon={<HeartHandshake className="w-6 h-6" />}
              iconClass="bg-emerald-100 text-emerald-700"
              title="Volume Discount Contracts"
              badge={dealBadge}
              description="Load and approve customer and group deals."
              onClick={() => setSection("deals")}
            />
          )}
          {canManage && (
            <HubCard
              icon={<Search className="w-6 h-6" />}
              iconClass="bg-sky-100 text-sky-700"
              title="Price Enquiry"
              description="An item's price on every price list and deal."
              onClick={() => setSection("enquiry")}
            />
          )}
          {canManage && (
            <HubCard
              icon={<Bell className="w-6 h-6" />}
              iconClass="bg-red-100 text-red-700"
              title="Price Alerts"
              badge={badges?.price_alerts ?? 0}
              description="Wrong prices on orders, invoices and price lists."
              onClick={() => setSection("alerts")}
            />
          )}
          {canReview && (
            <HubCard
              icon={<Scale className="w-6 h-6" />}
              iconClass="bg-violet-100 text-violet-700"
              title="Price Review"
              badge={badges?.reviews ?? 0}
              description={
                reviewsAll ? "Imported orders awaiting price approval." : "Your orders awaiting price approval."
              }
              onClick={() => setSection("review")}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function BatchList({
  onOpen,
  onBack,
  canApprove,
  tab,
  onTab,
  onOpenList,
  onOpenContract,
  onOpenDealLoad,
  propDocId,
  onPropDoc,
  badge,
}: {
  /** Batches waiting for this user (to approve / sent back): the card's badge, on the tab too. */
  badge: number;
  onOpen: (id: number) => void;
  onBack: () => void;
  /** "pricing.approve": Apply now. */
  canApprove: boolean;
  tab: BatchTab;
  onTab: (t: BatchTab) => void;
  onOpenList: (listId: number, code?: string) => void;
  onOpenContract?: (contractId: number) => void;
  onOpenDealLoad?: (loadId: number) => void;
  propDocId: number | null;
  onPropDoc: (id: number | null) => void;
}) {
  const [batches, setBatches] = useState<PriceBatchSummary[]>([]);
  const [status, setStatus] = useState<PricingStatus | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Success messages stay (bottom right) until closed with the X.
  const [creating, setCreating] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [b, s] = await Promise.all([api.listPriceBatches(), api.getPricingStatus()]);
      setBatches(b);
      setStatus(s);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not load the price batches"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const shown = useMemo(
    () =>
      batches.filter((b) =>
        filter === "all"
          ? true
          : filter === "open"
            ? b.status === "DRAFT" || b.status === "SUBMITTED" || b.status === "SCHEDULED"
            : b.status === filter,
      ),
    [batches, filter],
  );

  async function applyNow() {
    const ok = await confirmDialog({
      title: "Write the Due Prices to Evolution Now?",
      message:
        "Every scheduled price change with an effective date of today or earlier that isn't in Evolution yet is written to the price lists now (the same update the 00:05 job does).",
      confirmLabel: "Apply now",
    });
    if (!ok) return;
    setApplying(true);
    setNotice(null);
    try {
      const r = await api.applyDuePrices();
      setNotice(applyResultText(r));
      await refresh();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not apply the prices"));
    } finally {
      setApplying(false);
    }
  }

  const lowDecimals = status?.branches_below_5_decimals ?? [];

  return (
    <div className="screen">
      <div className="screen-header">
        <div className="screen-header-title">
          <button className="btn btn-ghost" onClick={onBack} title="Back to Pricing">
            <ArrowLeft className="w-4 h-4" /> Back
          </button>
          <h1>Price Batches</h1>
        </div>
        <div className="flex items-center gap-2">
          {tab === "batches" && (
            <>
              <button className="btn btn-secondary" onClick={refresh} disabled={loading}>
                <RefreshCw className="w-4 h-4" /> {loading ? "Loading…" : "Refresh"}
              </button>
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                <Plus className="w-4 h-4" /> New price batch
              </button>
            </>
          )}
        </div>
      </div>

      {status && status.overdue_changes > 0 && (
        <div className="flex items-center gap-3 rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <div className="flex-1">
            <b>{status.overdue_changes} scheduled price change{status.overdue_changes === 1 ? "" : "s"}</b> in{" "}
            {status.overdue_batches} batch{status.overdue_batches === 1 ? "" : "es"} should already be in Evolution but
            aren't (the 00:05 job didn't run, or failed). This app already charges them; orders keyed in Evolution
            don't.
          </div>
          {canApprove ? (
            <button className="btn btn-danger" onClick={applyNow} disabled={applying}>
              <Zap className="w-4 h-4" /> {applying ? "Applying…" : "Apply now"}
            </button>
          ) : (
            <span className="text-xs">Ask an approver to apply them.</span>
          )}
        </div>
      )}
      {lowDecimals.length > 0 && (
        <div className="flex items-start gap-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div>
            <b>Evolution rounds selling prices to fewer than 5 decimals</b> in branch{lowDecimals.length === 1 ? "" : "es"}{" "}
            {lowDecimals.join(", ")} (Inventory → Defaults → selling price decimals). Orders saved in those branches
            are rounded (18.88525 is saved as 18.89), so pack prices loaded here can still be overcharged by a few
            cents. Set them to 5 in Evolution.
          </div>
        </div>
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
      {error && <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}

      {/* Two tabs, like Contracts / Deal Loads (2026-12-10). */}
      <div className="flex gap-1 border-b border-gray-200">
        <TabBtn active={tab === "lists"} onClick={() => onTab("lists")}>
          Price Lists
        </TabBtn>
        <TabBtn active={tab === "batches"} onClick={() => onTab("batches")}>
          Price Batches
          <CountBadge count={badge} title="waiting for you" />
        </TabBtn>
        <TabBtn active={tab === "propdocs"} onClick={() => onTab("propdocs")}>
          Proposal Documents
        </TabBtn>
      </div>

      {tab === "lists" ? (
        <PriceListList onOpen={onOpenList} />
      ) : tab === "propdocs" ? (
        <ProposalsTab
          onOpenPriceBatch={onOpen}
          onOpenPriceList={(id, code) => onOpenList(id, code)}
          onOpenContract={onOpenContract}
          onOpenDealLoad={onOpenDealLoad}
          openId={propDocId}
          onOpenChange={onPropDoc}
        />
      ) : (
      <>
      <div className="flex gap-1 text-xs">
        {(
          [
            ["open", "Open"],
            ["APPLIED", "Applied"],
            ["CANCELLED", "Cancelled"],
            ["all", "All"],
          ] as [Filter, string][]
        ).map(([f, label]) => (
          <button
            key={f}
            className={`rounded border px-2 py-0.5 ${filter === f ? "bg-blue-600 text-white border-blue-600" : "bg-white border-gray-300"}`}
            onClick={() => setFilter(f)}
          >
            {label}
          </button>
        ))}
      </div>

      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left">
            <th className="px-2 py-1.5">#</th>
            <th className="px-2 py-1.5">Status</th>
            <th className="px-2 py-1.5">Effective</th>
            <th className="px-2 py-1.5" title="The day the new prices are written to Evolution">
              Update Evolution
            </th>
            <th className="px-2 py-1.5">Price Lists</th>
            <th className="px-2 py-1.5">Proposal Doc</th>
            <th className="px-2 py-1.5">Description</th>
            <th className="px-2 py-1.5 text-right">Prices</th>
            <th className="px-2 py-1.5">Created</th>
            <th className="px-2 py-1.5">Approved</th>
            <th className="px-2 py-1.5">Applied</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((b) => (
            <tr
              key={b.id}
              className="border-b border-gray-200 cursor-pointer hover:bg-blue-50 align-top"
              onClick={() => onOpen(b.id)}
            >
              <td className="px-2 py-1.5">{b.id}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                <StatusPill status={b.status} />
                {b.sent_back && (
                  <span
                    className="ml-1 text-red-700 font-semibold"
                    title={`Sent back by ${b.sent_back_by ?? "?"}: ${b.sent_back_note ?? ""}`}
                  >
                    sent back
                  </span>
                )}
                {b.status === "SUBMITTED" && b.submitted_by && (
                  <div className="text-[10px] text-gray-500">
                    by {b.submitted_by} · {fmtWhen(b.submitted_at)}
                  </div>
                )}
                {b.overdue && <span className="ml-1 text-red-700 font-semibold">overdue</span>}
                {b.no_rows > 0 && (
                  <span className="ml-1 text-amber-700 font-semibold" title="Prices that had no row in Evolution">
                    {b.no_rows} not applied
                  </span>
                )}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap font-semibold">{fmtDate(b.effective_date)}</td>
              <td className="px-2 py-1.5 whitespace-nowrap text-gray-700">
                {b.evo_date === b.effective_date ? "same day" : fmtDate(b.evo_date)}
              </td>
              <td className="px-2 py-1.5">{b.lists}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {b.prop_docs ? (
                  <span className="font-semibold">{b.prop_docs}</span>
                ) : b.no_proposal_reason ? (
                  <span className="text-gray-500" title={b.no_proposal_reason}>app fix</span>
                ) : b.status === "DRAFT" || b.status === "SUBMITTED" ? (
                  <span className="text-amber-700" title="Link the Proposal Document before it can be sent / approved">needed</span>
                ) : (
                  <span className="text-gray-400">—</span>
                )}
              </td>
              <td className="px-2 py-1.5">
                {b.description}
                {b.sent_back && b.sent_back_note && (
                  <div className="text-[11px] text-red-700">
                    Sent back by {b.sent_back_by}: {b.sent_back_note}
                  </div>
                )}
              </td>
              <td className="px-2 py-1.5 text-right">{b.changes}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {b.created_by} · {fmtWhen(b.created_at)}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {b.scheduled_by ? `${b.scheduled_by} · ${fmtWhen(b.scheduled_at)}` : "—"}
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {b.applied_at ? `${b.applied_by} · ${fmtWhen(b.applied_at)}` : b.cancelled_at ? `cancelled by ${b.cancelled_by}` : "—"}
              </td>
            </tr>
          ))}
          {shown.length === 0 && (
            <tr>
              <td colSpan={11} className="px-2 py-6 text-center text-gray-500">
                {loading ? "Loading…" : "No price batches here."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </>
      )}

      {creating && (
        <NewBatchModal
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            onOpen(id);
          }}
        />
      )}
    </div>
  );
}

export function NewBatchModal({
  onClose,
  onCreated,
  initialLists = [],
}: {
  onClose: () => void;
  onCreated: (id: number) => void;
  /** Lists ticked to start with (a price list's Add Lines, 2026-12-11). */
  initialLists?: number[];
}) {
  const [lists, setLists] = useState<PriceListOption[]>([]);
  const [picked, setPicked] = useState<number[]>(initialLists);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [effective, setEffective] = useState(nextBusinessDay());
  // "Update Evolution on" (2026-12-10): follows the effective date (the last
  // working day before it) until the user picks their own.
  const [evo, setEvo] = useState(defaultEvoDate(nextBusinessDay()));
  const [evoOwn, setEvoOwn] = useState(false);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const evoBad = !!evo && !!effective && evo > effective;

  useEffect(() => {
    api.listPriceLists().then(setLists).catch((e) => setError(extractErrorMsg(e, "Could not load the price lists")));
  }, []);

  const q = search.trim().toLowerCase();
  const shown = lists.filter((l) => !q || l.name.toLowerCase().includes(q) || l.description.toLowerCase().includes(q));

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const b = await api.createPriceBatch({
        description: description.trim() || null,
        effective_date: effective,
        evo_date: evo || null,
        price_list_ids: picked,
      });
      onCreated(b.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the batch"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal modal--wide" style={{ minWidth: 620, maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">New Price Batch</h2>
        </div>
        <div className="grid grid-cols-[auto_auto_1fr] gap-4 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600" title="The first DELIVERY date at the new price">
              Effective date (delivery)
            </span>
            <div style={{ width: 150 }}>
              <DateInput
                value={effective}
                onChange={(v) => {
                  setEffective(v);
                  if (!evoOwn && v) setEvo(defaultEvoDate(v));
                }}
              />
            </div>
            {effective < today() && <span className="text-xs text-red-700">Can't be in the past.</span>}
          </label>
          <label className="flex flex-col gap-1">
            <span
              className="text-xs font-semibold text-gray-600"
              title="The day the new prices are written to Evolution, so orders keyed in Evolution for the effective date are already right. Normally the last working day before it (Friday for Monday)."
            >
              Update Evolution on
            </span>
            <div style={{ width: 150 }}>
              <DateInput
                value={evo}
                onChange={(v) => {
                  setEvo(v);
                  setEvoOwn(true);
                }}
              />
            </div>
            {evoBad ? (
              <span className="text-xs text-red-700">Can't be after the effective date.</span>
            ) : (
              <span className="text-[11px] text-gray-500">Last working day before it, unless you change it.</span>
            )}
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Description (optional)</span>
            <input
              className="input"
              value={description}
              maxLength={200}
              placeholder="e.g. Checkers Dec increase"
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        </div>
        <div className="mt-3 text-xs font-semibold text-gray-600">
          Price lists — side by side, in the order you pick them ({picked.length} of max {MAX_LISTS_PER_BATCH} picked)
        </div>
        {picked.length >= MAX_LISTS_PER_BATCH && (
          <div className="mt-1 text-xs text-amber-700 font-semibold">
            Maximum of {MAX_LISTS_PER_BATCH} price lists reached. Remove one to pick another.
          </div>
        )}
        {picked.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-1">
            {picked.map((id, i) => (
              <span key={id} className="inline-flex items-center gap-1 rounded bg-blue-100 text-blue-800 px-2 py-0.5 text-xs">
                {i + 1}. {lists.find((l) => l.id === id)?.name ?? id}
                <button className="text-blue-600 hover:text-red-600" onClick={() => setPicked(picked.filter((p) => p !== id))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <input
          ref={searchRef}
          className="input mt-2"
          placeholder="Search price lists…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="mt-2 overflow-y-auto border border-gray-200 rounded" style={{ maxHeight: 300 }}>
          {shown.map((l) => {
            const on = picked.includes(l.id);
            const full = !on && picked.length >= MAX_LISTS_PER_BATCH;
            return (
              <label
                key={l.id}
                className={`flex items-center gap-2 px-2 py-1 text-sm ${full ? "opacity-50 cursor-not-allowed" : "hover:bg-gray-50 cursor-pointer"}`}
              >
                <input
                  type="checkbox"
                  checked={on}
                  disabled={full}
                  onChange={() => {
                    setPicked(on ? picked.filter((p) => p !== l.id) : [...picked, l.id]);
                    // Ready for the next one: clear the search and type straight away.
                    setSearch("");
                    searchRef.current?.focus();
                  }}
                />
                <span className="font-medium">{l.name}</span>
                {l.description && l.description !== l.name && <span className="text-gray-500">{l.description}</span>}
                <span className="ml-auto text-xs text-gray-500">{l.customers} customers</span>
              </label>
            );
          })}
        </div>
        {error && <div className="mt-2 text-sm text-red-700">{error}</div>}
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={create} disabled={busy || picked.length === 0 || effective < today() || evoBad}>
            {busy ? "Creating…" : "Create batch"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function StatusPill({ status }: { status: string }) {
  const cls =
    status === "DRAFT"
      ? "bg-gray-100 text-gray-700 border-gray-300"
      : status === "SUBMITTED"
        ? "bg-amber-100 text-amber-800 border-amber-300"
      : status === "SCHEDULED"
        ? "bg-blue-100 text-blue-800 border-blue-300"
        : status === "APPLIED"
          ? "bg-green-100 text-green-800 border-green-300"
          : "bg-red-50 text-red-700 border-red-200";
  return (
    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${cls}`}>
      {status === "SUBMITTED" ? "awaiting approval" : status.toLowerCase()}
    </span>
  );
}

export function applyResultText(r: {
  changes_applied: number;
  changes_no_rows: number;
  changes_superseded: number;
  rows_updated: number;
}): string {
  if (!r.changes_applied && !r.changes_no_rows && !r.changes_superseded) return "Nothing was due — Evolution is up to date.";
  const parts = [`${r.changes_applied} price${r.changes_applied === 1 ? "" : "s"} written to Evolution`];
  if (r.changes_no_rows) parts.push(`${r.changes_no_rows} had no price-list row in Evolution (create them there)`);
  if (r.changes_superseded) parts.push(`${r.changes_superseded} replaced by a later change`);
  return parts.join("; ") + ".";
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString("en-ZA", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

export function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-ZA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
