import { useCallback, useMemo, useState } from "react";
import { SalesOrderTab } from "./components/SalesOrderTab";
import { OrderAssistantScreen } from "./components/OrderAssistantScreen";
import { AnalyticsScreen } from "./components/AnalyticsScreen";
import { PricingScreen } from "./components/PricingScreen";
import { AdminUsersScreen } from "./components/AdminUsersScreen";
import { LoginScreen } from "./components/LoginScreen";
import { SessionDateModal } from "./components/SessionDateModal";
import { DefaultWarehouseModal } from "./components/DefaultWarehouseModal";
import { AppSidebar, SIDEBAR_ICONS, type SidebarItem } from "./components/AppSidebar";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { useAutoReloadOnNewVersion } from "./utils/autoReload";
import { useHeartbeat } from "./utils/useHeartbeat";
import { useMyBadges } from "./utils/usePendingReviewCount";
import { DraftsModal, StaleDraftsPrompt } from "./components/DraftsDialogs";
import { ConfirmDialogHost } from "./components/ConfirmDialog";
import { api } from "./api/client";
import type { DraftDetail, DraftSummary } from "./api/types";
import { notifyDraftsChanged, useDrafts } from "./utils/drafts";
import { extractErrorMsg } from "./utils/format";
import { backdropClose } from "./utils/backdrop";

