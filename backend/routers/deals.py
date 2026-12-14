"""Volume Discount Contracts — customer / group deals (services/deals.py).

Rights (auth.RIGHTS, set per user on Users & Roles):
  deals.draft    see contracts + deal loads; create, edit and delete draft
                 loads; send a load for approval / take it back.
  deals.approve  also: change a load awaiting approval, approve it (writes it
                 to Evolution straight away) or send it back, cancel; create a
                 contract, change a contract's name / on hold / description.
PERFORMANCE: all on click, no timers.
"""
from datetime import date
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import get_current_rights, get_current_user, require_right
from database import get_db
from services import deals as dl

router = APIRouter(prefix="/deals", tags=["deals"], dependencies=[Depends(require_right("deals.draft"))])

_APPROVE = Depends(require_right("deals.approve"))


class TargetIn(BaseModel):
    target_type: Literal["CUSTOMER", "GROUP"]
    target_id: int


class LoadCreate(BaseModel):
    description: Optional[str] = Field(None, max_length=200)
    eff: date
    exp: date
    incl_excl: Literal["I", "E"] = "I"
    targets: List[TargetIn]
    # None = new deals; else a change to existing deals (see services/deals.py).
    kind: Optional[Literal["EDIT", "PRICE", "DATES", "END", "REMOVE"]] = None


class LineIn(BaseModel):
    stock_id: int
    action: Literal["SET", "END"] = "SET"
    eff: Optional[date] = None
    exp: Optional[date] = None
    entered_as: Optional[Literal["U", "P"]] = None
    incl_excl: Optional[Literal["I", "E"]] = None
    entered_price: Optional[float] = Field(None, gt=0)
    adjust_pct: Optional[float] = None
    # The contract's deal line this change is for (edit / stop / delete one
    # ticked deal); None = the item's deals as a whole.
    line_id: Optional[int] = None


class LoadSave(LoadCreate):
    adjust_note: Optional[str] = Field(None, max_length=400)
    changes: List[LineIn] = []


class ReturnBody(BaseModel):
    note: str = Field(..., min_length=1, max_length=400)


class ContractIn(BaseModel):
    name: Optional[str] = Field(None, max_length=40)
    on_hold: bool = False
    description: Optional[str] = Field(None, max_length=1000)


class ContractCreate(ContractIn, TargetIn):
    pass


# -- contracts ---------------------------------------------------------------------

@router.get("/contracts")
def contracts(q: Optional[str] = None, db: Session = Depends(get_db)):
    return dl.list_contracts(db, q)


@router.get("/contracts/{contract_id}")
def contract(contract_id: int, db: Session = Depends(get_db)):
    return dl.contract_detail(db, contract_id)


@router.get("/contracts/{contract_id}/print")
def contract_print(contract_id: int, on_date: Optional[date] = None, format: Literal["pdf", "xlsx"] = "pdf",
                   db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    """The contract's deals running on / after on_date (today) as an A4
    landscape PDF or Excel, excl and incl (2026-12-13)."""
    from services import price_print as pp
    name, data = pp.deal_file(db, contract_id, on_date, username, format)
    return pp.file_response(name, data, format)


@router.get("/contracts/{contract_id}/log")
def contract_log(contract_id: int, db: Session = Depends(get_db)):
    return dl.write_log(db, contract_id=contract_id)


@router.post("/contracts", status_code=201, dependencies=[_APPROVE])
def create_contract(body: ContractCreate, db: Session = Depends(get_db),
                    username: str = Depends(get_current_user)):
    cid = dl.create_contract(db, username, body.target_type, body.target_id, body.name, body.on_hold,
                             body.description)
    return dl.contract_detail(db, cid)


@router.put("/contracts/{contract_id}", dependencies=[_APPROVE])
def update_contract(contract_id: int, body: ContractIn, db: Session = Depends(get_db),
                    username: str = Depends(get_current_user)):
    dl.update_contract(db, username, contract_id, body.name, body.on_hold, body.description)
    return dl.contract_detail(db, contract_id)


@router.get("/targets")
def targets(q: str = "", db: Session = Depends(get_db)):
    return dl.search_targets(db, q)


@router.get("/catalog")
def catalog(target_type: Optional[str] = None, target_id: Optional[int] = None,
            on_date: Optional[date] = None, stock_ids: List[int] = Query(default=[]),
            db: Session = Depends(get_db)):
    return dl.catalog(db, target_type, target_id, on_date, stock_ids)


# -- deal loads --------------------------------------------------------------------

@router.get("/loads")
def loads(status: Optional[str] = None, db: Session = Depends(get_db)):
    return dl.batch_summaries(db, status)


@router.post("/loads", status_code=201)
def create_load(body: LoadCreate, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    bid = dl.create_batch(db, username, body.description, body.eff, body.exp, body.incl_excl,
                          [t.model_dump() for t in body.targets], body.kind)
    return dl.batch_detail(db, bid)


@router.get("/loads/{batch_id}")
def get_load(batch_id: int, db: Session = Depends(get_db)):
    return dl.batch_detail(db, batch_id)


@router.put("/loads/{batch_id}")
def save_load(batch_id: int, body: LoadSave, db: Session = Depends(get_db),
              username: str = Depends(get_current_user), rights: frozenset = Depends(get_current_rights)):
    dl.save_batch(db, batch_id, username, body.description, body.eff, body.exp, body.incl_excl,
                  body.adjust_note, [t.model_dump() for t in body.targets],
                  [c.model_dump() for c in body.changes], can_approve="deals.approve" in rights)
    return dl.batch_detail(db, batch_id)


@router.get("/loads/{batch_id}/preview")
def preview(batch_id: int, db: Session = Depends(get_db)):
    return dl.preview(db, batch_id)


@router.post("/loads/{batch_id}/submit")
def submit(batch_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    dl.submit_batch(db, batch_id, username)
    return dl.batch_detail(db, batch_id)


@router.post("/loads/{batch_id}/withdraw")
def withdraw(batch_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    dl.withdraw_batch(db, batch_id, username)
    return dl.batch_detail(db, batch_id)


@router.post("/loads/{batch_id}/return", dependencies=[_APPROVE])
def send_back(batch_id: int, body: ReturnBody, db: Session = Depends(get_db),
              username: str = Depends(get_current_user)):
    dl.return_batch(db, batch_id, username, body.note)
    return dl.batch_detail(db, batch_id)


@router.post("/loads/{batch_id}/approve", dependencies=[_APPROVE])
def approve(batch_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    result = dl.approve_batch(db, batch_id, username)
    return {**dl.batch_detail(db, batch_id), "written": result["written"]}


@router.post("/loads/{batch_id}/cancel", dependencies=[_APPROVE])
def cancel(batch_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    dl.cancel_batch(db, batch_id, username)
    return dl.batch_detail(db, batch_id)


@router.delete("/loads/{batch_id}", status_code=204)
def delete_load(batch_id: int, db: Session = Depends(get_db)):
    dl.delete_draft(db, batch_id)
