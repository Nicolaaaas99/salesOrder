"""Prop Docs (2026-12-10) — the customer's Proposal Document behind a deal load
or a price batch: a number (the Prop Doc No) and its PDFs.

One agreement often has several PDFs (the worksheet, a corrected one, the
signed copy) and gets extended later, so a PROPOSAL is its own record and
deal loads / price batches LINK to it. Existing Evolution deal lines and list
prices (loaded before this) can be linked later.

Rules (user decisions, 2026-12-10):
  * PDF only — checked by content (%PDF-), max 10 MB a file, the same file
    once per proposal (SHA-256).
  * Send for approval / Approve need a linked proposal with a number and at
    least one PDF (require_proposal), unless the load / batch was made by
    the app itself (cNoProposalReason: warehouse fix, PO fix).
  * Files are never deleted: "removed" with a reason, kept for the record.

Tables: soassistant_setup.sql (_tb_SOProposal / File / Link).
PERFORMANCE: everything on a click; lists never read the PDF data (names and
sizes only).
"""
from __future__ import annotations

import hashlib
import secrets
import threading
import time
from datetime import date
from typing import Dict, Iterable, List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

T_PROP = "[SOAssistant].dbo._tb_SOProposal"
T_FILE = "[SOAssistant].dbo._tb_SOProposalFile"
T_LINK = "[SOAssistant].dbo._tb_SOProposalLink"
# Links that count (2026-12-10): removed ones stay in the table for the record.
T_LINK_LIVE = f"(SELECT * FROM {T_LINK} WHERE bRemoved = 0)"
T_DEAL_BATCH = "[SOAssistant].dbo._tb_SODealBatch"
T_PRICE_BATCH = "[SOAssistant].dbo._tb_SOPriceBatch"
T_DEAL_LOG = "[SOAssistant].dbo._tb_SODealWriteLog"
T_PRICE_CHANGE = "[SOAssistant].dbo._tb_SOPriceChange"

MAX_PDF_BYTES = 10 * 1024 * 1024
KINDS = ("DEAL", "PRICE")


def _iso(v):
    return v.isoformat() if v is not None else None


# ---------------------------------------------------------------------------
# Pure checks (unit-tested)
# ---------------------------------------------------------------------------

def is_pdf(data: bytes) -> bool:
    """A real PDF: '%PDF-' in its first 1 KB (some scanners put a few bytes
    before it). A .jpg / .docx renamed to .pdf fails."""
    return bool(data) and b"%PDF-" in data[:1024]


def check_pdf(data: bytes, file_name: str) -> None:
    if not data:
        raise HTTPException(400, f"{file_name}: the file is empty.")
    if len(data) > MAX_PDF_BYTES:
        raise HTTPException(413, f"{file_name}: larger than 10 MB.")
    if not is_pdf(data):
        raise HTTPException(400, f"{file_name}: only PDF documents can be added (scanned or not).")


def missing_proposal_message(kind: str, has_reason: bool, linked: int, with_files: int) -> Optional[str]:
    """Why a load / batch can't be sent or approved yet, or None when it can."""
    if has_reason:
        return None
    what = "deal load" if kind == "DEAL" else "price batch"
    if linked == 0:
        return f"Link the Proposal Document to this {what} before sending or approving it."
    if with_files == 0:
        return "The linked Proposal Document has no PDF yet. Add the PDF first."
    return None


# ---------------------------------------------------------------------------
# Proposals
# ---------------------------------------------------------------------------

def _summary(r) -> dict:
    return {
        "id": int(r["idProposal"]), "number": r["cNumber"], "title": r["cTitle"] or "",
        "target_type": r["cTargetType"], "target_id": r["iTargetID"], "target_code": r["cTargetCode"],
        "date_from": _iso(r["dFrom"]), "date_to": _iso(r["dTo"]), "notes": r["cNotes"] or "",
        "files": int(r.get("Files") or 0), "used_by": int(r.get("Links") or 0),
        "created_by": r["cCreatedBy"], "created_at": _iso(r["dtCreatedAt"]),
        "updated_by": r["cUpdatedBy"], "updated_at": _iso(r["dtUpdatedAt"]),
    }


_SUMMARY_SQL = f"""
    SELECT P.*,
           Files = (SELECT COUNT(*) FROM {T_FILE} F WHERE F.idProposal = P.idProposal AND F.bRemoved = 0),
           Links = (SELECT COUNT(*) FROM {T_LINK_LIVE} L WHERE L.idProposal = P.idProposal)
    FROM {T_PROP} P
"""


STATUSES = ("active", "expired", "all")
# Active = the agreed period hasn't ended (or has no end date); expired = it has.
_STATUS_SQL = {"active": "(P.dTo IS NULL OR P.dTo >= :today)", "expired": "P.dTo < :today", "all": "1 = 1"}


def _search_sql(q: Optional[str], params: dict) -> str:
    if not (q and q.strip()):
        return "1 = 1"
    params.update({"q": f"%{q.strip()}%", "exact": q.strip()})
    return ("(P.cNumber LIKE :q OR P.cTitle LIKE :q OR P.cTargetCode LIKE :q "
            "OR CAST(P.idProposal AS VARCHAR(12)) = :exact)")


