import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, Pencil, Plus, RefreshCw, X } from "lucide-react";
import {
  dealsApi,
  type ContractDetail,
  type ContractSummary,
  type DealLine,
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
import { DealLoadEditor } from "./DealLoadEditor";
import { TargetKind, TargetSearch, WriteLogTable, dayBefore, modeLabel, shortDate, toIso } from "./DealParts";

/**
 * Pricing → Volume Discount Contracts.
 *  - Contracts: every customer / group contract in Evolution, its deal lines
 *    (active, future, expired), name / on hold / description (approvers).
 *  - Deal Loads: deals loaded in the app — many items x many customers /
 *    groups at once, unit or pack prices — approved like price batches;
 *    approving writes them to Evolution (services/deals.py).
 */
type Tab = "contracts" | "loads";

export function DealsScreen({
  onBack,
  badges,
}: {
  onBack: () => void;
  badges?: { to_approve: number; sent_back: number };
}) {
  const { can } = useAuth();
  const canApprove = can("deals.approve");
  const [tab, setTab] = useState<Tab>("contracts");
  const [contractId, setContractId] = useState<number | null>(null);
  const [loadId, setLoadId] = useState<number | null>(null);
  // Where the load editor's Back goes.
  const [loadFrom, setLoadFrom] = useState<"list" | "contract">("list");
  const [newLoad, setNewLoad] = useState<{ targets: TargetHit[]; endLines?: DealLine[] } | null>(null);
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

  const startLoad = (targets: TargetHit[], endLines?: DealLine[]) => setNewLoad({ targets, endLines });

  return (
    <div className="screen h-full overflow-y-auto">
      {contractId != null ? (
        <ContractView
          key={`${contractId}-${listKey}`}
          contractId={contractId}
          canApprove={canApprove}
          onBack={() => setContractId(null)}
          onOpenLoad={(id) => {
            setLoadFrom("contract");
            setLoadId(id);
          }}
          onNewLoad={startLoad}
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
                <Plus className="w-4 h-4" /> New Deal Load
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
          </div>
          {tab === "contracts" ? (
            <ContractList key={listKey} onOpen={setContractId} />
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

function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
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
}: {
  contractId: number;
  canApprove: boolean;
  onBack: () => void;
  onOpenLoad: (id: number) => void;
  onNewLoad: (targets: TargetHit[], endLines?: DealLine[]) => void;
}) {
  const [c, setC] = useState<ContractDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<LineFilter>("current");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState(false);
  const [log, setLog] = useState<WriteLogRow[] | null>(null);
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
        .filter((l) => !term || l.stock_code.toLowerCase().includes(term) || l.description.toLowerCase().includes(term)),
    [c, filter, term],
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
        <div className="flex gap-2">
          <button
            className="btn btn-secondary"
            disabled={picked.size === 0}
            onClick={() => onNewLoad([target], c.deal_lines.filter((l) => picked.has(l.line_id)))}
            title="A deal load that ends the ticked items' deals (approved like any load)"
          >
            End Ticked Deals…
          </button>
          <button className="btn btn-primary" onClick={() => onNewLoad([target])}>
            <Plus className="w-4 h-4" /> Load Deals
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-start gap-x-6 gap-y-1 text-xs text-gray-700 rounded border border-gray-200 bg-white px-3 py-2">
        <div>
          Contract <b>#{c.id}</b>: <b>{c.name || "(no name)"}</b>
          {c.on_hold && (
            <span className="ml-1 rounded bg-red-100 px-1 text-[10px] font-semibold text-red-700">
              ON HOLD — no deal on this contract applies
            </span>
          )}
        </div>
        <div>Price list: {c.price_list ?? "—"}</div>
        {c.description && <div className="text-gray-600">{c.description}</div>}
        {canApprove && (
          <button className="text-blue-700 hover:underline inline-flex items-center gap-1" onClick={() => setEditing(true)}>
            <Pencil className="w-3 h-3" /> Edit name / on hold / description
          </button>
        )}
        <button
          className="text-blue-700 hover:underline"
          onClick={() => (log ? setLog(null) : dealsApi.contractLog(c.id).then(setLog).catch(() => setLog([])))}
        >
          {log ? "Hide changes made from this app" : "Changes made from this app"}
        </button>
      </div>
      {c.pending_loads.length > 0 && (
        <div className="text-xs rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-amber-900">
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
        <div className="border border-gray-200 rounded max-h-64 overflow-auto">
          <WriteLogTable rows={log} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input className="input" style={{ width: 220 }} placeholder="Search code / description…" value={q} onChange={(e) => setQ(e.target.value)} />
        {(["current", "expired", "all"] as LineFilter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-2 py-0.5 rounded border ${filter === f ? "bg-blue-600 text-white border-blue-600" : "bg-white border-gray-300"}`}
          >
            {f === "current" ? `Active & Future (${counts.current})` : f === "expired" ? `Expired (${counts.expired})` : "All"}
          </button>
        ))}
        <span className="ml-auto text-gray-500">{picked.size} ticked</span>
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
              <th className="px-2 py-1.5 text-right">Deal Price</th>
              <th className="px-2 py-1.5 text-right">List (Incl)</th>
              <th className="px-2 py-1.5 text-right">vs List</th>
              <th className="px-2 py-1.5">Status</th>
              <th className="px-2 py-1.5 text-gray-400">Line #</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 ? (
              <tr>
                <td colSpan={10} className="px-2 py-6 text-center text-gray-500">
                  No deals here.
                </td>
              </tr>
            ) : (
              lines.map((l) => {
                const incl = l.price != null ? (l.mode === "E" ? null : l.price) : null;
                const vs = incl != null && l.list_incl ? ((incl - l.list_incl) / l.list_incl) * 100 : null;
                return (
                  <tr key={l.line_id} className={`border-b border-gray-100 ${l.status === "EXPIRED" ? "text-gray-400" : ""}`}>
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
                    <td className="px-2 py-1 whitespace-nowrap">{l.description}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{shortDate(l.eff)}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{shortDate(l.exp)}</td>
                    <td className="px-2 py-1 text-right font-mono whitespace-nowrap">
                      {l.price != null ? fmtPrice(l.price) : "—"} <span className="text-gray-400">{modeLabel(l.mode)}</span>
                      {l.warning && (
                        <span title={l.warning}>
                          <AlertTriangle className="inline w-3 h-3 ml-1 text-amber-600" />
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-right font-mono">{l.list_incl != null ? fmtPrice(l.list_incl) : "—"}</td>
                    <td className="px-2 py-1 text-right">{vs != null ? `${vs > 0 ? "+" : ""}${vs.toFixed(1)}%` : ""}</td>
                    <td className="px-2 py-1">
                      <LineStatus status={l.status} />
                    </td>
                    <td className="px-2 py-1 text-gray-400">{l.line_id}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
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
      <div className="modal" style={{ minWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Edit Contract #{contract.id}</h2>
        </div>
        <p className="text-xs text-gray-600">Saved to Evolution straight away (logged).</p>
        <label className="block text-xs font-semibold mt-2">Contract Name</label>
        <input className="input" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <label className="inline-flex items-center gap-1.5 text-sm mt-2">
          <input type="checkbox" checked={onHold} onChange={(e) => setOnHold(e.target.checked)} />
          Contract on hold <span className="text-xs text-gray-500">(none of its deals apply while on hold)</span>
        </label>
        <label className="block text-xs font-semibold mt-2">Description</label>
        <textarea className="input" rows={3} value={descr} onChange={(e) => setDescr(e.target.value)} />
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-3">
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
      <div className="modal" style={{ minWidth: 480 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">New Contract</h2>
        </div>
        <p className="text-xs text-gray-600">
          One contract per customer or customer group, as in Evolution. You don't need this to load deals: a deal load
          creates the contract when it's approved.
        </p>
        <label className="block text-xs font-semibold mt-2">Customer or Group</label>
        {target ? (
          <div className="flex items-center gap-2 text-sm">
            <TargetKind type={target.target_type} /> <span className="font-mono">{target.code}</span> {target.name}
            <button className="text-gray-500" onClick={() => setTarget(null)} title="Change">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <TargetSearch
            width={420}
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
        <label className="block text-xs font-semibold mt-2">Contract Name</label>
        <input className="input" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <label className="inline-flex items-center gap-1.5 text-sm mt-2">
          <input type="checkbox" checked={onHold} onChange={(e) => setOnHold(e.target.checked)} /> Contract on hold
        </label>
        <label className="block text-xs font-semibold mt-2">Description</label>
        <textarea className="input" rows={2} value={descr} onChange={(e) => setDescr(e.target.value)} />
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-3">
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
          Show approved and cancelled loads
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
              <th className="px-2 py-1.5 text-right">Lines</th>
              <th className="px-2 py-1.5">Dates</th>
              <th className="px-2 py-1.5">By</th>
            </tr>
          </thead>
          <tbody>
            {rows == null ? (
              <tr>
                <td colSpan={7} className="px-2 py-6 text-center text-gray-500">
                  Loading…
                </td>
              </tr>
            ) : shown.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-2 py-6 text-center text-gray-500">
                  No deal loads{showDone ? "" : " open"}. Start one with New Deal Load.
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
  onClose,
  onCreated,
}: {
  initialTargets: TargetHit[];
  /** "End ticked deals" from a contract: the load starts with END lines. */
  endLines?: DealLine[];
  onClose: () => void;
  onCreated: (id: number) => void;
}) {
  const ending = !!endLines?.length;
  const [targets, setTargets] = useState<TargetHit[]>(initialTargets);
  const [description, setDescription] = useState(ending ? "End deals" : "");
  const [eff, setEff] = useState(nextBusinessDay());
  const [exp, setExp] = useState(() => {
    const d = new Date(`${nextBusinessDay()}T00:00:00`);
    d.setMonth(d.getMonth() + 1);
    return toIso(d);
  });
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
      }
      onCreated(d.id);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not create the deal load"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal" style={{ minWidth: 520, maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{ending ? "End Deals" : "New Deal Load"}</h2>
        </div>
        <label className="block text-xs font-semibold">Description</label>
        <input
          className="input"
          maxLength={200}
          placeholder="e.g. December yoghurt promo"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          autoFocus
        />
        <label className="block text-xs font-semibold mt-2">Customers and Groups</label>
        <div className="flex flex-wrap gap-1 mb-1">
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
        {!ending && <TargetSearch width={420} exclude={targets.map(key)} onPick={(t) => setTargets((p) => [...p, t])} />}
        <p className="text-[11px] text-gray-500 mt-1">
          Every line goes to every customer / group here. A customer or group without a contract gets one when the load is
          approved.
        </p>
        {ending ? (
          <div className="mt-2 text-sm">
            <div className="text-xs text-gray-600 mb-1">
              {endLines!.length} deal{endLines!.length === 1 ? "" : "s"} ticked. Last day they apply:
            </div>
            <div className="flex items-center gap-2">
              <div style={{ width: 150 }}>
                <DateInput value={endOn} onChange={setEndOn} />
              </div>
              <span className="text-xs text-gray-500">(yesterday = they stop today; deals that start later are removed)</span>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-3 mt-2">
            <div>
              <label className="block text-xs font-semibold">Deals From</label>
              <div style={{ width: 140 }}>
                <DateInput value={eff} onChange={setEff} />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold">To (Last Day)</label>
              <div style={{ width: 140 }}>
                <DateInput value={exp} onChange={setExp} />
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
            <span className="text-[11px] text-gray-500 pb-1">Each line can have its own dates in the load.</span>
          </div>
        )}
        {error && <div className="text-sm text-red-700 mt-2">{error}</div>}
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || targets.length === 0} onClick={create}>
            {busy ? "Creating…" : ending ? "Create the End Load" : "Create and Add Deals"}
          </button>
        </div>
      </div>
    </div>
  );
}
