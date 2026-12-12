import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ExternalLink, FileText, Plus, Search, Upload } from "lucide-react";
import {
  proposalsApi,
  type ProposalDetail,
  type ProposalList as ProposalListData,
  type ProposalStatus,
} from "../../api/proposals";
import { extractErrorMsg } from "../../utils/format";
import { fmtPrice } from "../../utils/price";
import { today } from "../../utils/date";
import { shortDate, modeLabel } from "../deals/DealParts";
import { DateInput } from "../DateInput";
import { VatHover, bothVat } from "../VatHover";
import { NewPropDocModal, ReasonModal, UploadNotes, fmtSize } from "./PropDocParts";
import { confirmDialog } from "../ConfirmDialog";
import { useAuth } from "../../context/AuthContext";

/**
 * Proposal Documents register (2026-12-10): the same tab in Price Batches and
 * Volume Discount Contracts. A list (Active by default, search by number /
 * title / customer) → one Proposal Document, all in tables: its details, its
 * PDFs (add, open, remove with a reason — never deleted) and what it backs,
 * line by line like the price list and contract screens (list prices, deal
 * lines, and each price batch / deal load with its lines).
 */
export type PropDocNav = {
  onOpenPriceBatch?: (id: number) => void;
  onOpenDealLoad?: (id: number) => void;
  onOpenContract?: (id: number) => void;
  /** A list price line: open that price list on the item. */
  onOpenPriceList?: (listId: number, code: string) => void;
};

/** The open Proposal Document is kept by the parent when given (openId /
 *  onOpenChange), so Back from a contract / batch / list opened from its
 *  lines returns to it. */
export function ProposalsTab({
  openId: openIdProp,
  onOpenChange,
  ...nav
}: PropDocNav & { openId?: number | null; onOpenChange?: (id: number | null) => void }) {
  const [own, setOwn] = useState<number | null>(null);
  const openId = onOpenChange ? (openIdProp ?? null) : own;
  const setOpenId = onOpenChange ?? setOwn;
  if (openId != null) return <ProposalScreen id={openId} onBack={() => setOpenId(null)} {...nav} />;
  return <ProposalList onOpen={setOpenId} />;
}