def list_proposals(db: Session, q: Optional[str] = None, status: str = "active", limit: int = 200) -> dict:
    """The register (2026-12-10): active ones by default (it will grow);
    expired ones on request. Newest first, at most `limit` rows; `total` says
    how many match, `counts` how many are active / expired for the search."""
    status = status if status in STATUSES else "active"
    params: dict = {"n": max(1, min(int(limit), 500)), "today": date.today()}
    search = _search_sql(q, params)
    rows = db.execute(text(f"""SELECT TOP (:n) * FROM ({_SUMMARY_SQL} WHERE {search} AND {_STATUS_SQL[status]}) X
                               ORDER BY X.idProposal DESC"""), params).mappings().all()
    c = db.execute(text(f"""
        SELECT SUM(CASE WHEN {_STATUS_SQL['active']} THEN 1 ELSE 0 END),
               SUM(CASE WHEN {_STATUS_SQL['expired']} THEN 1 ELSE 0 END)
        FROM {T_PROP} P WHERE {search}"""), params).first()
    counts = {"active": int(c[0] or 0), "expired": int(c[1] or 0)}
    total = counts["active"] + counts["expired"] if status == "all" else counts[status]
    return {"rows": [_summary(r) for r in rows], "total": total, "counts": counts}


def _row(db: Session, pid: int) -> dict:
    r = db.execute(text(f"{_SUMMARY_SQL} WHERE P.idProposal = :id"), {"id": pid}).mappings().first()
    if not r:
        raise HTTPException(404, f"Proposal Document {pid} not found")
    return r


def _clean_fields(f: dict) -> dict:
    number = (f.get("number") or "").strip()
    if not number:
        raise HTTPException(400, "Type the Proposal Document No: the number on the document or in the e-mail.")
    d_from, d_to = f.get("date_from"), f.get("date_to")
    if d_from and d_to and d_to < d_from:
        raise HTTPException(400, "The period's To date is before its From date.")
    tt = (f.get("target_type") or "").upper() or None
    if tt and tt not in ("CUSTOMER", "GROUP", "PRICELIST"):
        raise HTTPException(400, f"Unknown target type {tt!r}")
    return {"num": number[:50], "title": (f.get("title") or "").strip()[:200] or None,
            "tt": tt, "ti": f.get("target_id"), "tc": (f.get("target_code") or "").strip()[:60] or None,
            "df": d_from, "dt": d_to, "notes": (f.get("notes") or "").strip()[:1000] or None}


def same_number(db: Session, number: str, exclude: Optional[int] = None) -> List[dict]:
    """Other proposals with this number (a warning on the screen, not a block)."""
    rows = db.execute(text(f"{_SUMMARY_SQL} WHERE P.cNumber = :n AND P.idProposal <> :x"),
                      {"n": (number or "").strip(), "x": exclude or 0}).mappings().all()
    return [_summary(r) for r in rows]


def create_proposal(db: Session, username: str, fields: dict) -> int:
    v = _clean_fields(fields)
    pid = db.execute(text(f"""
        INSERT INTO {T_PROP} (cNumber, cTitle, cTargetType, iTargetID, cTargetCode, dFrom, dTo, cNotes, cCreatedBy)
        OUTPUT inserted.idProposal
        VALUES (:num, :title, :tt, :ti, :tc, :df, :dt, :notes, :u)"""), {**v, "u": username[:50]}).scalar()
    db.commit()
    return int(pid)


def update_proposal(db: Session, username: str, pid: int, fields: dict) -> None:
    _row(db, pid)
    v = _clean_fields(fields)
    db.execute(text(f"""
        UPDATE {T_PROP} SET cNumber = :num, cTitle = :title, cTargetType = :tt, iTargetID = :ti,
               cTargetCode = :tc, dFrom = :df, dTo = :dt, cNotes = :notes,
               cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idProposal = :id"""), {**v, "u": username[:50], "id": pid})
    db.commit()


def proposal_detail(db: Session, pid: int) -> dict:
    out = _summary(_row(db, pid))
    out["file_list"] = [{
        "id": int(f["idFile"]), "file_name": f["cFileName"], "size": int(f["iSizeBytes"]),
        "note": f["cNote"] or "", "uploaded_by": f["cUploadedBy"], "uploaded_at": _iso(f["dtUploadedAt"]),
        "removed": bool(f["bRemoved"]), "removed_by": f["cRemovedBy"], "removed_at": _iso(f["dtRemovedAt"]),
        "removed_reason": f["cRemovedReason"],
    } for f in db.execute(text(f"""
        SELECT idFile, cFileName, iSizeBytes, cNote, cUploadedBy, dtUploadedAt,
               bRemoved, cRemovedBy, dtRemovedAt, cRemovedReason
        FROM {T_FILE} WHERE idProposal = :id ORDER BY bRemoved, idFile"""), {"id": pid}).mappings().all()]
    out["links"] = _links_of(db, pid)
    out["lines"] = _lines_of(db, pid)
    out["removed_links"] = removed_links(db, pid)
    out["same_number"] = same_number(db, out["number"], pid)
    # Can be deleted (a mistake) while it backs nothing approved.
    out["can_delete"] = not _backs_approved(db, pid)
    return out


