import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, ChevronDown, FileText, History, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { PrintMenu } from "../PrintMenu";
import {
  dealsApi,
  type ContractDetail,
  type ContractSummary,
  type DealLine,
  type LineIn,
  type InclExcl,
  type LoadSummary,
  type TargetHit,
  type WriteLogRow,
} from "../../api/deals";
import { useAuth } from "../../context/AuthContext";
import { extractErrorMsg } from "../../utils/format";
import { fmtPrice } from "../../utils/price";
import { backdropClose } from "../../utils/backdrop";
import { nextBusinessDay, today } from "../../utils/date";
import { CountBadge } from "../CountBadge";
import { DateInput } from "../DateInput";
import { StatusPill, fmtWhen } from "../PricingScreen";
import { Toast } from "../Toast";
import { confirmDialog } from "../ConfirmDialog";
import { notifyBatchesChanged } from "../../utils/usePendingReviewCount";
import { DealLoadEditor } from "./DealLoadEditor";
import { VatHover, bothVat } from "../VatHover";
import { IncExToggle, type VatMode } from "../IncExToggle";
import { inMode } from "../../utils/priceAdjust";
import { GroupFilter } from "../GroupFilter";
import { ProposalsTab } from "../proposals/ProposalsTab";
import { PickPropDocModal, PropDocChips } from "../proposals/PropDocParts";
import { proposalsApi } from "../../api/proposals";
import { OnHoldToggle, TargetKind, TargetSearch, WriteLogTable, dayBefore, modeLabel, shortDate } from "./DealParts";

/**
 * Pricing → Volume Discount Contracts.
 *  - Contracts: every customer / group contract in Evolution, its deal lines
 *    (active, future, expired), name / on hold / description (approvers).
 *  - Deal Loads: deals loaded in the app — many items x many customers /
 *    groups at once, unit or pack prices — approved like price batches;
 *    approving writes them to Evolution (services/deals.py).
 */
type Tab = "contracts" | "loads" | "propdocs";