// Stale drafts the agent chose to "Finish" this session: not asked again
// until the next sign-in (they're still deleted after 3 days).
const FINISH_LATER_KEY = "drafts:finishLater";
function readFinishLater(): Set<number> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(FINISH_LATER_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

type View = "assistant" | "order" | "overview" | "pricing" | "users";

// Toggle the Sales Order Entry tab button on/off without touching the rest
// of the plumbing. The view itself stays mounted so the Edit flow from
// Order Assistant / Route Overview still routes through it; this just hides
// the standalone tab from the navbar.
const SHOW_SALES_ORDER_ENTRY_TAB = true;

export default function App() {
  return (
    <AuthProvider>
      <AppShell />
    </AuthProvider>
  );
}

function AppShell() {
  // Any mounted session polls /version.json and auto-reloads on a new
  // build — removes the need for users to manually hard-refresh after a
  // deploy. See utils/autoReload.ts.
  useAutoReloadOnNewVersion();
  const { token, sessionDate, defaultWarehouseCode } = useAuth();
  if (!token) return <LoginScreen />;
  if (!defaultWarehouseCode) return <DefaultWarehouseModal />;
  if (!sessionDate) return <SessionDateModal />;
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const { can } = useAuth();
  // Keeps this user "online" on Users & Roles while the app is open.
  useHeartbeat(true);
  // Tabs by access right (Users & Roles). Sales Order Entry also holds
  // Order Import; Pricing holds Price review / batches / alerts.
  const showAssistant = can("orders.assistant");
  const showEntry = can("orders.entry") || can("orders.import") || can("orders.edi");
  const showPricing =
    can("pricing.draft") || can("deals.draft") || can("pricereview.own") || can("pricereview.approve");
  const showAnalytics =
    can("analytics.deliveries") ||
    can("analytics.intake") ||
    can("analytics.csh") ||
    can("analytics.targets");
  // Users & Roles: its own section (was a card on Analytics).
  const showUsers = can("users.view");
  const firstView: View = showAssistant
    ? "assistant"
    : showEntry
      ? "order"
      : showPricing
        ? "pricing"
        : showAnalytics
          ? "overview"
          : "users";
  const [view, setView] = useState<View>(firstView);
  // Mounted the first time it's opened, then kept (hidden) so switching tabs
  // doesn't lose a batch being edited. Loads on open only — no timers.
  const [pricingMounted, setPricingMounted] = useState(false);
  if (view === "pricing" && !pricingMounted) setPricingMounted(true);
  // Pricing badges (imports awaiting price approval, batches awaiting
  // approval / sent back): on the tab + the cards.
  const badges = useMyBadges(can("pricereview.approve") || can("pricing.draft") || can("deals.draft"));
  const pricingBadge =
    badges.reviews + badges.batches_to_approve + badges.batches_sent_back +
    (badges.deals_to_approve ?? 0) + (badges.deals_sent_back ?? 0) + (badges.price_alerts ?? 0);
  // When another tab (e.g. Route Overview) wants to open an existing order
  // for editing, it drops the order number here and switches us to the
  // Sales Order Entry tab. SalesOrderTab's effect picks it up and loads it.
  const [pendingOrderNo, setPendingOrderNo] = useState<string | null>(null);
  // Remember which tab the edit was launched from so we can route the user
  // back after they save — otherwise they'd be stranded on the Sales Order
  // Entry landing screen.
  const [originAfterEdit, setOriginAfterEdit] = useState<View | null>(null);

  const openOrderInEntryTab = useCallback(
    (orderNo: string) => {
      setPendingOrderNo(orderNo);
      // Only track as "needs return" when launched from assistant / overview.
      // Opening an order from inside the Sales Order Entry tab itself should
      // stay in that tab.
      if (view !== "order") setOriginAfterEdit(view);
      setView("order");
    },
    [view],
  );
  const clearPendingOrder = useCallback(() => setPendingOrderNo(null), []);

  // -- Drafts ----------------------------------------------------------------
  const { drafts, error: draftsError } = useDrafts();
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // A draft being reopened, handed to the screen it was saved from.
  const [pendingAssistantDraft, setPendingAssistantDraft] = useState<DraftDetail | null>(null);
  const [pendingEntryDraft, setPendingEntryDraft] = useState<DraftDetail | null>(null);
  const [finishLater, setFinishLater] = useState<Set<number>>(readFinishLater);
  const staleDrafts = useMemo(
    () => drafts.filter((d) => d.stale && !finishLater.has(d.id)),
    [drafts, finishLater],
  );

  const openDraft = useCallback(async (d: DraftSummary) => {
    setDraftBusy(true);
    setDraftError(null);
    try {
      const detail = await api.getDraft(d.id);
      setDraftsOpen(false);
      if (detail.source === "ORDER_ASSISTANT") {
        setPendingAssistantDraft(detail);
        setView("assistant");
      } else {
        setPendingEntryDraft(detail);
        setView("order");
      }
    } catch (e) {
      setDraftError(extractErrorMsg(e, "Could not open the draft"));
      notifyDraftsChanged();
    } finally {
      setDraftBusy(false);
    }
  }, []);

  const deleteDraft = useCallback(async (d: DraftSummary) => {
    setDraftBusy(true);
    setDraftError(null);
    try {
      await api.deleteDraft(d.id);
    } catch (e) {
      setDraftError(extractErrorMsg(e, "Could not delete the draft"));
    } finally {
      notifyDraftsChanged();
      setDraftBusy(false);
    }
  }, []);

  const resolveStale = useCallback(
    async (finish: DraftSummary[], remove: DraftSummary[]) => {
      const later = new Set(finishLater);
      finish.forEach((d) => later.add(d.id));
      sessionStorage.setItem(FINISH_LATER_KEY, JSON.stringify([...later]));
      setFinishLater(later);
      setDraftBusy(true);
      try {
        await Promise.all(remove.map((d) => api.deleteDraft(d.id)));
      } catch (e) {
        setDraftError(extractErrorMsg(e, "Could not delete a draft"));
      } finally {
        setDraftBusy(false);
        notifyDraftsChanged();
      }
      if (finish.length > 0) await openDraft(finish[0]);
    },
    [finishLater, openDraft],
  );

  // Left-hand menu (was the top tabs): same screens, same access rights.
  const sidebarItems: SidebarItem[] = [
    ...(showAssistant ? [{ id: "assistant", label: "Order Assistant", icon: SIDEBAR_ICONS.assistant }] : []),
    ...(SHOW_SALES_ORDER_ENTRY_TAB && showEntry
      ? [{ id: "order", label: "Sales Order Entry", icon: SIDEBAR_ICONS.order }]
      : []),
    ...(showPricing
      ? [{
          id: "pricing", label: "Pricing", icon: SIDEBAR_ICONS.pricing,
          badge: pricingBadge, badgeTitle: "waiting for you on Pricing",
        }]
      : []),
    ...(showAnalytics ? [{ id: "overview", label: "Analytics", icon: SIDEBAR_ICONS.overview }] : []),
    ...(showUsers ? [{ id: "users", label: "Users & Roles", icon: SIDEBAR_ICONS.users }] : []),
  ];

  const handleEditDone = useCallback(() => {
    if (!originAfterEdit) return;
    setView(originAfterEdit);
    setOriginAfterEdit(null);
  }, [originAfterEdit]);

  return (
    <div className="h-screen flex">
      <AppSidebar
        items={sidebarItems}
        active={view}
        onPick={(id) => setView(id as View)}
        draftsCount={drafts.length}
        onOpenDrafts={() => setDraftsOpen(true)}
      />

      {/* Sized views fit the remaining viewport; SalesOrderTab manages its own
          overflow (its content can be tall), the other two fit exactly. */}
      <main className="flex-1 min-w-0 h-full">
        {/* Not mounted at all without access (it loads customers on open). */}
        {showAssistant && (
          <div
            className="h-full"
            style={{ display: view === "assistant" ? "block" : "none" }}
          >
            <OrderAssistantScreen
              onOpenOrder={openOrderInEntryTab}
              drafts={drafts}
              onOpenDraft={openDraft}
              pendingDraft={pendingAssistantDraft}
              clearPendingDraft={() => setPendingAssistantDraft(null)}
            />
          </div>
        )}
        <div
          className="h-full overflow-y-auto"
          style={{ display: view === "order" ? "block" : "none" }}
        >
          <SalesOrderTab
            pendingOrderNo={pendingOrderNo}
            clearPendingOrder={clearPendingOrder}
            onEditDone={originAfterEdit ? handleEditDone : undefined}
            pendingDraft={pendingEntryDraft}
            clearPendingDraft={() => setPendingEntryDraft(null)}
          />
        </div>
        <div
          className="h-full"
          style={{ display: view === "overview" ? "block" : "none" }}
        >
          <AnalyticsScreen onOpenOrder={openOrderInEntryTab} />
        </div>
        {/* Mounted only while open: it loads the user list on open. */}
        {showUsers && view === "users" && (
          <div className="h-full overflow-y-auto">
            <AdminUsersScreen />
          </div>
        )}
        {pricingMounted && (
          <div className="h-full" style={{ display: view === "pricing" ? "block" : "none" }}>
            <PricingScreen onOpenOrder={openOrderInEntryTab} badges={badges} />
          </div>
        )}
      </main>

      {draftsOpen && (
        <DraftsModal
          drafts={drafts}
          error={draftError ?? draftsError}
          busy={draftBusy}
          onOpen={openDraft}
          onDelete={deleteDraft}
          onClose={() => {
            setDraftsOpen(false);
            setDraftError(null);
          }}
        />
      )}
      {staleDrafts.length > 0 && (
        <StaleDraftsPrompt
          key={staleDrafts.map((d) => d.id).join(",")}
          drafts={staleDrafts}
          busy={draftBusy}
          onDone={resolveStale}
        />
      )}
      <ConfirmDialogHost />
      {draftError && !draftsOpen && (
        <div className="modal-backdrop" {...backdropClose(() => setDraftError(null))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">Draft</h2>
            <p className="modal-body">{draftError}</p>
            <button className="btn btn-primary" onClick={() => setDraftError(null)}>OK</button>
          </div>
        </div>
      )}
    </div>
  );
}