def _links_of(db: Session, pid: int) -> List[dict]:
    rows = db.execute(text(f"""
        SELECT L.idLink, L.idDealBatch, L.idPriceBatch, L.iVDLnID, L.iPriceListID, L.iStockID,
               L.cLinkedBy, L.dtLinkedAt,
               DB.cDescription AS DealDesc, DB.cStatus AS DealStatus,
               PB.cDescription AS PriceDesc, PB.cStatus AS PriceStatus, PB.dEffectiveDate AS PriceEff,
               LN.iVDID AS ContractID, LN.dEffDate AS LineEff, LN.dExpDate AS LineExp,
               LTRIM(RTRIM(SL.Code)) AS LineCode, LTRIM(RTRIM(SP.Code)) AS PriceCode,
               LTRIM(RTRIM(PN.cName)) AS ListName
        FROM {T_LINK_LIVE} L
        LEFT JOIN {T_DEAL_BATCH} DB ON DB.idBatch = L.idDealBatch
        LEFT JOIN {T_PRICE_BATCH} PB ON PB.idBatch = L.idPriceBatch
        LEFT JOIN dbo._etblVDLnAR LN ON LN.IDVDLn = L.iVDLnID
        LEFT JOIN dbo.StkItem SL ON SL.StockLink = LN.iStockID
        LEFT JOIN dbo.StkItem SP ON SP.StockLink = L.iStockID
        LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = L.iPriceListID
        WHERE L.idProposal = :id ORDER BY L.idLink"""), {"id": pid}).mappings().all()
    out = []
    for r in rows:
        base = {"link_id": int(r["idLink"]), "linked_by": r["cLinkedBy"], "linked_at": _iso(r["dtLinkedAt"])}
        if r["idDealBatch"] is not None:
            out.append({**base, "kind": "DEAL_LOAD", "id": int(r["idDealBatch"]),
                        "label": r["DealDesc"] or f"Deal load #{r['idDealBatch']}", "status": r["DealStatus"]})
        elif r["idPriceBatch"] is not None:
            out.append({**base, "kind": "PRICE_BATCH", "id": int(r["idPriceBatch"]),
                        "label": r["PriceDesc"] or f"Price batch #{r['idPriceBatch']}", "status": r["PriceStatus"],
                        "effective_date": _iso(r["PriceEff"])})
        elif r["iVDLnID"] is not None:
            out.append({**base, "kind": "DEAL_LINE", "id": int(r["iVDLnID"]),
                        "contract_id": int(r["ContractID"]) if r["ContractID"] is not None else None,
                        "label": f"{r['LineCode'] or '?'} deal {str(r['LineEff'])[:10]} – {str(r['LineExp'])[:10]}"
                                 if r["LineEff"] is not None else f"Deal line {r['iVDLnID']} (no longer in Evolution)"})
        else:
            out.append({**base, "kind": "LIST_PRICE", "id": int(r["iStockID"]),
                        "price_list_id": int(r["iPriceListID"]),
                        "label": f"{r['PriceCode'] or '?'} on {r['ListName'] or r['iPriceListID']}"})
    return out


T_DEAL_CHANGE = "[SOAssistant].dbo._tb_SODealChange"
T_DEAL_TARGET = "[SOAssistant].dbo._tb_SODealBatchTarget"
T_PRICE_LIST = "[SOAssistant].dbo._tb_SOPriceBatchList"


def _f(v):
    return float(v) if v is not None else None


