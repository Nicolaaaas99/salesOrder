"""Prop Docs (services/proposals.py) — the register shared by Price Batches and
Volume Discount Contracts.

Rights: anyone who drafts prices ("pricing.draft") or deals ("deals.draft")
can see, create and link Prop Docs; removing a file from one that backs
approved prices / deals needs an approve right.
PERFORMANCE: all on a click; lists never read the PDF data.
"""
from datetime import date
from typing import List, Literal, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import get_current_rights, get_current_user, require_right
from database import get_db
from services import proposals as pr

router = APIRouter(prefix="/proposals", tags=["proposals"])
_ACCESS = Depends(require_right("pricing.draft", "deals.draft"))
# Opening a Proposal Document and its PDFs (read only) is also for whoever
# imports orders / reviews their prices: the 📄 on an import line (2026-12-10).
_READ = Depends(require_right("pricing.draft", "deals.draft", "orders.import", "pricereview.own", "pricereview.approve"))


class ProposalIn(BaseModel):
    number: str = Field(..., min_length=1, max_length=50)
    title: Optional[str] = Field(None, max_length=200)
    target_type: Optional[Literal["CUSTOMER", "GROUP", "PRICELIST"]] = None
    target_id: Optional[int] = None
    target_code: Optional[str] = Field(None, max_length=60)
    date_from: Optional[date] = None
    date_to: Optional[date] = None
    notes: Optional[str] = Field(None, max_length=1000)


class LinkIn(BaseModel):
    kind: Literal["DEAL", "PRICE"]
    batch_id: int


class LinkLinesIn(BaseModel):
    line_ids: List[int]


class LinkPricesIn(BaseModel):
    price_list_id: int
    stock_ids: List[int]


class RemoveIn(BaseModel):
    reason: str = Field(..., min_length=1, max_length=200)


@router.get("", dependencies=[_ACCESS])
def list_proposals(q: Optional[str] = None, status: Literal["active", "expired", "all"] = "active",
                   db: Session = Depends(get_db)):
    """Active by default; expired ones only when asked for (2026-12-10)."""
    return pr.list_proposals(db, q, status)


@router.post("", status_code=201, dependencies=[_ACCESS])
def create(body: ProposalIn, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    pid = pr.create_proposal(db, username, body.model_dump())
    return pr.proposal_detail(db, pid)


@router.get("/same-number", dependencies=[_ACCESS])
def same_number(number: str, exclude: Optional[int] = None, db: Session = Depends(get_db)):
    return pr.same_number(db, number, exclude)


@router.get("/for-batch/{kind}/{batch_id}", dependencies=[_ACCESS])
def for_batch(kind: Literal["DEAL", "PRICE"], batch_id: int, db: Session = Depends(get_db)):
    return pr.for_batch(db, kind, batch_id)


@router.post("/deal-lines", dependencies=[_ACCESS])
def for_deal_lines(body: LinkLinesIn, db: Session = Depends(get_db)):
    """Deal line id -> its Prop Docs (contract screen chips)."""
    return {str(k): v for k, v in pr.for_deal_lines(db, body.line_ids).items()}


@router.get("/list-prices/{list_id}", dependencies=[_ACCESS])
def for_list_prices(list_id: int, db: Session = Depends(get_db)):
    """Item -> its Prop Docs on a price list (Price Lists chips)."""
    return {str(k): v for k, v in pr.for_list_prices(db, list_id).items()}


@router.get("/{pid}", dependencies=[_READ])
def detail(pid: int, db: Session = Depends(get_db)):
    return pr.proposal_detail(db, pid)


@router.put("/{pid}", dependencies=[_ACCESS])
def update(pid: int, body: ProposalIn, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    pr.update_proposal(db, username, pid, body.model_dump())
    return pr.proposal_detail(db, pid)


@router.delete("/{pid}", dependencies=[_ACCESS])
def delete(pid: int, db: Session = Depends(get_db)):
    """Only while it backs nothing approved (a mistake)."""
    pr.delete_proposal(db, pid)
    return {"ok": True}


@router.post("/{pid}/files", dependencies=[_ACCESS])
async def upload(pid: int, files: List[UploadFile] = File(...), note: Optional[str] = Form(None),
                 db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    notes: List[str] = []
    for f in files:
        data = await f.read(pr.MAX_PDF_BYTES + 1)
        pr.add_file(db, username, pid, data, f.filename or "proposal.pdf", note, notes)
    # Duplicates (same content, any name) are reported, not silently skipped.
    return {**pr.proposal_detail(db, pid), "upload_notes": notes}


@router.post("/files/{file_id}/remove", dependencies=[_ACCESS])
def remove_file(file_id: int, body: RemoveIn, db: Session = Depends(get_db),
                username: str = Depends(get_current_user), rights: frozenset = Depends(get_current_rights)):
    pr.remove_file(db, username, file_id, body.reason,
                   can_approve="pricing.approve" in rights or "deals.approve" in rights)
    return {"ok": True}


@router.post("/files/{file_id}/link", dependencies=[_READ])
def file_link(file_id: int, db: Session = Depends(get_db)):
    """A short-lived URL to open the PDF in a new tab."""
    f = pr.get_file(db, file_id)
    name = f["cFileName"] if f["cFileName"].lower().endswith(".pdf") else f"{f['cFileName']}.pdf"
    return {"url": f"/api/proposals/files/{pr.issue_file_link(file_id)}/{quote(name)}"}


@router.get("/files/{ticket}/{name}")
def open_file(ticket: str, name: str, db: Session = Depends(get_db)):
    """The PDF inline (no Authorization header: the ticket is the key)."""
    fid = pr.file_for_link(ticket)
    if fid is None:
        raise HTTPException(404, "This link has expired. Open the file again from the app.")
    f = pr.get_file(db, fid)
    ascii_name = name.encode("ascii", "replace").decode().replace("?", "_")
    return Response(content=bytes(f["bData"]), media_type="application/pdf", headers={
        "Content-Disposition": f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "private, no-store"})


@router.post("/{pid}/link", dependencies=[_ACCESS])
def link(pid: int, body: LinkIn, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    pr.link_batch(db, username, pid, body.kind, body.batch_id)
    return {"ok": True}


@router.post("/{pid}/link-deal-lines", dependencies=[_ACCESS])
def link_lines(pid: int, body: LinkLinesIn, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    return {"linked": pr.link_deal_lines(db, username, pid, body.line_ids)}


@router.post("/{pid}/link-list-prices", dependencies=[_ACCESS])
def link_prices(pid: int, body: LinkPricesIn, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    return {"linked": pr.link_list_prices(db, username, pid, body.price_list_id, body.stock_ids)}


@router.delete("/links/{link_id}", dependencies=[_ACCESS])
def unlink(link_id: int, db: Session = Depends(get_db)):
    """Take a Proposal Document off a draft (or one waiting for approval)."""
    pr.unlink(db, link_id)
    return {"ok": True}


class UnlinkIn(BaseModel):
    reason: str = Field(..., min_length=1, max_length=200)


@router.post("/links/{link_id}/unlink", dependencies=[_ACCESS])
def unlink_with_reason(link_id: int, body: UnlinkIn, db: Session = Depends(get_db),
                       username: str = Depends(get_current_user), rights: frozenset = Depends(get_current_rights)):
    """Take it off approved prices / deals or existing lines (2026-12-10):
    the "proposals.unlink" right (supervisors), with a reason; kept on record."""
    pr.unlink(db, link_id, username, body.reason, can_unlink="proposals.unlink" in rights)
    return {"ok": True}
