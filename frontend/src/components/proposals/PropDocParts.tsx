import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, Link2, Plus, Search, Upload, X } from "lucide-react";
import { proposalsApi, type LinkedProposal, type PropDocRef, type ProposalDetail, type ProposalSummary } from "../../api/proposals";
import { extractErrorMsg } from "../../utils/format";
import { backdropClose } from "../../utils/backdrop";
import { DateInput } from "../DateInput";
import { MenuPopover } from "../PriceBatchEditor";
import { useAuth } from "../../context/AuthContext";

/**
 * Proposal Documents (2026-12-10) — shared pieces: the PDF drop zone, the 📄
 * chip on lines, "New Proposal Document" / "Link Proposal Document" windows
 * and the Proposal Document box on a deal load / price batch. PDF only (the
 * server checks the content too). Duplicates are found by content, whatever
 * the file is called, and reported after an upload.
 */

export const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const isPdfName = (f: File) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");

/** What the server said about duplicates after an upload. */
export function UploadNotes({ notes, onClose }: { notes?: string[] | null; onClose?: () => void }) {
  if (!notes?.length) return null;
  return (
    <div className="flex items-start gap-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
      <ul className="flex-1 list-disc pl-4">
        {notes.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
      {onClose && (
        <button className="text-amber-700 hover:text-amber-900" onClick={onClose} title="Close">
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

/** Drag PDFs in, or click to pick them. */
export function PdfDrop({ files, onChange, compact }: { files: File[]; onChange: (f: File[]) => void; compact?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [bad, setBad] = useState<string | null>(null);
  const add = (list: FileList | null) => {
    if (!list) return;
    const all = Array.from(list);
    const ok = all.filter(isPdfName);
    setBad(all.length > ok.length ? `Only PDF documents: ${all.filter((f) => !isPdfName(f)).map((f) => f.name).join(", ")} left out.` : null);
    onChange([...files, ...ok.filter((f) => !files.some((x) => x.name === f.name && x.size === f.size))]);
  };
  return (
    <div>
      <div
        className={`flex cursor-pointer items-center justify-center gap-2 rounded border-2 border-dashed px-3 text-xs ${
          compact ? "py-2" : "py-4"
        } ${over ? "border-blue-400 bg-blue-50 text-blue-800" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          add(e.dataTransfer.files);
        }}
      >
        <Upload className="w-4 h-4" /> Drop the proposal PDFs here, or click to pick them
        <input ref={input} type="file" accept=".pdf,application/pdf" multiple hidden onChange={(e) => add(e.target.files)} />
      </div>
      {bad && <div className="mt-1 text-xs text-amber-700">{bad}</div>}
      {files.length > 0 && (
        <ul className="mt-1 text-xs">
          {files.map((f, i) => (
            <li key={i} className="flex items-center gap-1">
              <FileText className="w-3 h-3 text-red-600" /> {f.name} <span className="text-gray-400">{fmtSize(f.size)}</span>
              <button className="ml-1 text-gray-400 hover:text-red-600" onClick={() => onChange(files.filter((_, j) => j !== i))} title="Leave out">
                <X className="w-3 h-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The PDFs of one Proposal Document (loaded when shown), each opens in a new tab. */
function FileListOf({ id }: { id: number }) {
  const [d, setD] = useState<ProposalDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    proposalsApi.get(id).then(setD).catch((e) => setErr(extractErrorMsg(e, "Could not load the Proposal Document")));
  }, [id]);
  if (err) return <div className="text-red-700">{err}</div>;
  if (!d) return <div className="text-gray-500">Loading…</div>;
  const live = d.file_list.filter((f) => !f.removed);
  return (
    <div>
      <div className="font-semibold text-gray-800">
        Proposal Document {d.number}
        {d.title ? <span className="font-normal text-gray-600"> · {d.title}</span> : null}
      </div>
      {live.length === 0 && <div className="mt-1 text-amber-700">No PDF yet.</div>}
      {live.map((f) => (
        <button
          key={f.id}
          className="mt-1 flex w-full items-center gap-1 text-left text-blue-700 hover:underline"
          onClick={() => proposalsApi.openFile(f.id).catch(() => undefined)}
        >
          <FileText className="w-3.5 h-3.5 shrink-0 text-red-600" />
          <span className="truncate">{f.file_name}</span>
          {f.note && <span className="text-gray-500">· {f.note}</span>}
        </button>
      ))}
    </div>
  );
}

/** Ask for a reason in a proper window (unlink, remove a PDF), 2026-12-11.
 *  `onConfirm` does the work; an error stays in the window. */
export function ReasonModal({
  title,
  message,
  confirmLabel,
  onClose,
  onConfirm,
}: {
  title: string;
  message: React.ReactNode;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    if (!reason.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(reason.trim());
    } catch (e) {
      setError(extractErrorMsg(e, "That didn't work"));
      setBusy(false);
    }
  };
  // At page level (a portal): it can open from inside a chip's pop-up.
  return createPortal(
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal text-left" style={{ minWidth: 420, maxWidth: 500 }} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">{title}</h2>
        <div className="text-sm text-gray-700">{message}</div>
        <label className="mt-3 flex flex-col gap-1 text-sm">
          <span className="text-xs font-semibold text-gray-600">Reason *</span>
          <textarea
            className="input"
            rows={2}
            autoFocus
            maxLength={200}
            value={reason}
            placeholder="e.g. linked to the wrong deal"
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                go();
              }
            }}
          />
          <span className="text-[11px] text-gray-500">Kept on record with your name and the date.</span>
        </label>
        {error && <div className="mt-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={go} disabled={busy || !reason.trim()}>
            {busy ? "Saving…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const CHIP =
  "inline-flex items-center gap-0.5 whitespace-nowrap rounded border border-gray-300 bg-white px-1 text-[10px] leading-4 text-gray-700 hover:bg-gray-50";
const CHIP_EXPIRED =
  "inline-flex items-center gap-0.5 whitespace-nowrap rounded border border-amber-300 bg-amber-50 px-1 text-[10px] leading-4 text-amber-800 hover:bg-amber-100";

/** Where a line's Proposal Document comes from, and Unlink where it's
 *  linked to the line itself (supervisors: "proposals.unlink"). One linked
 *  through a batch / load is unlinked on that batch / load. */
function RefSource({ r, onChanged }: { r: PropDocRef; onChanged?: () => void }) {
  const { can } = useAuth();
  const [asking, setAsking] = useState(false);
  if (!r.via) return null;
  const expired = r.expired ? (
    <div className="mt-1 text-[11px] font-semibold text-amber-800">
      Agreement expired {r.date_to ? `on ${r.date_to.split("-").reverse().join("/")}` : ""}, but this price still carries it.
    </div>
  ) : null;
  if (r.via !== "LINE") {
    return (
      <>
        {expired}
        <div className="mt-1 text-[11px] text-gray-500">
          From {r.via === "PRICE_BATCH" ? "price batch" : "deal load"} #{r.batch_id}. To take it off, unlink it on the Proposal Document
          (Used By).
        </div>
      </>
    );
  }
  return (
    <>
      {expired}
      <div className="mt-1 flex items-center gap-2 text-[11px] text-gray-500">
        Linked to this line.
        {can("proposals.unlink") && r.link_id != null && (
          <button className="text-red-700 hover:underline" onClick={() => setAsking(true)}>
            Unlink
          </button>
        )}
      </div>
      {asking && (
        <ReasonModal
          title="Unlink Proposal Document"
          message={
            <>
              Take <b>{r.number}</b>
              {r.title ? ` (${r.title})` : ""} off this line? Then link the right one.
            </>
          }
          confirmLabel="Unlink"
          onClose={() => setAsking(false)}
          onConfirm={async (reason) => {
            await proposalsApi.unlinkWithReason(r.link_id!, reason);
            setAsking(false);
            onChanged?.();
          }}
        />
      )}
    </>
  );
}

/** 📄 on a contract line / list price / import line (2026-12-11): one chip
 *  per Proposal Document when there are one or two; three or more become
 *  one chip, "📄 3 Proposal Documents", listing them all. Click for the
 *  PDFs, where it comes from and (supervisors) Unlink. */
export function PropDocChips({ refs, onChanged }: { refs?: PropDocRef[] | null; onChanged?: () => void }) {
  if (!refs?.length) return null;
  if (refs.length >= 3) {
    const anyExpired = refs.some((r) => r.expired);
    return (
      <MenuPopover
        ariaLabel={`${refs.length} Proposal Documents`}
        width={380}
        triggerClass={anyExpired ? CHIP_EXPIRED : CHIP}
        trigger={
          <>
            <FileText className="w-3 h-3 text-red-600" /> {refs.length} Documents
          </>
        }
      >
        <div className="flex flex-col divide-y divide-gray-100">
          {refs.map((r) => (
            <div key={`${r.id}-${r.link_id ?? ""}`} className="py-1.5">
              <FileListOf id={r.id} />
              <RefSource r={r} onChanged={onChanged} />
            </div>
          ))}
        </div>
      </MenuPopover>
    );
  }
  return (
    <span className="inline-flex flex-wrap gap-1">
      {refs.map((r) => (
        <MenuPopover
          key={`${r.id}-${r.link_id ?? ""}`}
          ariaLabel={`Proposal Document ${r.number}`}
          width={340}
          triggerClass={r.expired ? CHIP_EXPIRED : CHIP}
          trigger={
            <span className="inline-flex items-center gap-0.5" title={r.expired ? "The agreement has expired, but this price still carries it" : undefined}>
              <FileText className="w-3 h-3 text-red-600" /> {r.number}
            </span>
          }
        >
          <FileListOf id={r.id} />
          <RefSource r={r} onChanged={onChanged} />
        </MenuPopover>
      ))}
    </span>
  );
}

/** Create a Proposal Document: number, title, period, notes and its PDFs. */
export function NewPropDocModal({
  onClose,
  onCreated,
  defaults,
}: {
  onClose: () => void;
  onCreated: (p: ProposalDetail) => void;
  defaults?: { title?: string; date_from?: string; date_to?: string; target_code?: string };
}) {
  const [number, setNumber] = useState("");
  const [title, setTitle] = useState(defaults?.title ?? "");
  const [from, setFrom] = useState(defaults?.date_from ?? "");
  const [to, setTo] = useState(defaults?.date_to ?? "");
  const [who, setWho] = useState(defaults?.target_code ?? "");
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [same, setSame] = useState<ProposalSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Saved, with duplicate notes to read before going on.
  const [saved, setSaved] = useState<ProposalDetail | null>(null);

  useEffect(() => {
    const n = number.trim();
    if (!n) {
      setSame([]);
      return;
    }
    const t = window.setTimeout(() => proposalsApi.sameNumber(n).then(setSame).catch(() => setSame([])), 400);
    return () => window.clearTimeout(t);
  }, [number]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      let p = await proposalsApi.create({
        number: number.trim(),
        title: title.trim() || null,
        target_code: who.trim() || null,
        date_from: from || null,
        date_to: to || null,
        notes: notes.trim() || null,
      });
      if (files.length) p = await proposalsApi.upload(p.id, files);
      if (p.upload_notes?.length) {
        setSaved(p);
        setBusy(false);
      } else onCreated(p);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not save the Proposal Document"));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal text-left" style={{ minWidth: 520, maxWidth: 600 }} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">New Proposal Document</h2>
        <p className="text-xs text-gray-600">The customer's proposal: its number (on the document or in the e-mail) and the PDFs.</p>
        <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Proposal Document No *</span>
            <input className="input" value={number} maxLength={50} autoFocus placeholder="e.g. RP946" onChange={(e) => setNumber(e.target.value)} disabled={!!saved} />
            {same.length > 0 && (
              <span className="text-[11px] text-amber-700">
                Already used by {same.map((s) => `#${s.id}${s.title ? ` (${s.title})` : ""}`).join(", ")}. Link that one instead if it's the same agreement.
              </span>
            )}
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Customer / group</span>
            <input className="input" value={who} maxLength={60} placeholder="e.g. Boxer, SHO24D" onChange={(e) => setWho(e.target.value)} disabled={!!saved} />
          </label>
          <label className="col-span-2 flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Title</span>
            <input className="input" value={title} maxLength={200} placeholder="e.g. Boxer deal prices 15.09.2026 – 03.01.2027" onChange={(e) => setTitle(e.target.value)} disabled={!!saved} />
          </label>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Agreed from</span>
            <div style={{ width: 150 }}>
              <DateInput value={from} onChange={setFrom} />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600" title="After this date it's listed under Expired">
              Agreed to
            </span>
            <div style={{ width: 150 }}>
              <DateInput value={to} onChange={setTo} />
            </div>
          </div>
          <label className="col-span-2 flex flex-col gap-1">
            <span className="text-xs font-semibold text-gray-600">Notes</span>
            <textarea className="input" rows={2} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} disabled={!!saved} />
          </label>
          {!saved && (
            <div className="col-span-2">
              <PdfDrop files={files} onChange={setFiles} />
            </div>
          )}
        </div>
        {saved && (
          <div className="mt-2">
            <UploadNotes notes={saved.upload_notes} />
          </div>
        )}
        {error && <div className="mt-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
        <div className="mt-4 flex justify-end gap-2">
          {saved ? (
            <button className="btn btn-primary" onClick={() => onCreated(saved)}>
              Continue
            </button>
          ) : (
            <>
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={create} disabled={busy || !number.trim()}>
                {busy ? "Saving…" : files.length ? `Save with ${files.length} PDF${files.length === 1 ? "" : "s"}` : "Save"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Pick an existing Proposal Document (search by number / title / customer),
 *  or make a new one. Active ones; "Include expired" looks further back. */
export function PickPropDocModal({
  title = "Link Proposal Document",
  hint,
  onClose,
  onPick,
  newDefaults,
}: {
  title?: string;
  hint?: string;
  onClose: () => void;
  onPick: (p: ProposalSummary) => Promise<void> | void;
  newDefaults?: { title?: string; date_from?: string; date_to?: string; target_code?: string };
}) {
  const [q, setQ] = useState("");
  const [expired, setExpired] = useState(false);
  const [rows, setRows] = useState<ProposalSummary[] | null>(null);
  const [making, setMaking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const t = window.setTimeout(
      () =>
        proposalsApi
          .list(q.trim() || undefined, expired ? "all" : "active")
          .then((r) => setRows(r.rows))
          .catch((e) => setError(extractErrorMsg(e, "Could not load the Proposal Documents"))),
      250,
    );
    return () => window.clearTimeout(t);
  }, [q, expired]);
  const pick = async (p: ProposalSummary) => {
    setBusy(true);
    setError(null);
    try {
      await onPick(p);
    } catch (e) {
      setError(extractErrorMsg(e, "Could not link the Proposal Document"));
      setBusy(false);
    }
  };
  if (making) return <NewPropDocModal defaults={newDefaults} onClose={() => setMaking(false)} onCreated={(p) => pick(p)} />;
  return (
    <div className="modal-backdrop" {...backdropClose(onClose)}>
      <div className="modal text-left" style={{ minWidth: 560, maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">{title}</h2>
        {hint && <p className="text-xs text-gray-600">{hint}</p>}
        <div className="mt-2 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
            <input className="input" style={{ paddingLeft: 26 }} autoFocus placeholder="Search number, title or customer…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <label className="flex items-center gap-1 text-xs text-gray-700 whitespace-nowrap">
            <input type="checkbox" checked={expired} onChange={(e) => setExpired(e.target.checked)} />
            Include expired
          </label>
          <button className="btn btn-primary" onClick={() => setMaking(true)}>
            <Plus className="w-4 h-4" /> New Proposal Document
          </button>
        </div>
        <div className="mt-2 max-h-80 overflow-y-auto rounded border border-gray-200">
          <table className="w-full text-xs">
            <tbody>
              {rows == null ? (
                <tr>
                  <td className="px-2 py-4 text-center text-gray-500">Loading…</td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td className="px-2 py-4 text-center text-gray-500">No Proposal Documents match. Make a new one.</td>
                </tr>
              ) : (
                rows.map((p) => (
                  <tr key={p.id} className="cursor-pointer border-b border-gray-100 hover:bg-blue-50" onClick={() => !busy && pick(p)}>
                    <td className="px-2 py-1.5 font-semibold whitespace-nowrap">{p.number}</td>
                    <td className="px-2 py-1.5">{p.title}</td>
                    <td className="px-2 py-1.5 text-gray-600 whitespace-nowrap">{p.target_code}</td>
                    <td className="px-2 py-1.5 text-gray-600 whitespace-nowrap">
                      {p.files} PDF{p.files === 1 ? "" : "s"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {error && <div className="mt-2 rounded border border-red-300 bg-red-50 px-3 py-1.5 text-sm text-red-800">{error}</div>}
        <div className="mt-4 flex justify-end">
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/** The Proposal Document box on a deal load / price batch: linked ones
 *  (click for the PDFs), Link / New, take off while it's a draft. Loads its
 *  own links, so it never resets the editor's typed prices. */
export function BatchPropDocs({
  kind,
  batchId,
  editable,
  noProposalReason,
  newDefaults,
}: {
  kind: "DEAL" | "PRICE";
  batchId: number;
  /** Draft / waiting for approval: links can be added and taken off. */
  editable: boolean;
  noProposalReason?: string | null;
  newDefaults?: { title?: string; date_from?: string; date_to?: string; target_code?: string };
}) {
  const [linked, setLinked] = useState<LinkedProposal[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    proposalsApi
      .forBatch(kind, batchId)
      .then(setLinked)
      .catch((e) => setError(extractErrorMsg(e, "Could not load the Proposal Documents")));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, batchId]);

  const missing = linked != null && linked.length === 0 && !noProposalReason;
  const noPdf = linked != null && linked.length > 0 && linked.every((p) => p.files === 0) && !noProposalReason;
  return (
    <div
      className={`flex flex-wrap items-center gap-2 rounded border px-2 py-1 text-xs ${
        missing || noPdf ? "border-amber-300 bg-amber-50" : "border-gray-200 bg-white"
      }`}
    >
      <span className="font-semibold text-gray-700">Proposal Document</span>
      {linked?.map((p) => (
        <span key={p.link_id} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-1.5">
          <MenuPopover
            ariaLabel={`Proposal Document ${p.number}`}
            width={340}
            triggerClass="inline-flex items-center gap-1 hover:underline"
            trigger={
              <>
                <FileText className="w-3.5 h-3.5 text-red-600" />
                <b>{p.number}</b>
                <span className="text-gray-500">
                  · {p.files} PDF{p.files === 1 ? "" : "s"}
                </span>
              </>
            }
          >
            <FileListOf id={p.id} />
          </MenuPopover>
          {editable && (
            <button
              className="text-gray-400 hover:text-red-600"
              title="Take this Proposal Document off"
              onClick={() =>
                proposalsApi
                  .unlink(p.link_id)
                  .then(load)
                  .catch((e) => setError(extractErrorMsg(e, "Could not take it off")))
              }
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </span>
      ))}
      {noProposalReason && <span className="text-gray-600">Not needed: {noProposalReason}</span>}
      {missing && <span className="text-amber-800">Needed before it can be sent for approval or approved.</span>}
      {noPdf && <span className="text-amber-800">It has no PDF yet.</span>}
      {editable && (
        <button className="inline-flex items-center gap-1 text-blue-700 hover:underline" onClick={() => setPicking(true)}>
          <Link2 className="w-3.5 h-3.5" /> {linked?.length ? "Link another" : "Link Proposal Document"}
        </button>
      )}
      {error && <span className="text-red-700">{error}</span>}
      {picking && (
        <PickPropDocModal
          hint={`Pick the customer's proposal for this ${kind === "DEAL" ? "deal load" : "price batch"}, or make a new one with its PDFs.`}
          newDefaults={newDefaults}
          onClose={() => setPicking(false)}
          onPick={async (p) => {
            await proposalsApi.link(p.id, kind, batchId);
            setPicking(false);
            await load();
          }}
        />
      )}
    </div>
  );
}