def _lines_of(db: Session, pid: int) -> dict:
    """What a Proposal Document backs, line by line (2026-12-10), laid out like
    the price list and contract screens: list prices and deal lines linked
    later, and each linked price batch / deal load with its lines."""
    today = date.today()
    # List prices linked later: the item as it is on the list now (MAK, else POL).
    list_prices = [{
        "link_id": int(r["idLink"]), "price_list_id": int(r["iPriceListID"]), "price_list": r["ListName"],
        "stock_id": int(r["iStockID"]), "code": r["Code"], "description": r["Descr"] or "",
        "item_group": r["Grp"] or "", "pack_size": _f(r["Pack"]) or 1, "tax_rate": _f(r["Tax"]) or 0,
        "whse": r["Whse"], "incl": _f(r["Incl"]), "excl": _f(r["Excl"]),
        "linked_by": r["cLinkedBy"], "linked_at": _iso(r["dtLinkedAt"]),
    } for r in db.execute(text(f"""
        SELECT L.idLink, L.iPriceListID, L.iStockID, L.cLinkedBy, L.dtLinkedAt,
               LTRIM(RTRIM(PN.cName)) AS ListName, LTRIM(RTRIM(STK.Code)) AS Code,
               LTRIM(RTRIM(STK.Description_1)) AS Descr, GRP.StGroup AS Grp,
               CAST(ISNULL(NULLIF(STK.ulIIPerCrate, 0), 1) AS float) AS Pack, TAX.TaxRate AS Tax,
               PR.Whse, PR.fInclPrice AS Incl, PR.fExclPrice AS Excl
        FROM {T_LINK_LIVE} L
        JOIN dbo.StkItem STK ON STK.StockLink = L.iStockID
        LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = L.iPriceListID
        OUTER APPLY (SELECT TOP 1 D.GroupID, D.TTInvID FROM dbo._etblStockDetails D
                     WHERE D.StockID = STK.StockLink AND D.WhseID < 1) DET
        LEFT JOIN dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
        LEFT JOIN dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
        OUTER APPLY (SELECT TOP 1 W.Code AS Whse, P.fInclPrice, P.fExclPrice
                     FROM dbo._etblPriceListPrices P JOIN dbo.WhseMst W ON W.WhseLink = P.iWarehouseID
                     WHERE P.iPriceListNameID = L.iPriceListID AND P.iStockID = L.iStockID
                       AND P.iWarehouseID IN (:mak, :pol)
                     ORDER BY CASE P.iWarehouseID WHEN :mak THEN 0 ELSE 1 END) PR
        WHERE L.idProposal = :p AND L.iPriceListID IS NOT NULL
        ORDER BY PN.cName, STK.Code"""), {"p": pid, "mak": 49, "pol": 48}).mappings().all()]

    # Deal lines linked later: as on the contract screen.
    deal_lines = []
    links = {int(r[1]): int(r[0]) for r in db.execute(text(
        f"SELECT idLink, iVDLnID FROM {T_LINK} WHERE idProposal = :p AND iVDLnID IS NOT NULL AND bRemoved = 0"),
        {"p": pid}).all()}
    if links:
        from services import deals as dl   # deals imports this module: import here
        contracts = {int(r[1]): int(r[0]) for r in db.execute(text(
            "SELECT iVDID, IDVDLn FROM dbo._etblVDLnAR WHERE IDVDLn IN :ids").bindparams(
            bindparam("ids", expanding=True)), {"ids": sorted(links)}).all()}
        heads = {}
        for cid in set(contracts.values()):
            try:
                c = dl._contract_row(db, cid)
                heads[cid] = f"{c.get('target_code') or ''} {c.get('target_name') or ''}".strip()
            except HTTPException:
                heads[cid] = ""
        rows = dl._contract_lines(db, sorted(set(contracts.values())))
        for r in rows:
            if int(r["IDVDLn"]) not in links:
                continue
            l = dl._line_out(r, today)
            deal_lines.append({**l, "link_id": links[l["line_id"]], "target": heads.get(l["contract_id"], "")})
        missing = set(links) - {l["line_id"] for l in deal_lines}
        deal_lines += [{"link_id": links[m], "line_id": m, "missing": True} for m in sorted(missing)]

    # Linked price batches, each with its lines.
    price_batches = []
    for b in db.execute(text(f"""
        SELECT L.idLink, B.idBatch, B.cDescription, B.cStatus, B.dEffectiveDate, B.dEvoDate
        FROM {T_LINK_LIVE} L JOIN {T_PRICE_BATCH} B ON B.idBatch = L.idPriceBatch
        WHERE L.idProposal = :p ORDER BY B.idBatch DESC"""), {"p": pid}).mappings().all():
        lines = [{
            "price_list": r["cPriceListName"], "code": r["cStockCode"], "description": r["Descr"] or "",
            "entered_as": r["cEnteredAs"], "entered_price": _f(r["fEnteredPrice"]), "incl_excl": r["cInclExcl"],
            "new_incl": _f(r["fNewPriceIncl"]), "new_excl": _f(r["fNewPriceExcl"]), "old_incl": _f(r["fOldPriceIncl"]),
            "pack_size": _f(r["fPackSize"]) or 1, "apply_result": r["cApplyResult"],
        } for r in db.execute(text(f"""
            SELECT C.*, LTRIM(RTRIM(STK.Description_1)) AS Descr, PL.cPriceListName
            FROM {T_PRICE_CHANGE} C
            LEFT JOIN {T_PRICE_LIST} PL ON PL.idBatch = C.idBatch AND PL.iPriceListID = C.iPriceListID
            LEFT JOIN dbo.StkItem STK ON STK.StockLink = C.iStockID
            WHERE C.idBatch = :b ORDER BY PL.iSortOrder, C.cStockCode"""), {"b": b["idBatch"]}).mappings().all()]
        price_batches.append({"link_id": int(b["idLink"]), "id": int(b["idBatch"]),
                              "description": b["cDescription"] or "", "status": b["cStatus"],
                              "effective_date": _iso(b["dEffectiveDate"]),
                              "evo_date": _iso(b["dEvoDate"] or b["dEffectiveDate"]), "lines": lines})

    # Linked deal loads, each with its lines.
    deal_loads = []
    for b in db.execute(text(f"""
        SELECT L.idLink, B.idBatch, B.cDescription, B.cStatus, B.dEffDate, B.dExpDate,
               Targets = STUFF((SELECT ', ' + ISNULL(T.cCode, '') FROM {T_DEAL_TARGET} T WHERE T.idBatch = B.idBatch
                                ORDER BY T.iSortOrder FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '')
        FROM {T_LINK_LIVE} L JOIN {T_DEAL_BATCH} B ON B.idBatch = L.idDealBatch
        WHERE L.idProposal = :p ORDER BY B.idBatch DESC"""), {"p": pid}).mappings().all():
        lines = [{
            "code": r["cStockCode"], "description": r["Descr"] or "", "action": r["cAction"],
            "eff": _iso(r["dEffDate"]), "exp": _iso(r["dExpDate"]), "price": _f(r["fUnitPrice"]),
            "incl_excl": r["cInclExcl"], "pack_size": _f(r["fPackSize"]) or 1, "tax_rate": _f(r["fTaxRate"]) or 0,
        } for r in db.execute(text(f"""
            SELECT C.*, LTRIM(RTRIM(STK.Description_1)) AS Descr FROM {T_DEAL_CHANGE} C
            LEFT JOIN dbo.StkItem STK ON STK.StockLink = C.iStockID
            WHERE C.idBatch = :b ORDER BY C.cStockCode, C.dEffDate"""), {"b": b["idBatch"]}).mappings().all()]
        deal_loads.append({"link_id": int(b["idLink"]), "id": int(b["idBatch"]), "description": b["cDescription"] or "",
                           "status": b["cStatus"], "eff": _iso(b["dEffDate"]), "exp": _iso(b["dExpDate"]),
                           "targets": b["Targets"] or "", "lines": lines})
    return {"list_prices": list_prices, "deal_lines": deal_lines,
            "price_batches": price_batches, "deal_loads": deal_loads}


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------

def add_file(db: Session, username: str, pid: int, data: bytes, file_name: str, note: Optional[str] = None,
             notes: Optional[List[str]] = None) -> int:
    """Store a PDF on the proposal. Duplicates are found by CONTENT (SHA-256),
    whatever the file is called: the same PDF on this proposal is kept once
    (a removed copy comes back); the same PDF on another proposal is added
    but noted. `notes` collects what the user should be told."""
    _row(db, pid)
    name = (file_name or "proposal.pdf").strip()[:260] or "proposal.pdf"
    check_pdf(data, name)
    sha = hashlib.sha256(data).hexdigest()
    have = db.execute(text(f"SELECT idFile, bRemoved, cFileName FROM {T_FILE} WHERE idProposal = :p AND cSha256 = :s"),
                      {"p": pid, "s": sha}).first()
    if have:
        if have[1]:
            db.execute(text(f"""UPDATE {T_FILE} SET bRemoved = 0, cRemovedBy = NULL, dtRemovedAt = NULL,
                                cRemovedReason = NULL WHERE idFile = :f"""), {"f": have[0]})
            db.commit()
            if notes is not None:
                notes.append(f"{name}: the same PDF was removed earlier as '{have[2]}'. It's back.")
        elif notes is not None:
            notes.append(f"{name}: already attached as '{have[2]}' (same document). Not added again.")
        return int(have[0])
    if notes is not None:
        for n, num in db.execute(text(f"""
            SELECT TOP 3 F.cFileName, P.cNumber FROM {T_FILE} F JOIN {T_PROP} P ON P.idProposal = F.idProposal
            WHERE F.cSha256 = :s AND F.idProposal <> :p AND F.bRemoved = 0"""), {"s": sha, "p": pid}).all():
            notes.append(f"{name}: the same PDF is also on Proposal Document {num} (as '{n}').")
    fid = db.execute(text(f"""
        INSERT INTO {T_FILE} (idProposal, cFileName, iSizeBytes, cSha256, bData, cNote, cUploadedBy)
        OUTPUT inserted.idFile
        VALUES (:p, :n, :sz, :s, :d, :note, :u)"""),
        {"p": pid, "n": name, "sz": len(data), "s": sha, "d": data,
         "note": (note or "").strip()[:200] or None, "u": username[:50]}).scalar()
    db.commit()
    return int(fid)