export function DealsScreen({
  onBack,
  badges,
  openContractId,
  openContractLines,
  onOpenPriceList,
  onOpenPriceBatch,
}: {
  /** From a Proposal Document's lines: open a price list / price batch (in Price Batches). */
  onOpenPriceList?: (listId: number, code?: string) => void;
  onOpenPriceBatch?: (batchId: number) => void;
  onBack: () => void;
  badges?: { to_approve: number; sent_back: number };
  /** Open straight on this contract (Price Enquiry, 2026-12-09); its Back
   *  then returns to where it came from (onBack). */
  openContractId?: number;
  /** Deals to tick on it (2026-12-10); the Edit window stays shut. */
  openContractLines?: number[];
}) {
  const { can } = useAuth();
  const canApprove = can("deals.approve");
  const [tab, setTab] = useState<Tab>("contracts");
  // The Proposal Document open on its tab (Back from a contract / load returns to it).
  const [propDocId, setPropDocId] = useState<number | null>(null);
  const [contractId, setContractId] = useState<number | null>(openContractId ?? null);
  const [loadId, setLoadId] = useState<number | null>(null);
  // Where the load editor's Back goes.
  const [loadFrom, setLoadFrom] = useState<"list" | "contract">("list");
  const [newLoad, setNewLoad] = useState<{ targets: TargetHit[]; endLines?: DealLine[]; changeLines?: DealLine[] } | null>(null);
  const [newContract, setNewContract] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [listKey, setListKey] = useState(0);

  if (loadId != null) {
    return (
      <DealLoadEditor
        loadId={loadId}
        onBack={() => {
          setLoadId(null);
          setListKey((k) => k + 1);
          if (loadFrom === "list") setContractId(null);
        }}
      />
    );
  }

  const startLoad = (targets: TargetHit[], endLines?: DealLine[], changeLines?: DealLine[]) =>
    setNewLoad({ targets, endLines, changeLines });

  return (
    <div className="screen h-full overflow-y-auto">
      {contractId != null ? (
        <ContractView
          key={`${contractId}-${listKey}`}
          contractId={contractId}
          canApprove={canApprove}
          onBack={() => (openContractId != null && contractId === openContractId ? onBack() : setContractId(null))}
          onOpenLoad={(id) => {
            setLoadFrom("contract");
            setLoadId(id);
          }}
          onNewLoad={startLoad}
          initialPicked={contractId === openContractId ? openContractLines : undefined}
        />
      ) : (
        <>
          <div className="screen-header">
            <div className="screen-header-title">
              <button className="btn btn-ghost" onClick={onBack} title="Back to Pricing">
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
              <h1>Volume Discount Contracts</h1>
            </div>
            <div className="flex gap-2">
              {canApprove && (
                <button className="btn btn-secondary" onClick={() => setNewContract(true)}>
                  <Plus className="w-4 h-4" /> New Contract
                </button>
              )}
              <button className="btn btn-primary" onClick={() => startLoad([])}>
                <Plus className="w-4 h-4" /> New Deal
              </button>
            </div>
          </div>
          <div className="flex gap-1 border-b border-gray-200">
            <TabBtn active={tab === "contracts"} onClick={() => setTab("contracts")}>
              Contracts
            </TabBtn>
            <TabBtn active={tab === "loads"} onClick={() => setTab("loads")}>
              Deal Loads
              <CountBadge count={(badges?.to_approve ?? 0) + (badges?.sent_back ?? 0)} title="waiting for you" />
            </TabBtn>
            <TabBtn active={tab === "propdocs"} onClick={() => setTab("propdocs")}>
              Proposal Documents
            </TabBtn>
          </div>
          {tab === "contracts" ? (
            <ContractList key={listKey} onOpen={setContractId} />
          ) : tab === "propdocs" ? (
            <ProposalsTab
              onOpenDealLoad={(id) => {
                setLoadFrom("list");
                setLoadId(id);
              }}
              onOpenContract={setContractId}
              onOpenPriceList={onOpenPriceList}
              onOpenPriceBatch={onOpenPriceBatch}
              openId={propDocId}
              onOpenChange={setPropDocId}
            />
          ) : (
            <LoadList
              key={listKey}
              onOpen={(id) => {
                setLoadFrom("list");
                setLoadId(id);
              }}
            />
          )}
        </>
      )}
      {newLoad && (
        <NewLoadModal
          initialTargets={newLoad.targets}
          endLines={newLoad.endLines}
          changeLines={newLoad.changeLines}
          onClose={() => setNewLoad(null)}
          onCreated={(id) => {
            setNewLoad(null);
            setLoadFrom(contractId != null ? "contract" : "list");
            setLoadId(id);
          }}
        />
      )}
      {newContract && (
        <NewContractModal
          onClose={() => setNewContract(false)}
          onCreated={(c) => {
            setNewContract(false);
            setNotice(`Contract #${c.id} created in Evolution for ${c.target_code}.`);
            setContractId(c.id);
          }}
          onOpenExisting={(id) => {
            setNewContract(false);
            setContractId(id);
          }}
        />
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
    </div>
  );
}

/** Top tabs of a section (Contracts / Deal Loads; Price Batches / Price Lists). */
export function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1.5 text-sm border-b-2 -mb-px inline-flex items-center gap-1 ${
        active ? "border-blue-600 text-blue-700 font-semibold" : "border-transparent text-gray-600 hover:text-gray-900"
      }`}
    >
      {children}
    </button>
  );
}

// -- Contracts list ------------------------------------------------------------------

function ContractList({ onOpen }: { onOpen: (id: number) => void }) {
  const [rows, setRows] = useState<ContractSummary[] | null>(null);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "GROUP" | "CUSTOMER">("all");
  const [activeOnly, setActiveOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    dealsApi
      .contracts()
      .then(setRows)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the contracts")));
  }, []);
  useEffect(load, [load]);
  const term = q.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (r) =>
      (kind === "all" || r.target_type === kind) &&
      (!activeOnly || r.active + r.future > 0) &&
      (!term ||
        r.target_code.toLowerCase().includes(term) ||
        r.target_name.toLowerCase().includes(term) ||
        r.name.toLowerCase().includes(term)),
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input className="input" style={{ width: 260 }} placeholder="Search account / group / name…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" style={{ width: "auto" }} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="all">Customers and groups</option>
          <option value="GROUP">Groups only</option>
          <option value="CUSTOMER">Customers only</option>
        </select>
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} />
          With current or future deals only
        </label>
        <span className="ml-auto text-gray-500">
          {shown.length} of {rows?.length ?? "…"} contracts
        </span>
        <button className="btn btn-ghost py-1" onClick={load} title="Refresh">
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>
      {error && <div className="text-sm text-red-700">{error}</div>}
      <div className="border border-gray-200 rounded overflow-auto">
        <table className="w-full text-xs border-collapse">
          <thead className="bg-gray-100 sticky top-0">
            <tr className="text-left text-gray-700 border-b border-gray-300">
              <th className="px-2 py-1.5">Type</th>
              <th className="px-2 py-1.5">Account / Group</th>
              <th className="px-2 py-1.5">Customer / Group Name</th>
              <th className="px-2 py-1.5">Contract Name</th>
              <th className="px-2 py-1.5 text-right">Active</th>
              <th className="px-2 py-1.5 text-right">Future</th>
              <th className="px-2 py-1.5 text-right">All Lines</th>
              <th className="px-2 py-1.5">Changed</th>
            </tr>
          </thead>
          <tbody>
            {rows == null ? (
              <tr>
                <td colSpan={8} className="px-2 py-6 text-center text-gray-500">
                  Loading…
                </td>
              </tr>
            ) : shown.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-2 py-6 text-center text-gray-500">
                  No contracts match.
                </td>
              </tr>
            ) : (
              shown.map((r) => (
                <tr key={r.id} className="border-b border-gray-100 hover:bg-blue-50 cursor-pointer" onClick={() => onOpen(r.id)}>
                  <td className="px-2 py-1">
                    <TargetKind type={r.target_type} />
                  </td>
                  <td className="px-2 py-1 font-mono">{r.target_code}</td>
                  <td className="px-2 py-1">{r.target_name}</td>
                  <td className="px-2 py-1">
                    {r.name}
                    {r.on_hold && <span className="ml-1 rounded bg-red-100 px-1 text-[10px] font-semibold text-red-700">ON HOLD</span>}
                  </td>
                  <td className="px-2 py-1 text-right">{r.active || ""}</td>
                  <td className="px-2 py-1 text-right">{r.future || ""}</td>
                  <td className="px-2 py-1 text-right text-gray-500">{r.lines}</td>
                  <td className="px-2 py-1 text-gray-500 whitespace-nowrap">{shortDate(r.modified_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// -- One contract -----------------------------------------------------------------------

type LineFilter = "current" | "expired" | "all";

function ContractView({
  contractId,
  canApprove,
  onBack,
  onOpenLoad,
  onNewLoad,
  initialPicked,
}: {
  contractId: number;
  canApprove: boolean;
  onBack: () => void;
  onOpenLoad: (id: number) => void;
  onNewLoad: (targets: TargetHit[], endLines?: DealLine[], changeLines?: DealLine[]) => void;
  /** Deals ticked on opening (Price Enquiry, 2026-12-10): the Edit window
   *  opens straight away with them. */
  initialPicked?: number[];
}) {
  const [c, setC] = useState<ContractDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<LineFilter>("current");
  const [q, setQ] = useState("");
  const [groups, setGroups] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<number>>(new Set(initialPicked ?? []));
  const [editing, setEditing] = useState(false);
  // Opened from Price Enquiry with a deal ticked: it's ticked and shown, the
  // Edit window stays shut until asked for (2026-12-14: it popped open).
  const [editLines, setEditLines] = useState(false);
  // Link a Prop Doc to the ticked (existing) deals, 2026-12-10.
  const [linkingDoc, setLinkingDoc] = useState(false);
  const [log, setLog] = useState<WriteLogRow[] | null>(null);
  // Prices shown incl or excl; a click shows the other side (2026-12-11).
  const [vat, setVat] = useState<VatMode>("I");
  const load = useCallback(() => {
    dealsApi
      .contract(contractId)
      .then(setC)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the contract")));
  }, [contractId]);
  useEffect(load, [load]);

  const term = q.trim().toLowerCase();
  const lines = useMemo(
    () =>
      (c?.deal_lines ?? [])
        .filter((l) =>
          filter === "all" ? true : filter === "expired" ? l.status === "EXPIRED" : l.status !== "EXPIRED",
        )
        .filter((l) => !term || l.stock_code.toLowerCase().includes(term) || l.description.toLowerCase().includes(term))
        .filter((l) => groups.size === 0 || groups.has(l.item_group ?? "")),
    [c, filter, term, groups],
  );
  if (!c) {
    return (
      <div className="p-4 text-sm">
        <button className="btn btn-ghost" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        {error ? <div className="text-red-700 mt-2">{error}</div> : <div className="text-gray-500 mt-2">Loading…</div>}
      </div>
    );
  }
  const target: TargetHit = {
    target_type: c.target_type,
    target_id: c.target_id,
    code: c.target_code,
    name: c.target_name,
    contract_id: c.id,
  };
  const pickable = lines.filter((l) => l.status !== "EXPIRED");
  const allPicked = pickable.length > 0 && pickable.every((l) => picked.has(l.line_id));
  const vatWord = vat === "E" ? "Excl" : "Incl";
  const otherSide = vat === "E" ? "I" : "E";
  /** One price cell: unit or pack, on the toggled side; a click shows the other side. */
  const priceCell = (p: { incl: number | null; excl: number | null } | null, packSize: number, pack: boolean) => {
    const v = p ? (vat === "E" ? p.excl : p.incl) : null;
    return v != null ? (
      <VatHover incl={p!.incl} excl={p!.excl} packSize={packSize} show={{ side: otherSide, pack }}>
        {fmtPrice(pack ? inMode("P", v, packSize) : v)}
      </VatHover>
    ) : (
      "—"
    );
  };
  const counts = {
    current: c.deal_lines.filter((l) => l.status !== "EXPIRED").length,
    expired: c.deal_lines.filter((l) => l.status === "EXPIRED").length,
  };
  return (
    <>
      <div className="screen-header">
        <div className="screen-header-title">
          <button className="btn btn-ghost" onClick={onBack} title="Back to the contracts">
            <ArrowLeft className="w-4 h-4" /> Back
          </button>
          <h1>
            <TargetKind type={c.target_type} /> {c.target_code} — {c.target_name}
          </h1>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-gray-700 rounded border border-gray-200 bg-white px-3 py-1.5">
        <div className="inline-flex items-center gap-1">
          Contract <b>#{c.id}</b>: <b>{c.name || "(no name)"}</b>
          {c.on_hold && (
            <span className="ml-1 rounded bg-red-100 px-1 text-[10px] font-semibold text-red-700">
              ON HOLD — no deal on this contract applies
            </span>
          )}
        </div>
        <div>Price list: {c.price_list ?? "—"}</div>
        {c.description && <div className="text-gray-600">{c.description}</div>}
        <span className="ml-auto inline-flex items-center gap-x-6">
          {canApprove && (
            <button
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-blue-700 hover:bg-blue-50"
              onClick={() => setEditing(true)}
              title="Edit the contract's name, description and on hold"
            >
              <Pencil className="w-3.5 h-3.5" /> Edit
            </button>
          )}
          <PrintMenu
            title="This contract's running and future deals, excl and incl VAT, grouped by category"
            onPick={(f) =>
              dealsApi
                .printContract(c.id, c.name || `Contract #${c.id}`, f)
                .catch((e) => setError(extractErrorMsg(e, "Could not print the deals")))
            }
          />
        </span>
        <button
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-blue-700 hover:bg-blue-50"
          onClick={() => (log ? setLog(null) : dealsApi.contractLog(c.id).then(setLog).catch(() => setLog([])))}
          title={log ? "Hide the change log" : "Show what this app has written to Evolution for this contract"}
          aria-expanded={!!log}
        >
          <History className="w-3.5 h-3.5" /> Change Log
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${log ? "rotate-180" : ""}`} />
        </button>
      </div>
      {c.pending_loads.length > 0 && (
        <div className="self-start w-fit text-xs rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-amber-900">
          Not in Evolution yet:{" "}
          {c.pending_loads.map((p, i) => (
            <span key={p.id}>
              {i > 0 && ", "}
              <button className="underline" onClick={() => onOpenLoad(p.id)}>
                deal load #{p.id}
              </button>{" "}
              ({p.status === "SUBMITTED" ? "awaiting approval" : "draft"})
            </span>
          ))}
        </div>
      )}
      {log && (
        <div className="border border-gray-200 rounded bg-white">
          <div className="flex items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1 text-xs">
            <b>Change Log</b>
            <span className="text-gray-500">changes this app wrote to Evolution for this contract</span>
          </div>
          <div className="max-h-64 overflow-auto">
            <WriteLogTable
              rows={log}
              empty="Nothing yet. Approved deal loads and edits to this contract made in this app are listed here."
            />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          className="btn btn-secondary py-0.5 px-2 text-xs"
          onClick={() => onNewLoad([target])}
          title="Add lines (items with a deal price) to this contract: a draft, approved like any deal"
        >
          <Plus className="w-3.5 h-3.5" /> Add lines
        </button>
        <input className="input" style={{ width: 220 }} placeholder="Search code / description…" value={q} onChange={(e) => setQ(e.target.value)} />
        <GroupFilter groups={(c.deal_lines ?? []).map((l) => l.item_group ?? "")} value={groups} onChange={setGroups} />
        <IncExToggle value={vat} onChange={setVat} />
        {(["current", "expired", "all"] as LineFilter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-2 py-0.5 rounded border ${filter === f ? "bg-blue-600 text-white border-blue-600" : "bg-white border-gray-300"}`}
          >
            {f === "current" ? `Active & Future (${counts.current})` : f === "expired" ? `Expired (${counts.expired})` : "All"}
          </button>
        ))}
        {picked.size > 0 ? (
          <span className="ml-auto inline-flex items-center gap-2">
            <button
              className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-0.5 text-gray-800 hover:bg-gray-50"
              onClick={() => setLinkingDoc(true)}
              title="File the customer's proposal against these deals (they don't change)"
            >
              <FileText className="w-3 h-3 text-red-600" /> Link Proposal Document
            </button>
            <button
              className="inline-flex items-center gap-1 rounded border border-blue-400 bg-blue-50 px-2 py-0.5 text-blue-800 hover:bg-blue-100"
              onClick={() => setEditLines(true)}
            >
              <Pencil className="w-3 h-3" /> Edit {picked.size} ticked
            </button>
          </span>
        ) : (
          <span className="ml-auto text-gray-400">Tick deals to change, end or remove them</span>
        )}
      </div>
      <div className="border border-gray-200 rounded overflow-auto">
        <table className="w-full text-xs border-collapse">
          <thead className="bg-gray-100 sticky top-0">
            <tr className="text-left text-gray-700 border-b border-gray-300">
              <th className="px-2 py-1.5 w-6">
                <input
                  type="checkbox"
                  checked={allPicked}
                  onChange={() => setPicked(allPicked ? new Set() : new Set(pickable.map((l) => l.line_id)))}
                />
              </th>
              <th className="px-2 py-1.5">Code</th>
              <th className="px-2 py-1.5">Description</th>
              <th className="px-2 py-1.5">From</th>
              <th className="px-2 py-1.5">To</th>
              <th className="px-2 py-1.5 text-right" title="Units in a pack">Pack Size</th>
              <th className="px-2 py-1.5 text-right">Deal Unit ({vatWord})</th>
              <th className="px-2 py-1.5 text-right">Deal Pack ({vatWord})</th>
              <th className="px-2 py-1.5 text-right">List Unit ({vatWord})</th>
              <th className="px-2 py-1.5 text-right">List Pack ({vatWord})</th>
              <th className="px-2 py-1.5 text-right">vs List</th>
              <th className="px-2 py-1.5">Status</th>
              <th className="px-2 py-1.5">Proposal Doc</th>
              <th className="px-2 py-1.5 text-gray-400">Line #</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 ? (
              <tr>
                <td colSpan={14} className="px-2 py-6 text-center text-gray-500">
                  No deals here.
                </td>
              </tr>
            ) : (
              lines.map((l) => {
                const pack = l.pack_size ?? 1;
                const deal = l.price != null ? bothVat(l.price, l.mode, l.tax_rate ?? 0) : null;
                const list = l.list_incl != null ? { incl: l.list_incl, excl: l.list_excl ?? null } : null;
                const vs = deal && l.list_incl ? ((deal.incl - l.list_incl) / l.list_incl) * 100 : null;
                return (
                  <tr key={l.line_id} className={`row-hl border-b border-gray-100 ${l.status === "EXPIRED" ? "text-gray-400" : ""}`}>
                    <td className="px-2 py-1">
                      {l.status !== "EXPIRED" && (
                        <input
                          type="checkbox"
                          checked={picked.has(l.line_id)}
                          onChange={() =>
                            setPicked((p) => {
                              const n = new Set(p);
                              n.has(l.line_id) ? n.delete(l.line_id) : n.add(l.line_id);
                              return n;
                            })
                          }
                        />
                      )}
                    </td>
                    <td className="px-2 py-1 font-mono">{l.stock_code}</td>
                    <td className="px-2 py-1">
                      <div className="max-w-[200px] truncate" title={l.description}>
                        {l.description}
                      </div>
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">{shortDate(l.eff)}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{shortDate(l.exp)}</td>
                    <td className="px-2 py-1 text-right">{pack}</td>
                    <td className="px-2 py-1 text-right font-mono whitespace-nowrap" title={`Loaded in Evolution as an ${modeLabel(l.mode)} unit price`}>
                      {priceCell(deal, pack, false)}
                      {l.warning && (
                        <span title={l.warning}>
                          <AlertTriangle className="inline w-3 h-3 ml-1 text-amber-600" />
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-right font-mono whitespace-nowrap">{priceCell(deal, pack, true)}</td>
                    <td className="px-2 py-1 text-right font-mono whitespace-nowrap">{priceCell(list, pack, false)}</td>
                    <td className="px-2 py-1 text-right font-mono whitespace-nowrap">{priceCell(list, pack, true)}</td>
                    <td className="px-2 py-1 text-right">{vs != null ? `${vs > 0 ? "+" : ""}${vs.toFixed(1)}%` : ""}</td>
                    <td className="px-2 py-1">
                      <LineStatus status={l.status} />
                    </td>
                    <td className="px-2 py-1">
                      <PropDocChips refs={l.prop_docs} onChanged={load} />
                    </td>
                    <td className="px-2 py-1 text-gray-400">{l.line_id}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {linkingDoc && (
        <PickPropDocModal
          hint={`File the customer's proposal against the ${picked.size} ticked deal${picked.size === 1 ? "" : "s"}. The deals themselves don't change.`}
          newDefaults={{ target_code: c.target_code }}
          onClose={() => setLinkingDoc(false)}
          onPick={async (p) => {
            await proposalsApi.linkDealLines(p.id, [...picked]);
            setLinkingDoc(false);
            load();
          }}
        />
      )}
      {editLines && (
        <EditDealsModal
          target={target}
          lines={c.deal_lines.filter((l) => picked.has(l.line_id))}
          onClose={() => setEditLines(false)}
          onCreated={(id) => {
            setEditLines(false);
            onOpenLoad(id);
          }}
        />
      )}
      {editing && (
        <EditContractModal
          contract={c}
          onClose={() => setEditing(false)}
          onSaved={(n) => {
            setC(n);
            setEditing(false);
          }}
        />
      )}
    </>
  );
}

export function LineStatus({ status }: { status: string }) {
  const cls =
    status === "ACTIVE"
      ? "bg-green-100 text-green-800"
      : status === "FUTURE"
        ? "bg-blue-100 text-blue-800"
        : "bg-gray-100 text-gray-500";
  return <span className={`rounded px-1 text-[10px] font-semibold uppercase ${cls}`}>{status.toLowerCase()}</span>;
}

function EditContractModal({
  contract,
  onClose,
  onSaved,
}: {
  contract: ContractDetail;
  onClose: () => void;
  onSaved: (c: ContractDetail) => void;
}) {
  const [name, setName] = useState(contract.name);
  const [onHold, setOnHold] = useState(contract.on_hold);
  const [descr, setDescr] = useState(contract.description);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", width: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Edit Contract #{contract.id}</h2>
        </div>
        <p className="text-xs text-gray-500 -mt-1">
          {contract.target_code} — {contract.target_name}. Saved to Evolution straight away (shown in the Change Log).
        </p>
        <div className="space-y-3 mt-3">
          <div>
            <label className="block text-xs font-semibold mb-1">Contract Name</label>
            <input className="input" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Description</label>
            <textarea className="input" rows={3} value={descr} onChange={(e) => setDescr(e.target.value)} />
          </div>
          <OnHoldToggle value={onHold} onChange={setOnHold} />
        </div>
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                onSaved(await dealsApi.updateContract(contract.id, { name, on_hold: onHold, description: descr }));
              } catch (e) {
                setError(extractErrorMsg(e, "Could not save"));
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : "Save to Evolution"}
          </button>
        </div>
      </div>
    </div>
  );
}

function NewContractModal({
  onClose,
  onCreated,
  onOpenExisting,
}: {
  onClose: () => void;
  onCreated: (c: ContractDetail) => void;
  onOpenExisting: (id: number) => void;
}) {
  const [target, setTarget] = useState<TargetHit | null>(null);
  const [name, setName] = useState("");
  const [onHold, setOnHold] = useState(false);
  const [descr, setDescr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", width: 500 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">New Contract</h2>
        </div>
        <p className="text-xs text-gray-500 -mt-1">
          One contract per customer or group, as in Evolution. Not needed to load deals: approving a deal creates the
          contract.
        </p>
        <div className="space-y-3 mt-3">
          <div>
            <label className="block text-xs font-semibold mb-1">Customer or Group</label>
            {target ? (
              <div className="flex items-center gap-2 text-sm rounded border border-gray-300 bg-gray-50 px-2 py-1">
                <TargetKind type={target.target_type} /> <span className="font-mono">{target.code}</span>
                <span className="truncate flex-1">{target.name}</span>
                <button className="text-gray-500 hover:text-gray-800" onClick={() => setTarget(null)} title="Choose another">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <TargetSearch
                width="100%"
                autoFocus
                onPick={(t) => {
                  setTarget(t);
                  setName(t.name.slice(0, 40));
                }}
              />
            )}
            {target?.contract_id && (
              <div className="text-xs text-amber-800 mt-1">
                {target.code} already has contract #{target.contract_id}.{" "}
                <button className="underline" onClick={() => onOpenExisting(target.contract_id!)}>
                  Open it
                </button>
              </div>
            )}
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Contract Name</label>
            <input className="input" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Description</label>
            <textarea className="input" rows={2} value={descr} onChange={(e) => setDescr(e.target.value)} />
          </div>
          <OnHoldToggle value={onHold} onChange={setOnHold} />
        </div>
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || !target || !!target.contract_id}
            onClick={async () => {
              if (!target) return;
              setBusy(true);
              setError(null);
              try {
                onCreated(
                  await dealsApi.createContract({
                    target_type: target.target_type,
                    target_id: target.target_id,
                    name,
                    on_hold: onHold,
                    description: descr,
                  }),
                );
              } catch (e) {
                setError(extractErrorMsg(e, "Could not create the contract"));
                setBusy(false);
              }
            }}
          >
            {busy ? "Creating…" : "Create in Evolution"}
          </button>
        </div>
      </div>
    </div>
  );
}

// -- Edit ticked deals ----------------------------------------------------------------

type EditKind = "EDIT" | "END" | "REMOVE";

const EDIT_OPTIONS: { kind: EditKind; title: string; text: string }[] = [
  {
    kind: "EDIT",
    title: "Edit price or dates",
    text: "Change the price, the dates or both. Same price: the deal keeps its start and gets the new To date (also a deal that has ended). A new price starts today.",
  },
  { kind: "END", title: "Stop early", text: "The deals stop after the last day below." },
  { kind: "REMOVE", title: "Delete from contract", text: "A running deal stops today. A deal still to start is deleted." },
];

/** Change a contract's ticked deals: pick what to do, and a draft deal load is
 *  created with just those lines, set up for that change (approved like any
 *  deal, every change logged). */
function EditDealsModal({
  target,
  lines,
  onClose,
  onCreated,
}: {
  target: TargetHit;
  lines: DealLine[];
  onClose: () => void;
  onCreated: (loadId: number) => void;
}) {
  const [kind, setKind] = useState<EditKind>("EDIT");
  const [lastDay, setLastDay] = useState(today());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // One draft line per ticked deal (2026-12-08): each carries its Evolution
  // line number, so exactly the ticked deals change and nothing else — also
  // several deals of the same item. A ticked deal this change can't touch
  // (already over, or already ending by the last day) is listed, not changed.
  const start = today();
  // EDIT: any deal with a price, also one that has ended (2026-12-14: it can
  // be extended, keeping its start).
  const touchable = (l: DealLine) =>
    kind === "EDIT" ? l.price != null : kind === "END" ? l.exp > lastDay : l.exp >= start;
  const sorted = [...lines].sort((a, b) => a.stock_code.localeCompare(b.stock_code) || a.eff.localeCompare(b.eff));
  const sets = sorted.filter(touchable);
  const skipped = sorted.filter((l) => !touchable(l));
  const items = [...new Set(lines.map((l) => l.stock_id))];
  const usable = sets.length;

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const t0 = today();
      const max = (a: string, b: string) => (a > b ? a : b);
      const changes: LineIn[] =
        kind === "EDIT"
          ? sets.map((l) => ({
              stock_id: l.stock_id,
              action: "SET",
              // The deal's own dates (2026-12-14: From was today, so a late
              // approval found it "in the past" and the extension became a
              // new deal). An ended deal's To starts at today: set the new one.
              eff: l.eff,
              exp: max(l.exp, start),
              entered_as: "U",
              incl_excl: l.mode === "E" ? "E" : "I",
              entered_price: l.price!,
              line_id: l.line_id,
            }))
          : sets.map((l) => ({
              stock_id: l.stock_id,
              action: "END",
              eff: kind === "END" ? lastDay : dayBefore(t0),
              line_id: l.line_id,
            }));
      const eff = t0;
      const exp = sets.reduce((m, l) => max(m, l.exp), eff);
      const body = {
        description: `${EDIT_OPTIONS.find((o) => o.kind === kind)!.title}: ${target.code}`,
        eff,
        exp,
        // The header Incl / Excl starts as the ticked deals are (all excl = Excl).
        incl_excl: (sets.length && sets.every((l) => l.mode === "E") ? "E" : "I") as InclExcl,
        targets: [{ target_type: target.target_type, target_id: target.target_id }],
      };
      const d = await dealsApi.createLoad({ ...body, kind });
      await dealsApi.saveLoad(d.id, { ...body, changes });
      onCreated(d.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the draft"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", width: 560 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">
            Edit {items.length} Ticked Item{items.length === 1 ? "" : "s"}
          </h2>
        </div>
        <div className="max-h-32 overflow-auto rounded border border-gray-200 text-xs">
          <table className="w-full">
            <tbody>
              {lines.map((l) => (
                <tr key={l.line_id} className="border-b border-gray-100 last:border-b-0">
                  <td className="px-2 py-0.5 font-mono">{l.stock_code}</td>
                  <td className="px-2 py-0.5 truncate max-w-[200px]">{l.description}</td>
                  <td className="px-2 py-0.5 text-right font-mono">{l.price != null ? fmtPrice(l.price) : "—"}</td>
                  <td className="px-2 py-0.5 text-gray-500">{modeLabel(l.mode)}</td>
                  <td className="px-2 py-0.5 whitespace-nowrap text-gray-600">
                    {shortDate(l.eff)} – {shortDate(l.exp)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <label className="mt-3 block text-xs font-semibold text-gray-700">What do you want to do?</label>
        <select className="input mt-1" style={{ width: 240 }} value={kind} onChange={(e) => setKind(e.target.value as EditKind)}>
          {EDIT_OPTIONS.map((o) => (
            <option key={o.kind} value={o.kind}>
              {o.title}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-600">{EDIT_OPTIONS.find((o) => o.kind === kind)!.text}</p>

        {kind === "END" && (
          <div className="mt-3 flex items-center gap-2 text-sm">
            <span>Last day they apply</span>
            <div style={{ width: 140 }}>
              <DateInput value={lastDay} onChange={setLastDay} />
            </div>
          </div>
        )}
        {skipped.length > 0 && usable > 0 && (
          <div className="mt-2 rounded border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-gray-700">
            <div className="font-semibold">
              {skipped.length === 1 ? "1 ticked deal is" : `${skipped.length} ticked deals are`} left as{" "}
              {skipped.length === 1 ? "it is" : "they are"}:{" "}
              {kind === "END" ? "already ending by the last day." : "already over."}
            </div>
            <ul className="mt-0.5">
              {skipped.map((l) => (
                <li key={l.line_id}>
                  <span className="font-mono">{l.stock_code}</span> {l.price != null ? fmtPrice(l.price) : "—"}{" "}
                  {modeLabel(l.mode)} ({shortDate(l.eff)} – {shortDate(l.exp)})
                </li>
              ))}
            </ul>
          </div>
        )}
        {usable === 0 && (
          <p className="mt-2 text-xs text-red-700">
            {kind === "END" ? "None of the ticked deals run after that day." : "None of the ticked deals are still running."}
          </p>
        )}
        <p className="mt-2 text-[11px] text-gray-500">
          Creates a draft with just these deals, approved as usual. Use + Add lines for other items.
        </p>
        {error && <div className="mt-2 text-sm text-red-700">{error}</div>}
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={create} disabled={busy || usable === 0}>
            {busy ? "Creating" : "Create Draft"}
          </button>
        </div>
      </div>
    </div>
  );
}

// -- Deal loads list ---------------------------------------------------------------

function LoadList({ onOpen }: { onOpen: (id: number) => void }) {
  const [rows, setRows] = useState<LoadSummary[] | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    dealsApi
      .loads()
      .then(setRows)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the deal loads")));
  }, []);
  useEffect(load, [load]);
  const shown = (rows ?? []).filter((r) => showDone || r.status === "DRAFT" || r.status === "SUBMITTED");
  return (
    <>
      <div className="flex items-center gap-2 text-xs">
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          Show approved and cancelled deal loads
        </label>
        <button className="btn btn-ghost py-1 ml-auto" onClick={load} title="Refresh">
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>
      {error && <div className="text-sm text-red-700">{error}</div>}
      <div className="border border-gray-200 rounded overflow-auto">
        <table className="w-full text-xs border-collapse">
          <thead className="bg-gray-100">
            <tr className="text-left text-gray-700 border-b border-gray-300">
              <th className="px-2 py-1.5">#</th>
              <th className="px-2 py-1.5">Status</th>
              <th className="px-2 py-1.5">Description</th>
              <th className="px-2 py-1.5">Customers / Groups</th>
              <th className="px-2 py-1.5">Proposal Doc</th>
              <th className="px-2 py-1.5 text-right">Lines</th>
              <th className="px-2 py-1.5">Dates</th>
              <th className="px-2 py-1.5">By</th>
              <th className="px-1 py-1.5 w-8" />
            </tr>
          </thead>
          <tbody>
            {rows == null ? (
              <tr>
                <td colSpan={9} className="px-2 py-6 text-center text-gray-500">
                  Loading…
                </td>
              </tr>
            ) : shown.length === 0 ? (
              <tr>
                <td colSpan={9} className="px-2 py-6 text-center text-gray-500">
                  No deal loads{showDone ? "" : " open"}. Start one with New Deal.
                </td>
              </tr>
            ) : (
              shown.map((r) => (
                <tr key={r.id} className="border-b border-gray-100 hover:bg-blue-50 cursor-pointer" onClick={() => onOpen(r.id)}>
                  <td className="px-2 py-1">{r.id}</td>
                  <td className="px-2 py-1">
                    <StatusPill status={r.status} />
                    {r.sent_back && (
                      <div className="text-red-700 text-[11px] mt-0.5" title={r.sent_back_note ?? ""}>
                        Sent back by {r.sent_back_by}: {r.sent_back_note}
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-1">{r.description || <span className="text-gray-400">(none)</span>}</td>
                  <td className="px-2 py-1 font-mono">
                    {r.targets}
                    {r.target_count > 3 && <span className="text-gray-500"> ({r.target_count})</span>}
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {r.prop_docs ? (
                      <span className="font-semibold">{r.prop_docs}</span>
                    ) : r.no_proposal_reason ? (
                      <span className="text-gray-500" title={r.no_proposal_reason}>app fix</span>
                    ) : r.status === "DRAFT" || r.status === "SUBMITTED" ? (
                      <span className="text-amber-700" title="Link the Proposal Document before it can be sent / approved">needed</span>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className="px-2 py-1 text-right">{r.lines}</td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {shortDate(r.eff)} – {shortDate(r.exp)}
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    {r.status === "APPLIED"
                      ? `approved by ${r.applied_by} ${fmtWhen(r.applied_at)}`
                      : r.status === "SUBMITTED"
                        ? `sent by ${r.submitted_by} ${fmtWhen(r.submitted_at)}`
                        : `${r.updated_by ?? r.created_by} ${fmtWhen(r.updated_at ?? r.created_at)}`}
                  </td>
                  <td className="px-1 py-1 text-center">
                    {r.status === "DRAFT" && (
                      <button
                        className="rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-600"
                        title="Delete this draft"
                        onClick={async (ev) => {
                          ev.stopPropagation(); // not the row's "open"
                          const ok = await confirmDialog({
                            title: "Delete This Draft?",
                            message: `Deal load #${r.id}${r.description ? ` (${r.description})` : ""} and its lines are deleted. Nothing was written to Evolution.`,
                            confirmLabel: "Delete",
                            tone: "danger",
                          });
                          if (!ok) return;
                          try {
                            await dealsApi.deleteLoad(r.id);
                            setRows((prev) => (prev ?? []).filter((x) => x.id !== r.id));
                            notifyBatchesChanged(); // a sent-back draft counted in the badge
                          } catch (e) {
                            setError(extractErrorMsg(e, "Could not delete the draft"));
                          }
                        }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// -- New load -------------------------------------------------------------------------

function NewLoadModal({
  initialTargets,
  endLines,
  changeLines,
  onClose,
  onCreated,
}: {
  initialTargets: TargetHit[];
  /** "End ticked deals" from a contract: the load starts with END lines. */
  endLines?: DealLine[];
  /** "Change ticked deals" from a contract: the load starts with those items
   *  at their current prices (from the chosen date to their own end date),
   *  ready for the new prices to be typed. */
  changeLines?: DealLine[];
  onClose: () => void;
  onCreated: (id: number) => void;
}) {
  const ending = !!endLines?.length;
  const [targets, setTargets] = useState<TargetHit[]>(initialTargets);
  const changing = !ending && !!changeLines?.length;
  const [description, setDescription] = useState(ending ? "End deals" : changing ? "Change deals" : "");
  const [eff, setEff] = useState(nextBusinessDay());
  // To starts on the same day as From (2026-12-08; was a month later).
  const [exp, setExp] = useState(nextBusinessDay());
  // END lines: the last day the deal is valid ("yesterday" = stops today).
  const [endOn, setEndOn] = useState(dayBefore(today()));
  const [mode, setMode] = useState<InclExcl>("I");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = (t: { target_type: string; target_id: number }) => `${t.target_type}:${t.target_id}`;

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const body = {
        description,
        eff,
        exp,
        incl_excl: mode,
        targets: targets.map((t) => ({ target_type: t.target_type, target_id: t.target_id })),
      };
      const d = await dealsApi.createLoad(body);
      if (ending) {
        const ids = [...new Set(endLines!.map((l) => l.stock_id))];
        await dealsApi.saveLoad(d.id, {
          ...body,
          changes: ids.map((sid) => ({ stock_id: sid, action: "END", eff: endOn })),
        });
      } else if (changing) {
        // One line per item: its first ticked deal still running on the new
        // start date, at its price and incl / excl, to its own end date.
        const first = new Map<number, DealLine>();
        for (const l of [...changeLines!].sort((a, b) => a.eff.localeCompare(b.eff))) {
          if (l.price != null && l.exp >= eff && !first.has(l.stock_id)) first.set(l.stock_id, l);
        }
        if (first.size) {
          await dealsApi.saveLoad(d.id, {
            ...body,
            changes: [...first.values()].map((l) => ({
              stock_id: l.stock_id,
              action: "SET" as const,
              eff,
              exp: l.exp,
              entered_as: "U" as const,
              incl_excl: (l.mode === "E" ? "E" : "I") as InclExcl,
              entered_price: l.price!,
            })),
          });
        }
      }
      onCreated(d.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the deal load"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ textAlign: "left", width: 560 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{ending ? "End Deals" : changing ? "Change Deals" : "New Deal"}</h2>
        </div>
        <label className="block text-xs font-semibold mb-1">Customers and Groups</label>
        {targets.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-1.5">
          {targets.map((t) => (
            <span key={key(t)} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-gray-50 px-1.5 py-0.5 text-xs">
              <TargetKind type={t.target_type} /> <span className="font-mono">{t.code}</span>
              <span className="text-gray-600 truncate max-w-[160px]">{t.name}</span>
              {!ending && (
                <button onClick={() => setTargets((p) => p.filter((x) => key(x) !== key(t)))} title="Remove">
                  <X className="w-3 h-3" />
                </button>
              )}
            </span>
          ))}
        </div>
        )}
        {!ending && (
          <TargetSearch
            width="100%"
            autoFocus={targets.length === 0}
            placeholder={targets.length ? "Add another customer or group…" : "Choose a customer or group…"}
            exclude={targets.map(key)}
            onPick={(t) => setTargets((p) => [...p, t])}
          />
        )}
        <p className="text-[11px] text-gray-500 mt-1">
          All lines apply to everyone listed. Missing contracts are created on approval.
        </p>
        <label className="block text-xs font-semibold mt-3 mb-1">Description</label>
        <input
          className="input"
          style={{ width: 320 }}
          maxLength={200}
          placeholder="e.g. December yoghurt promo"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          autoFocus={targets.length > 0}
        />
        {ending ? (
          <div className="mt-3 text-sm">
            <div className="text-xs text-gray-600 mb-1">
              {endLines!.length} deal{endLines!.length === 1 ? "" : "s"} ticked. Last day they apply:
            </div>
            <div className="flex items-center gap-2">
              <div style={{ width: 150 }}>
                <DateInput value={endOn} onChange={setEndOn} selectOnFocus />
              </div>
              <span className="text-xs text-gray-500">(yesterday = they stop today; deals that start later are removed)</span>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-3 mt-3">
            <div>
              <label className="block text-xs font-semibold">Deals From</label>
              <div style={{ width: 140 }}>
                <DateInput
                  value={eff}
                  onChange={(v) => {
                    setEff(v);
                    // Never let To fall before From.
                    if (v && exp < v) setExp(v);
                  }}
                  selectOnFocus
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold">To (Last Day)</label>
              <div style={{ width: 140 }}>
                <DateInput value={exp} onChange={setExp} selectOnFocus />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold">Prices Are</label>
              <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
                {(["I", "E"] as InclExcl[]).map((m, i) => (
                  <button
                    key={m}
                    onClick={() => setMode(m)}
                    className={`px-3 py-1 ${i ? "border-l border-gray-300" : ""} ${mode === m ? "bg-blue-600 text-white font-semibold" : "bg-white"}`}
                  >
                    {m === "I" ? "Incl VAT" : "Excl VAT"}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        {changing ? (
          <p className="text-[11px] text-gray-500 mt-1">
            The {changeLines!.length} ticked deal{changeLines!.length === 1 ? " is" : "s are"} added at today's price, from Deals From to
            their own end date. Type the new prices in the deal.
          </p>
        ) : (
          !ending && <p className="text-[11px] text-gray-500 mt-1">Each item can have its own dates once the deal is open.</p>
        )}
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || targets.length === 0} onClick={create}>
            {busy ? "Creating…" : ending || changing ? "Create & Review" : "Create and Add Deals"}
          </button>
        </div>
      </div>
    </div>
  );
}