function ProposalList({ onOpen }: { onOpen: (id: number) => void }) {
  const [q, setQ] = useState("");
  // Active by default (the register will grow); expired ones only on request.
  const [status, setStatus] = useState<ProposalStatus>("active");
  const [data, setData] = useState<ProposalListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(
      () =>
        proposalsApi
          .list(q.trim() || undefined, status)
          .then(setData)
          .catch((e) => setError(extractErrorMsg(e, "Could not load the Proposal Documents"))),
      250,
    );
    return () => window.clearTimeout(t);
  }, [q, status]);
  const rows = data?.rows ?? null;
  return (
    <>
      <div className="flex items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
          <input className="input" style={{ width: 300, paddingLeft: 26 }} placeholder="Search number, title or customer…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="flex gap-1 text-xs">
          {(
            [
              ["active", `Active (${data?.counts.active ?? "…"})`],
              ["expired", `Expired (${data?.counts.expired ?? "…"})`],
              ["all", "All"],
            ] as [ProposalStatus, string][]
          ).map(([s, label]) => (
            <button
              key={s}
              className={`rounded border px-2 py-0.5 ${status === s ? "bg-blue-600 text-white border-blue-600" : "bg-white border-gray-300"}`}
              onClick={() => setStatus(s)}
              title={s === "active" ? "Agreed period not over yet, or no end date" : s === "expired" ? "Agreed period ended" : undefined}
            >
              {label}
            </button>
          ))}
        </div>
        {data && data.total > data.rows.length && (
          <span className="text-xs text-gray-500">
            Newest {data.rows.length} of {data.total}: search to find older ones
          </span>
        )}
        <button className="btn btn-primary ml-auto" onClick={() => setMaking(true)}>
          <Plus className="w-4 h-4" /> New Proposal Document
        </button>
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-100">
          <tr className="text-gray-700 border-b border-gray-300 text-left whitespace-nowrap">
            <th className="px-2 py-1.5">Proposal Document No</th>
            <th className="px-2 py-1.5">Title</th>
            <th className="px-2 py-1.5">Customer / Group</th>
            <th className="px-2 py-1.5">Agreed</th>
            <th className="px-2 py-1.5 text-right">PDFs</th>
            <th className="px-2 py-1.5 text-right">Used By</th>
            <th className="px-2 py-1.5">Created</th>
          </tr>
        </thead>
        <tbody>
          {rows == null ? (
            <tr>
              <td colSpan={7} className="px-2 py-6 text-center text-gray-500">Loading…</td>
            </tr>
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan={7} className="px-2 py-6 text-center text-gray-500">
                {q.trim()
                  ? "None match."
                  : status === "active"
                    ? "No active Proposal Documents."
                    : status === "expired"
                      ? "No expired Proposal Documents."
                      : "No Proposal Documents yet."}
                {status === "active" && (data?.counts.expired ?? 0) > 0 && (
                  <button className="ml-2 text-blue-700 hover:underline" onClick={() => setStatus("expired")}>
                    Look in Expired ({data?.counts.expired})
                  </button>
                )}
              </td>
            </tr>
          ) : (
            rows.map((p) => (
              <tr key={p.id} className="border-b border-gray-200 cursor-pointer hover:bg-blue-50" onClick={() => onOpen(p.id)}>
                <td className="px-2 py-1.5 font-semibold whitespace-nowrap">{p.number}</td>
                <td className="px-2 py-1.5">{p.title}</td>
                <td className="px-2 py-1.5 text-gray-600">{p.target_code}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-gray-600">
                  {p.date_from || p.date_to ? `${shortDate(p.date_from)} – ${shortDate(p.date_to)}` : ""}
                </td>
                <td className={`px-2 py-1.5 text-right ${p.files === 0 ? "text-amber-700 font-semibold" : ""}`}>{p.files}</td>
                <td className="px-2 py-1.5 text-right">{p.used_by}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-gray-600">
                  {p.created_by} · {shortDate(p.created_at)}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {making && (
        <NewPropDocModal
          onClose={() => setMaking(false)}
          onCreated={(p) => {
            setMaking(false);
            onOpen(p.id);
          }}
        />
      )}
    </>
  );
}

const STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  SUBMITTED: "Waiting for approval",
  SCHEDULED: "Approved",
  APPLIED: "In Evolution",
  CANCELLED: "Cancelled",
};
const ACTION_LABEL: Record<string, string> = { SET: "New price", END: "Stop / remove" };

/** A titled block with a table inside (the Proposal Document screen's sections). */
function Section({ title, right, children }: { title: React.ReactNode; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded border border-gray-200 bg-white">
      <div className="flex items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1.5">
        <div className="text-sm font-semibold text-gray-800">{title}</div>
        {right && <div className="ml-auto flex items-center gap-2">{right}</div>}
      </div>
      {children}
    </div>
  );
}

const TH = "px-2 py-1.5 text-left font-semibold text-gray-700 whitespace-nowrap";
const TD = "px-2 py-1";

function ProposalScreen({
  id,
  onBack,
  onOpenPriceBatch,
  onOpenDealLoad,
  onOpenContract,
  onOpenPriceList,
}: { id: number; onBack: () => void } & PropDocNav) {
  const [d, setD] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<null | { number: string; title: string; target_code: string; date_from: string; date_to: string; notes: string }>(null);
  const [busy, setBusy] = useState(false);
  const [uploadNotes, setUploadNotes] = useState<string[] | null>(null);
  // A PDF being removed (asks for the reason in a window).
  const [removing, setRemoving] = useState<{ id: number; name: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const load = useCallback(
    () => proposalsApi.get(id).then(setD).catch((e) => setError(extractErrorMsg(e, "Could not load the Proposal Document"))),
    [id],
  );
  useEffect(() => {
    load();
  }, [load]);

  async function run(fn: () => Promise<unknown>, msg: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(extractErrorMsg(e, msg));
    } finally {
      setBusy(false);
    }
  }

  async function del() {
    if (!d) return;
    const ok = await confirmDialog({
      title: "Delete This Proposal Document?",
      message: `${d.number}${d.title ? ` (${d.title})` : ""} and its PDFs are deleted, and it's taken off any draft it's linked to. Only possible while it backs nothing approved.`,
      confirmLabel: "Delete",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await proposalsApi.remove(d.id);
      onBack();
    } catch (e) {
      setError(extractErrorMsg(e, "Could not delete it"));
      setBusy(false);
    }
  }

  /** Add PDFs: picked with the button or dropped on the PDFs section. */
  const addFiles = (list: FileList | null) => {
    if (!d || !list) return;
    const all = Array.from(list);
    const pdfs = all.filter((f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"));
    const left = all.filter((f) => !pdfs.includes(f)).map((f) => `${f.name}: only PDF documents can be added.`);
    if (!pdfs.length) {
      setUploadNotes(left.length ? left : null);
      return;
    }
    run(
      () =>
        proposalsApi.upload(d.id, pdfs).then((r) => {
          const n = [...left, ...(r.upload_notes ?? [])];
          setUploadNotes(n.length ? n : null);
        }),
      "Could not add the PDFs",
    );
  };

  if (!d) {
    return (
      <div className="text-sm">
        <button className="btn btn-ghost" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        {error ? <div className="mt-2 text-red-700">{error}</div> : <div className="mt-2 text-gray-500">Loading…</div>}
      </div>
    );
  }
  const live = d.file_list.filter((f) => !f.removed);
  const removed = d.file_list.filter((f) => f.removed);
  const expired = !!d.date_to && d.date_to < today();
  const L = d.lines;
  const lineCount =
    L.list_prices.length + L.deal_lines.length + L.price_batches.reduce((n, b) => n + b.lines.length, 0) + L.deal_loads.reduce((n, b) => n + b.lines.length, 0);

  return (
    <div className="flex flex-col gap-3">
      {/* Header: back, number, actions */}
      <div className="flex items-center gap-3">
        <button className="btn btn-ghost" onClick={onBack} title="Back to Proposal Documents">
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        <h2 className="text-lg font-semibold">
          <span className="mr-2 rounded bg-red-50 px-1.5 py-0.5 align-middle text-xs font-semibold uppercase text-red-700">Proposal Document</span>
          {d.number}
        </h2>
        <span
          className={`rounded px-1.5 py-0.5 text-xs font-semibold ${expired ? "bg-gray-200 text-gray-700" : "bg-emerald-100 text-emerald-800"}`}
          title={expired ? "The agreed period has ended" : "Agreed period not over yet, or no end date"}
        >
          {expired ? "Expired" : "Active"}
        </span>
        {!edit && (
          <>
            <button
              className="ml-auto btn btn-secondary"
              onClick={del}
              disabled={busy || !d.can_delete}
              title={
                d.can_delete
                  ? "Made by mistake? Delete it (it backs nothing approved yet)"
                  : "It backs approved prices or deals, so it stays for the record: remove a wrong PDF or edit the details instead"
              }
            >
              Delete
            </button>
            <button
              className="btn btn-secondary"
              onClick={() =>
                setEdit({
                  number: d.number,
                  title: d.title,
                  target_code: d.target_code ?? "",
                  date_from: d.date_from ?? "",
                  date_to: d.date_to ?? "",
                  notes: d.notes,
                })
              }
            >
              Edit Details
            </button>
          </>
        )}
      </div>
      {/* Who and when (and the notes), small, under the title. */}
      <div className="-mt-2 text-xs text-gray-500">
        Created by {d.created_by} · {shortDate(d.created_at)}
        {d.updated_by ? ` · changed by ${d.updated_by} · ${shortDate(d.updated_at)}` : ""}
        {d.notes && <span className="ml-3 text-gray-700">Notes: {d.notes}</span>}
      </div>
      {error && <div className="max-w-xl self-start rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
      {d.same_number.length > 0 && (
        <div className="max-w-2xl self-start rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
          The same number is also on Proposal Document {d.same_number.map((s) => `#${s.id}${s.title ? ` (${s.title})` : ""}`).join(", ")}.
        </div>
      )}

      {/* Details and PDFs side by side. */}
      <div className="grid gap-3" style={{ gridTemplateColumns: "minmax(0, 2fr) minmax(0, 3fr)" }}>
        {/* Details: a two-column table */}
        <Section title="Details">
          {edit ? (
            <div className="grid grid-cols-2 gap-3 p-3 text-sm">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Proposal Document No *</span>
                <input className="input" value={edit.number} maxLength={50} onChange={(e) => setEdit({ ...edit, number: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Customer / group</span>
                <input className="input" value={edit.target_code} maxLength={60} onChange={(e) => setEdit({ ...edit, target_code: e.target.value })} />
              </label>
              <label className="col-span-2 flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Title</span>
                <input className="input" value={edit.title} maxLength={200} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
              </label>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Agreed from</span>
                <div style={{ width: 150 }}>
                  <DateInput value={edit.date_from} onChange={(v) => setEdit({ ...edit, date_from: v })} />
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Agreed to</span>
                <div style={{ width: 150 }}>
                  <DateInput value={edit.date_to} onChange={(v) => setEdit({ ...edit, date_to: v })} />
                </div>
              </div>
              <label className="col-span-2 flex flex-col gap-1">
                <span className="text-xs font-semibold text-gray-600">Notes</span>
                <textarea className="input" rows={2} value={edit.notes} maxLength={1000} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
              </label>
              <div className="col-span-2 flex justify-end gap-2">
                <button className="btn btn-secondary" onClick={() => setEdit(null)} disabled={busy}>
                  Cancel
                </button>
                <button
                  className="btn btn-primary"
                  disabled={busy || !edit.number.trim()}
                  onClick={() =>
                    run(
                      () =>
                        proposalsApi
                          .update(d.id, {
                            number: edit.number.trim(),
                            title: edit.title.trim() || null,
                            target_code: edit.target_code.trim() || null,
                            date_from: edit.date_from || null,
                            date_to: edit.date_to || null,
                            notes: edit.notes.trim() || null,
                          })
                          .then(() => setEdit(null)),
                      "Could not save",
                    )
                  }
                >
                  Save
                </button>
              </div>
            </div>
          ) : (
            <table className="w-full text-xs">
              <tbody>
                {(
                  [
                    ["Proposal Document No", <b key="n">{d.number}</b>],
                    ["Title", d.title || <span className="text-gray-400">—</span>],
                    ["Customer / group", d.target_code || <span className="text-gray-400">—</span>],
                    [
                      "Agreed period",
                      d.date_from || d.date_to ? (
                        <span>
                          {shortDate(d.date_from)} – {shortDate(d.date_to)}
                        </span>
                      ) : (
                        <span className="text-gray-400">not given</span>
                      ),
                    ],
                  ] as [string, React.ReactNode][]
                ).map(([k, v]) => (
                  <tr key={k} className="border-b border-gray-100 last:border-0">
                    <td className="w-36 px-3 py-1.5 align-top font-semibold text-gray-600 whitespace-nowrap">{k}</td>
                    <td className="px-3 py-1.5">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>

        {/* PDFs: a table; Add PDFs at the top (or drop them on the section) */}
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            addFiles(e.dataTransfer.files);
          }}
        >
          <Section
            title={`PDFs (${live.length})`}
            right={
              <>
                <span className="text-[11px] text-gray-500">or drop PDFs here</span>
                <button className="btn btn-secondary py-0.5 px-2 text-xs" disabled={busy} onClick={() => fileInput.current?.click()}>
                  <Upload className="w-3.5 h-3.5" /> Add PDFs
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".pdf,application/pdf"
                  multiple
                  hidden
                  onChange={(e) => {
                    addFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
              </>
            }
          >
            {uploadNotes && (
              <div className="p-2">
                <UploadNotes notes={uploadNotes} onClose={() => setUploadNotes(null)} />
              </div>
            )}
            <table className="w-full text-xs">
              <thead className="bg-white">
                <tr className="border-b border-gray-200">
                  <th className={TH}>File</th>
                  <th className={`${TH} text-right`}>Size</th>
                  <th className={TH}>Note</th>
                  <th className={TH}>Added</th>
                  <th className={TH}></th>
                </tr>
              </thead>
              <tbody>
                {live.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-2 py-3 text-center text-amber-700">
                      No PDF yet: add the proposal document.
                    </td>
                  </tr>
                )}
                {live.map((f) => (
                  <tr key={f.id} className="row-hl border-b border-gray-100">
                    <td className={TD}>
                      <button className="flex items-center gap-1 text-left text-blue-700 hover:underline" onClick={() => proposalsApi.openFile(f.id).catch(() => undefined)}>
                        <FileText className="w-3.5 h-3.5 shrink-0 text-red-600" />
                        <span className="truncate">{f.file_name}</span>
                      </button>
                    </td>
                    <td className={`${TD} text-right text-gray-600 whitespace-nowrap`}>{fmtSize(f.size)}</td>
                    <td className={`${TD} text-gray-600`}>{f.note}</td>
                    <td className={`${TD} text-gray-600 whitespace-nowrap`}>
                      {f.uploaded_by} · {shortDate(f.uploaded_at)}
                    </td>
                    <td className={`${TD} text-right`}>
                      <button
                        className="text-gray-500 hover:text-red-600"
                        title="Remove (kept for the record)"
                        onClick={() => setRemoving({ id: f.id, name: f.file_name })}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {removed.map((f) => (
                  <tr key={f.id} className="border-b border-gray-100 text-gray-400">
                    <td className={TD}>
                      <button className="line-through hover:underline" onClick={() => proposalsApi.openFile(f.id).catch(() => undefined)}>
                        {f.file_name}
                      </button>
                    </td>
                    <td className={`${TD} text-right whitespace-nowrap`}>{fmtSize(f.size)}</td>
                    <td className={TD} colSpan={3}>
                      Removed by {f.removed_by} · {shortDate(f.removed_at)}: {f.removed_reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        </div>
      </div>

      {/* Used By: the lines it backs, laid out like the price list / contract screens */}
      <Section title={`Used By (${lineCount} line${lineCount === 1 ? "" : "s"})`}>
        {lineCount === 0 && L.price_batches.length === 0 && L.deal_loads.length === 0 && (
          <div className="px-3 py-3 text-xs text-gray-500">
            Not linked yet. Link it from a price batch, a deal load, a contract (tick deals) or a price list (tick items).
          </div>
        )}

        {L.list_prices.length > 0 && (
          <SubTable title={`List prices (${L.list_prices.length})`}>
            <thead>
              <tr className="border-b border-gray-200">
                <th className={TH}>Code</th>
                <th className={TH}>Description</th>
                <th className={TH}>Category</th>
                <th className={`${TH} text-right`}>Pack</th>
                <th className={TH}>Price List</th>
                <th className={`${TH} text-right`}>Price (Incl)</th>
                <th className={TH}>Linked</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {L.list_prices.map((r) => (
                <tr key={r.link_id} className="row-hl border-b border-gray-100">
                  <td className={`${TD} font-mono`}>{r.code}</td>
                  <td className={TD}>{r.description}</td>
                  <td className={`${TD} text-gray-600`}>{r.item_group}</td>
                  <td className={`${TD} text-right`}>{r.pack_size}</td>
                  <td className={`${TD} whitespace-nowrap`}>
                    {onOpenPriceList ? (
                      <button
                        className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                        onClick={() => onOpenPriceList(r.price_list_id, r.code)}
                        title="Open this price list on this item"
                      >
                        <ExternalLink className="w-3 h-3" /> {r.price_list}
                      </button>
                    ) : (
                      r.price_list
                    )}
                  </td>
                  <td className={`${TD} text-right font-mono whitespace-nowrap`}>
                    {r.incl != null ? (
                      <VatHover label="Price" incl={r.incl} excl={r.excl} packSize={r.pack_size}>
                        {fmtPrice(r.incl)}
                      </VatHover>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className={`${TD} text-gray-500 whitespace-nowrap`}>
                    {r.linked_by} · {shortDate(r.linked_at)}
                  </td>
                  <td className={`${TD} text-right`}>
                    <UnlinkBtn linkId={r.link_id} label={`${r.code} on ${r.price_list}`} onDone={load} />
                  </td>
                </tr>
              ))}
            </tbody>
          </SubTable>
        )}

        {L.deal_lines.length > 0 && (
          <SubTable title={`Deal lines (${L.deal_lines.length})`}>
            <thead>
              <tr className="border-b border-gray-200">
                <th className={TH}>Code</th>
                <th className={TH}>Description</th>
                <th className={TH}>Customer / Group</th>
                <th className={TH}>From</th>
                <th className={TH}>To</th>
                <th className={`${TH} text-right`}>Deal Price</th>
                <th className={TH}>Status</th>
                <th className={TH}>Contract</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {L.deal_lines.map((r) =>
                r.missing ? (
                  <tr key={r.link_id} className="border-b border-gray-100 text-gray-400">
                    <td className={TD} colSpan={8}>
                      Deal line {r.line_id}: no longer in Evolution
                    </td>
                    <td className={`${TD} text-right`}>
                      <UnlinkBtn linkId={r.link_id} label={`deal line ${r.line_id}`} onDone={load} />
                    </td>
                  </tr>
                ) : (
                  <tr key={r.link_id} className="row-hl border-b border-gray-100">
                    <td className={`${TD} font-mono`}>
                      {onOpenContract && r.contract_id != null ? (
                        <button className="text-blue-700 hover:underline" onClick={() => onOpenContract(r.contract_id!)} title="Open the contract">
                          {r.stock_code}
                        </button>
                      ) : (
                        r.stock_code
                      )}
                    </td>
                    <td className={TD}>{r.description}</td>
                    <td className={`${TD} text-gray-600`}>{r.target}</td>
                    <td className={`${TD} whitespace-nowrap`}>{shortDate(r.eff)}</td>
                    <td className={`${TD} whitespace-nowrap`}>{shortDate(r.exp)}</td>
                    <td className={`${TD} text-right font-mono whitespace-nowrap`}>
                      {r.price != null ? (
                        <>
                          {fmtPrice(r.price)} <span className="font-sans text-[10px] text-gray-400">{modeLabel(r.mode)}</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={TD}>
                      <span
                        className={`rounded px-1.5 text-[11px] font-semibold ${
                          r.status === "ACTIVE" ? "bg-emerald-100 text-emerald-800" : r.status === "FUTURE" ? "bg-blue-50 text-blue-800" : "bg-gray-100 text-gray-600"
                        }`}
                      >
                        {r.status}
                      </span>
                    </td>
                    <td className={`${TD} whitespace-nowrap`}>
                      {onOpenContract && r.contract_id != null ? (
                        <button className="inline-flex items-center gap-1 text-blue-700 hover:underline" onClick={() => onOpenContract(r.contract_id!)}>
                          <ExternalLink className="w-3 h-3" /> #{r.contract_id}
                        </button>
                      ) : (
                        <span className="text-gray-500">#{r.contract_id}</span>
                      )}
                    </td>
                    <td className={`${TD} text-right`}>
                      <UnlinkBtn linkId={r.link_id} label={`the ${r.stock_code} deal (${shortDate(r.eff)} – ${shortDate(r.exp)})`} onDone={load} />
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </SubTable>
        )}

        {L.price_batches.map((b) => (
          <SubTable
            key={`pb${b.id}`}
            title={
              <span className="inline-flex flex-wrap items-center gap-2">
                Price batch #{b.id}
                {b.description && <span className="font-normal text-gray-600">{b.description}</span>}
                <span className="font-normal text-gray-500">
                  · from {shortDate(b.effective_date)} · Evolution {shortDate(b.evo_date)} · {STATUS_LABEL[b.status] ?? b.status}
                </span>
                {onOpenPriceBatch && (
                  <button className="inline-flex items-center gap-1 font-normal text-blue-700 hover:underline" onClick={() => onOpenPriceBatch(b.id)}>
                    <ExternalLink className="w-3 h-3" /> Open
                  </button>
                )}
                <span className="font-normal">
                  <UnlinkBtn
                    linkId={b.link_id}
                    label={`price batch #${b.id}`}
                    draft={b.status === "DRAFT" || b.status === "SUBMITTED"}
                    onDone={load}
                  />
                </span>
              </span>
            }
          >
            <thead>
              <tr className="border-b border-gray-200">
                <th className={TH}>Code</th>
                <th className={TH}>Description</th>
                <th className={TH}>Price List</th>
                <th className={`${TH} text-right`}>Was (Incl)</th>
                <th className={`${TH} text-right`}>New (Incl)</th>
                <th className={TH}>Typed</th>
              </tr>
            </thead>
            <tbody>
              {b.lines.map((r, i) => (
                <tr key={i} className="row-hl border-b border-gray-100">
                  <td className={`${TD} font-mono`}>{r.code}</td>
                  <td className={TD}>{r.description}</td>
                  <td className={TD}>{r.price_list}</td>
                  <td className={`${TD} text-right font-mono text-gray-600`}>{r.old_incl != null ? fmtPrice(r.old_incl) : "—"}</td>
                  <td className={`${TD} text-right font-mono font-semibold`}>
                    {r.new_incl != null ? (
                      <VatHover label="New" incl={r.new_incl} excl={r.new_excl} packSize={r.pack_size}>
                        {fmtPrice(r.new_incl)}
                      </VatHover>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className={`${TD} text-gray-600 whitespace-nowrap`}>
                    {r.entered_price != null ? fmtPrice(r.entered_price) : ""} {r.entered_as === "P" ? "pack" : "unit"} {r.incl_excl === "E" ? "excl" : "incl"}
                  </td>
                </tr>
              ))}
            </tbody>
          </SubTable>
        ))}

        {L.deal_loads.map((b) => (
          <SubTable
            key={`dl${b.id}`}
            title={
              <span className="inline-flex flex-wrap items-center gap-2">
                Deal load #{b.id}
                {b.description && <span className="font-normal text-gray-600">{b.description}</span>}
                <span className="font-normal text-gray-500">
                  · {b.targets} · {STATUS_LABEL[b.status] ?? b.status}
                </span>
                {onOpenDealLoad && (
                  <button className="inline-flex items-center gap-1 font-normal text-blue-700 hover:underline" onClick={() => onOpenDealLoad(b.id)}>
                    <ExternalLink className="w-3 h-3" /> Open
                  </button>
                )}
                <span className="font-normal">
                  <UnlinkBtn
                    linkId={b.link_id}
                    label={`deal load #${b.id}`}
                    draft={b.status === "DRAFT" || b.status === "SUBMITTED"}
                    onDone={load}
                  />
                </span>
              </span>
            }
          >
            <thead>
              <tr className="border-b border-gray-200">
                <th className={TH}>Code</th>
                <th className={TH}>Description</th>
                <th className={TH}>What</th>
                <th className={TH}>From</th>
                <th className={TH}>To</th>
                <th className={`${TH} text-right`}>Deal Price</th>
              </tr>
            </thead>
            <tbody>
              {b.lines.map((r, i) => (
                <tr key={i} className="row-hl border-b border-gray-100">
                  <td className={`${TD} font-mono`}>{r.code}</td>
                  <td className={TD}>{r.description}</td>
                  <td className={`${TD} text-gray-600`}>{ACTION_LABEL[r.action] ?? r.action}</td>
                  <td className={`${TD} whitespace-nowrap`}>{shortDate(r.eff)}</td>
                  <td className={`${TD} whitespace-nowrap`}>{r.exp ? shortDate(r.exp) : ""}</td>
                  <td className={`${TD} text-right font-mono whitespace-nowrap`}>
                    {r.price != null ? (
                      <VatHover label="Deal price" {...bothVat(r.price, r.incl_excl, r.tax_rate)} packSize={r.pack_size}>
                        {fmtPrice(r.price)}
                      </VatHover>
                    ) : (
                      "—"
                    )}
                    {r.price != null && <span className="ml-1 font-sans text-[10px] text-gray-400">{modeLabel(r.incl_excl)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </SubTable>
        ))}

        {removing && (
          <ReasonModal
            title="Remove PDF"
            message={
              <>
                Remove <b>{removing.name}</b>? It stays on record (shown as removed) and can still be opened.
              </>
            }
            confirmLabel="Remove"
            onClose={() => setRemoving(null)}
            onConfirm={async (reason) => {
              await proposalsApi.removeFile(removing.id, reason);
              setRemoving(null);
              await load();
            }}
          />
        )}

        {/* Unlinked (kept on record): what, who, when, why. */}
        {(d.removed_links ?? []).length > 0 && (
          <SubTable title={<span className="text-gray-500">Unlinked ({d.removed_links.length}, kept on record)</span>}>
            <tbody>
              {d.removed_links.map((r) => (
                <tr key={r.link_id} className="border-b border-gray-100 text-gray-500">
                  <td className={`${TD} line-through`}>{r.what}</td>
                  <td className={TD}>{r.reason}</td>
                  <td className={`${TD} whitespace-nowrap text-right`}>
                    {r.removed_by} · {shortDate(r.removed_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </SubTable>
        )}
      </Section>
    </div>
  );
}

/** Unlink a line / batch / load from this Proposal Document (2026-12-11).
 *  A draft (or one waiting for approval): taken off straight away. Anything
 *  else: supervisors ("proposals.unlink"), with a reason, kept on record. */
function UnlinkBtn({ linkId, label, draft, onDone }: { linkId: number; label: string; draft?: boolean; onDone: () => void }) {
  const { can } = useAuth();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  if (!draft && !can("proposals.unlink")) return null;
  return (
    <>
      <button
        className="text-red-700 hover:underline disabled:opacity-50"
        disabled={busy}
        title={draft ? "Take it off this draft" : "Unlink (kept on record)"}
        onClick={async () => {
          if (!draft) return setAsking(true);
          const ok = await confirmDialog({
            title: "Take It Off This Draft?",
            message: `This Proposal Document is taken off ${label}. Link the right one there afterwards.`,
            confirmLabel: "Take off",
          });
          if (!ok) return;
          setBusy(true);
          try {
            await proposalsApi.unlink(linkId);
            onDone();
          } finally {
            setBusy(false);
          }
        }}
      >
        Unlink
      </button>
      {asking && (
        <ReasonModal
          title="Unlink Proposal Document"
          message={<>Take this Proposal Document off {label}? Then link the right one.</>}
          confirmLabel="Unlink"
          onClose={() => setAsking(false)}
          onConfirm={async (reason) => {
            await proposalsApi.unlinkWithReason(linkId, reason);
            setAsking(false);
            onDone();
          }}
        />
      )}
    </>
  );
}

function SubTable({ title, children }: { title: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="border-b border-gray-200 last:border-0">
      <div className="px-3 pt-2 pb-1 text-xs font-semibold text-gray-700">{title}</div>
      <table className="w-full text-xs">{children}</table>
    </div>
  );
}