def _backs_approved(db: Session, pid: int) -> bool:
    """Linked to anything approved / in Evolution (or an existing line)."""
    return bool(db.execute(text(f"""
        SELECT TOP 1 1 FROM {T_LINK_LIVE} L
        LEFT JOIN {T_DEAL_BATCH} DB ON DB.idBatch = L.idDealBatch
        LEFT JOIN {T_PRICE_BATCH} PB ON PB.idBatch = L.idPriceBatch
        WHERE L.idProposal = :p
          AND (DB.cStatus = 'APPLIED' OR PB.cStatus IN ('SCHEDULED', 'APPLIED')
               OR L.iVDLnID IS NOT NULL OR L.iPriceListID IS NOT NULL)"""), {"p": pid}).scalar())


def remove_file(db: Session, username: str, file_id: int, reason: str, can_approve: bool) -> None:
    f = db.execute(text(f"SELECT idProposal, bRemoved FROM {T_FILE} WHERE idFile = :f"), {"f": file_id}).first()
    if not f:
        raise HTTPException(404, "File not found")
    if not (reason or "").strip():
        raise HTTPException(400, "Give a reason for removing the file (it's kept for the record).")
    if _backs_approved(db, int(f[0])) and not can_approve:
        raise HTTPException(403, "This Proposal Document backs approved prices or deals: only an approver can remove its files.")
    db.execute(text(f"""UPDATE {T_FILE} SET bRemoved = 1, cRemovedBy = :u, dtRemovedAt = SYSDATETIME(),
                        cRemovedReason = :r WHERE idFile = :f"""),
               {"u": username[:50], "r": reason.strip()[:200], "f": file_id})
    db.commit()


def delete_proposal(db: Session, pid: int) -> None:
    """Delete a Proposal Document made by mistake (2026-12-10): only while it
    backs nothing approved (drafts / waiting for approval only, no existing
    deal lines or prices). Then it never backed a real price, so it goes
    completely. Once it backs approved prices or deals it's the record: fix it
    by removing / adding PDFs and editing its details instead."""
    _row(db, pid)
    if _backs_approved(db, pid):
        raise HTTPException(409, "This Proposal Document backs approved prices or deals, so it stays for the record. "
                                 "Remove a wrong PDF (with a reason), add the right one, or edit its details instead.")
    db.execute(text(f"DELETE FROM {T_LINK} WHERE idProposal = :p"), {"p": pid})
    db.execute(text(f"DELETE FROM {T_FILE} WHERE idProposal = :p"), {"p": pid})
    db.execute(text(f"DELETE FROM {T_PROP} WHERE idProposal = :p"), {"p": pid})
    db.commit()


def get_file(db: Session, file_id: int) -> dict:
    r = db.execute(text(f"""SELECT F.cFileName, F.bData, P.cNumber FROM {T_FILE} F
                            JOIN {T_PROP} P ON P.idProposal = F.idProposal WHERE F.idFile = :f"""),
                   {"f": file_id}).mappings().first()
    if not r:
        raise HTTPException(404, "File not found")
    return dict(r)


# Short-lived links to open a PDF in a browser tab (the tab can't send the
# Authorization header) — the same idea as Order Import's PO links.
LINK_SECONDS = 10 * 60
_tickets: Dict[str, Tuple[int, float]] = {}
_tickets_lock = threading.Lock()


def issue_file_link(file_id: int) -> str:
    now = time.time()
    t = secrets.token_urlsafe(24)
    with _tickets_lock:
        for k, (_, exp) in list(_tickets.items()):
            if exp < now:
                del _tickets[k]
        _tickets[t] = (file_id, now + LINK_SECONDS)
    return t


def file_for_link(ticket: str) -> Optional[int]:
    with _tickets_lock:
        v = _tickets.get(ticket)
    return v[0] if v and v[1] >= time.time() else None


# ---------------------------------------------------------------------------
# Links
# ---------------------------------------------------------------------------

def _batch_table(kind: str) -> str:
    if kind not in KINDS:
        raise HTTPException(400, f"Unknown kind {kind!r}")
    return T_DEAL_BATCH if kind == "DEAL" else T_PRICE_BATCH


def link_batch(db: Session, username: str, pid: int, kind: str, batch_id: int) -> None:
    _row(db, pid)
    col = "idDealBatch" if kind == "DEAL" else "idPriceBatch"
    if not db.execute(text(f"SELECT 1 FROM {_batch_table(kind)} WHERE idBatch = :b"), {"b": batch_id}).scalar():
        raise HTTPException(404, f"{'Deal load' if kind == 'DEAL' else 'Price batch'} {batch_id} not found")
    if db.execute(text(f"SELECT 1 FROM {T_LINK} WHERE idProposal = :p AND {col} = :b AND bRemoved = 0"),
                  {"p": pid, "b": batch_id}).scalar():
        return
    db.execute(text(f"INSERT INTO {T_LINK} (idProposal, {col}, cLinkedBy) VALUES (:p, :b, :u)"),
               {"p": pid, "b": batch_id, "u": username[:50]})
    db.commit()


def link_deal_lines(db: Session, username: str, pid: int, line_ids: Iterable[int]) -> int:
    """Link later: existing Evolution deal lines (e.g. loaded before the app)."""
    _row(db, pid)
    n = 0
    for lid in sorted({int(x) for x in line_ids}):
        if db.execute(text(f"SELECT 1 FROM {T_LINK} WHERE idProposal = :p AND iVDLnID = :l AND bRemoved = 0"),
                      {"p": pid, "l": lid}).scalar():
            continue
        db.execute(text(f"INSERT INTO {T_LINK} (idProposal, iVDLnID, cLinkedBy) VALUES (:p, :l, :u)"),
                   {"p": pid, "l": lid, "u": username[:50]})
        n += 1
    db.commit()
    return n


def link_list_prices(db: Session, username: str, pid: int, list_id: int, stock_ids: Iterable[int]) -> int:
    """Link later: an item's current price on a price list."""
    _row(db, pid)
    n = 0
    for sid in sorted({int(x) for x in stock_ids}):
        if db.execute(text(f"SELECT 1 FROM {T_LINK} WHERE idProposal = :p AND iPriceListID = :l AND iStockID = :s "
                           "AND bRemoved = 0"),
                      {"p": pid, "l": list_id, "s": sid}).scalar():
            continue
        db.execute(text(f"INSERT INTO {T_LINK} (idProposal, iPriceListID, iStockID, cLinkedBy) VALUES (:p, :l, :s, :u)"),
                   {"p": pid, "l": list_id, "s": sid, "u": username[:50]})
        n += 1
    db.commit()
    return n


def unlink_needs_right(batch_status: Optional[str]) -> bool:
    """A draft's (or one waiting for approval) link is simply taken off;
    anything else — approved prices / deals, existing deal lines and list
    prices — needs the "proposals.unlink" right and a reason, and is kept
    on record (2026-12-10)."""
    return batch_status not in ("DRAFT", "SUBMITTED")


def unlink(db: Session, link_id: int, username: str = "", reason: Optional[str] = None,
           can_unlink: bool = False) -> None:
    r = db.execute(text(f"""
        SELECT L.idDealBatch, L.idPriceBatch, DB.cStatus AS DS, PB.cStatus AS PS FROM {T_LINK_LIVE} L
        LEFT JOIN {T_DEAL_BATCH} DB ON DB.idBatch = L.idDealBatch
        LEFT JOIN {T_PRICE_BATCH} PB ON PB.idBatch = L.idPriceBatch
        WHERE L.idLink = :l"""), {"l": link_id}).mappings().first()
    if not r:
        raise HTTPException(404, "Link not found")
    status = r["DS"] or r["PS"]
    if not unlink_needs_right(status):
        db.execute(text(f"DELETE FROM {T_LINK} WHERE idLink = :l"), {"l": link_id})
        db.commit()
        return
    if not can_unlink:
        raise HTTPException(403, "Only a supervisor can unlink a Proposal Document from approved prices or deals "
                                 "or from existing deal lines and prices.")
    if not (reason or "").strip():
        raise HTTPException(400, "Give a reason for unlinking it (it's kept on record).")
    db.execute(text(f"""UPDATE {T_LINK} SET bRemoved = 1, cRemovedBy = :u, dtRemovedAt = SYSDATETIME(),
                        cRemovedReason = :r WHERE idLink = :l"""),
               {"u": (username or "")[:50], "r": reason.strip()[:200], "l": link_id})
    db.commit()


def removed_links(db: Session, pid: int) -> List[dict]:
    """Links taken off (kept on record): what, who, when, why."""
    rows = db.execute(text(f"""
        SELECT L.idLink, L.idDealBatch, L.idPriceBatch, L.iVDLnID, L.iPriceListID, L.iStockID,
               L.cRemovedBy, L.dtRemovedAt, L.cRemovedReason,
               LTRIM(RTRIM(S1.Code)) AS LineCode, LTRIM(RTRIM(S2.Code)) AS PriceCode, LTRIM(RTRIM(PN.cName)) AS ListName
        FROM {T_LINK} L
        LEFT JOIN dbo._etblVDLnAR LN ON LN.IDVDLn = L.iVDLnID
        LEFT JOIN dbo.StkItem S1 ON S1.StockLink = LN.iStockID
        LEFT JOIN dbo.StkItem S2 ON S2.StockLink = L.iStockID
        LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = L.iPriceListID
        WHERE L.idProposal = :p AND L.bRemoved = 1 ORDER BY L.dtRemovedAt DESC"""), {"p": pid}).mappings().all()
    out = []
    for r in rows:
        what = (f"Price batch #{r['idPriceBatch']}" if r["idPriceBatch"] is not None
                else f"Deal load #{r['idDealBatch']}" if r["idDealBatch"] is not None
                else f"Deal line {r['LineCode'] or r['iVDLnID']}" if r["iVDLnID"] is not None
                else f"{r['PriceCode'] or r['iStockID']} on {r['ListName'] or r['iPriceListID']}")
        out.append({"link_id": int(r["idLink"]), "what": what, "removed_by": r["cRemovedBy"],
                    "removed_at": _iso(r["dtRemovedAt"]), "reason": r["cRemovedReason"]})
    return out


def for_batch(db: Session, kind: str, batch_id: int) -> List[dict]:
    """The proposals linked to a deal load / price batch (for its screen)."""
    col = "idDealBatch" if kind == "DEAL" else "idPriceBatch"
    rows = db.execute(text(f"""
        SELECT X.*, L.idLink FROM {T_LINK_LIVE} L JOIN ({_SUMMARY_SQL}) X ON X.idProposal = L.idProposal
        WHERE L.{col} = :b ORDER BY L.idLink"""), {"b": batch_id}).mappings().all()
    return [{**_summary(r), "link_id": int(r["idLink"])} for r in rows]


def numbers_for_batches(db: Session, kind: str, batch_ids: Iterable[int]) -> Dict[int, str]:
    """batch id -> "RP946, 12345" (list columns)."""
    ids = sorted({int(b) for b in batch_ids})
    if not ids:
        return {}
    col = "idDealBatch" if kind == "DEAL" else "idPriceBatch"
    out: Dict[int, List[str]] = {}
    for b, n in db.execute(text(f"""
        SELECT L.{col}, P.cNumber FROM {T_LINK_LIVE} L JOIN {T_PROP} P ON P.idProposal = L.idProposal
        WHERE L.{col} IN :ids ORDER BY L.idLink""").bindparams(bindparam("ids", expanding=True)), {"ids": ids}).all():
        out.setdefault(int(b), []).append(n)
    return {b: ", ".join(v) for b, v in out.items()}


def require_proposal(db: Session, kind: str, batch_id: int) -> None:
    """Send for approval / Approve: a linked proposal with a PDF, or the
    app's own reason (warehouse / PO fix)."""
    reason = db.execute(text(f"SELECT cNoProposalReason FROM {_batch_table(kind)} WHERE idBatch = :b"),
                        {"b": batch_id}).scalar()
    col = "idDealBatch" if kind == "DEAL" else "idPriceBatch"
    # (SQL Server won't SUM over an EXISTS: flag each link first, then count.)
    linked, with_files = db.execute(text(f"""
        SELECT COUNT(*), SUM(X.HasPdf) FROM (
            SELECT CASE WHEN EXISTS (SELECT 1 FROM {T_FILE} F WHERE F.idProposal = L.idProposal AND F.bRemoved = 0)
                        THEN 1 ELSE 0 END AS HasPdf
            FROM {T_LINK_LIVE} L WHERE L.{col} = :b) X"""), {"b": batch_id}).first()
    msg = missing_proposal_message(kind, bool((reason or "").strip()), int(linked or 0), int(with_files or 0))
    if msg:
        raise HTTPException(400, msg)


def set_no_proposal_reason(db: Session, kind: str, batch_id: int, reason: str) -> None:
    """For loads / batches the app makes itself (no customer proposal)."""
    db.execute(text(f"UPDATE {_batch_table(kind)} SET cNoProposalReason = :r WHERE idBatch = :b"),
               {"r": (reason or "").strip()[:200] or None, "b": batch_id})
    db.commit()


# ---------------------------------------------------------------------------
# Lines -> their Prop Doc (contract / price list chips; item 6)
# ---------------------------------------------------------------------------

def for_deal_lines(db: Session, line_ids: Iterable[int]) -> Dict[int, List[dict]]:
    """Evolution deal line -> proposals: linked to the line itself, or to the
    deal load that added it (_tb_SODealWriteLog ADD)."""
    ids = sorted({int(x) for x in line_ids})
    if not ids:
        return {}
    # via (2026-12-10): LINE = linked to the deal line itself (unlink there);
    # DEAL_LOAD = through the deal load that added it (unlink on the load).
    rows = db.execute(text(f"""
        SELECT DISTINCT X.LineID, P.idProposal, P.cNumber, P.cTitle, X.Via, X.LinkID, X.BatchID, P.dTo FROM (
            SELECT L.iVDLnID AS LineID, L.idProposal, 'LINE' AS Via, L.idLink AS LinkID, NULL AS BatchID
            FROM {T_LINK_LIVE} L WHERE L.iVDLnID IN :ids
            UNION ALL
            SELECT G.iVDLnID, L.idProposal, 'DEAL_LOAD', L.idLink, G.idBatch FROM {T_DEAL_LOG} G
            JOIN {T_LINK_LIVE} L ON L.idDealBatch = G.idBatch
            WHERE G.iVDLnID IN :ids AND G.cAction = 'ADD'
        ) X JOIN {T_PROP} P ON P.idProposal = X.idProposal
        ORDER BY X.LineID, P.idProposal""").bindparams(bindparam("ids", expanding=True)), {"ids": ids}).all()
    out: Dict[int, List[dict]] = {}
    for lid, pid, num, title, via, link_id, batch, d_to in rows:
        out.setdefault(int(lid), []).append(_ref(pid, num, title, via, link_id, batch, d_to))
    return out


def for_customer_prices(db: Session, account: str, on_date: date, lines: List[dict]) -> Dict[str, List[dict]]:
    """Order Import (2026-12-10): stock code -> the Proposal Documents behind
    the price the line shows, for that customer on that delivery date.
    lines: [{"stock_code", "price_source"}] with the source the price check
    found ("Customer Deal" / "Group Deal" / "Price List").
      * a deal: the deal line the price check picks (customer before group,
        then the latest start, then the newest line) -> its Proposal Document
      * the price list: the batch whose price applies on that date, or one
        linked to the list price later (for_list_prices)."""
    cl = db.execute(text("""SELECT DCLink, iARPriceListNameID FROM dbo.Client WHERE Account = :a"""),
                    {"a": (account or "").strip()}).first()
    codes = sorted({(l.get("stock_code") or "").strip() for l in lines if l.get("stock_code")})
    if not cl or not codes:
        return {}
    dc, list_id = int(cl[0]), cl[1]
    sid = {r[1]: int(r[0]) for r in db.execute(text(
        "SELECT StockLink, LTRIM(RTRIM(Code)) FROM dbo.StkItem WHERE LTRIM(RTRIM(Code)) IN :c"
    ).bindparams(bindparam("c", expanding=True)), {"c": codes}).all()}
    deal_codes = [c for c in codes if c in sid and any(
        (l.get("stock_code") or "").strip() == c and "Deal" in (l.get("price_source") or "") for l in lines)]
    list_codes = [c for c in codes if c in sid and c not in deal_codes]
    out: Dict[str, List[dict]] = {}
    if deal_codes:
        picked: Dict[int, int] = {}   # stock id -> deal line charged
        for r in db.execute(text("""
            SELECT iStockID, iVDLnID FROM (
                SELECT AD.iStockID, AD.iVDLnID,
                       ROW_NUMBER() OVER (PARTITION BY AD.iStockID
                           ORDER BY CASE AD.DealType WHEN 'Customer Deal' THEN 1 ELSE 2 END,
                                    AD.dEffDate DESC, AD.iVDLnID DESC) AS rn
                FROM [SOAssistant].dbo._vw_SOActiveDeals AD
                WHERE AD.DCLink = :dc AND AD.iStockID IN :s AND AD.dEffDate <= :d AND AD.dExpDate >= :d
            ) X WHERE X.rn = 1""").bindparams(bindparam("s", expanding=True)),
                {"dc": dc, "s": [sid[c] for c in deal_codes], "d": on_date}).all():
            picked[int(r[0])] = int(r[1])
        docs = for_deal_lines(db, picked.values())
        for c in deal_codes:
            ln = picked.get(sid[c])
            if ln and docs.get(ln):
                out[c] = docs[ln]
    if list_codes and list_id:
        docs = for_list_prices(db, int(list_id), [sid[c] for c in list_codes], on_date)
        for c in list_codes:
            if docs.get(sid[c]):
                out[c] = docs[sid[c]]
    return out


def for_list_prices(db: Session, list_id: int, stock_ids: Optional[Iterable[int]] = None,
                    on_date: Optional[date] = None) -> Dict[int, List[dict]]:
    """Item on a price list -> proposals: linked to the item's price itself,
    or to the price batch whose change is the item's price on `on_date`
    (default today): the latest scheduled / applied change from then."""
    on_date = on_date or date.today()
    params: dict = {"l": list_id, "d": on_date}
    extra_a = extra_b = ""
    binds = []
    if stock_ids is not None:
        ids = sorted({int(x) for x in stock_ids})
        if not ids:
            return {}
        extra_a, extra_b = "AND L.iStockID IN :ids", "AND C.iStockID IN :ids"
        params["ids"] = ids
        binds.append(bindparam("ids", expanding=True))
    # via (2026-12-10): LINE = linked to the list price itself (unlink there);
    # PRICE_BATCH = through the batch whose price it is (unlink on the batch).
    # A list price linked later counts only while that price is still in
    # force: once a newer batch changes it (effective after the link was made,
    # on or before :d), the line shows that batch's Proposal Document instead
    # (2026-12-11). The link itself stays under the Proposal Document's Used By.
    rows = db.execute(text(f"""
        SELECT DISTINCT X.StockID, P.idProposal, P.cNumber, P.cTitle, X.Via, X.LinkID, X.BatchID, P.dTo FROM (
            SELECT L.iStockID AS StockID, L.idProposal, 'LINE' AS Via, L.idLink AS LinkID, NULL AS BatchID
            FROM {T_LINK_LIVE} L
            WHERE L.iPriceListID = :l {extra_a}
              AND NOT EXISTS (
                  SELECT 1 FROM {T_PRICE_CHANGE} C2 JOIN {T_PRICE_BATCH} B2 ON B2.idBatch = C2.idBatch
                  WHERE C2.iPriceListID = L.iPriceListID AND C2.iStockID = L.iStockID
                    AND B2.cStatus IN ('SCHEDULED', 'APPLIED')
                    AND B2.dEffectiveDate > CAST(L.dtLinkedAt AS date) AND B2.dEffectiveDate <= :d)
            UNION ALL
            SELECT Y.iStockID, L.idProposal, 'PRICE_BATCH', L.idLink, Y.idBatch FROM (
                SELECT C.iStockID, C.idBatch,
                       ROW_NUMBER() OVER (PARTITION BY C.iStockID
                                          ORDER BY B.dEffectiveDate DESC, B.dtScheduledAt DESC, C.idChange DESC) AS rn
                FROM {T_PRICE_CHANGE} C JOIN {T_PRICE_BATCH} B ON B.idBatch = C.idBatch
                WHERE C.iPriceListID = :l AND B.cStatus IN ('SCHEDULED', 'APPLIED')
                  AND B.dEffectiveDate <= :d {extra_b}
            ) Y JOIN {T_LINK_LIVE} L ON L.idPriceBatch = Y.idBatch
            WHERE Y.rn = 1
        ) X JOIN {T_PROP} P ON P.idProposal = X.idProposal
        ORDER BY X.StockID, P.idProposal""").bindparams(*binds), params).all()
    out: Dict[int, List[dict]] = {}
    for sid, pid, num, title, via, link_id, batch, d_to in rows:
        out.setdefault(int(sid), []).append(_ref(pid, num, title, via, link_id, batch, d_to))
    return out


def _ref(pid, num, title, via, link_id, batch, d_to) -> dict:
    """A line's Proposal Document; `expired` = its agreed period has ended
    while this price / deal still carries it (shown amber, 2026-12-11)."""
    end = d_to.date() if hasattr(d_to, "date") and not isinstance(d_to, date) else d_to
    return {"id": int(pid), "number": num, "title": title or "", "via": via, "link_id": int(link_id),
            "batch_id": int(batch) if batch else None, "date_to": _iso(end),
            "expired": bool(end and end < date.today())}
