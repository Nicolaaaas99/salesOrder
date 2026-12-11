"""Pricing tab — scheduled price-list changes (services/price_lists.py).

Rights (auth.RIGHTS, set per user on Users & Roles):
  pricing.draft    see batches, cost / GP; create, edit and delete drafts;
                   send a batch for approval / take it back.
  pricing.approve  also: change a batch awaiting approval, approve
                   (schedule) or send it back, un-schedule, cancel, Apply now.
PERFORMANCE: all on click, no timers.
"""
from datetime import date
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import get_current_rights, get_current_user, require_right
from database import get_db
from services import price_enquiry as pe
from services import price_lists as pl

router = APIRouter(
    prefix="/pricing",
    tags=["pricing"],
    dependencies=[Depends(require_right("pricing.draft"))],
)

_APPROVE = Depends(require_right("pricing.approve"))


class ReturnBody(BaseModel):
    note: str = Field(..., min_length=1, max_length=400)


class BatchCreate(BaseModel):
    description: Optional[str] = Field(None, max_length=200)
    effective_date: date
    price_list_ids: List[int]
    # "Update Evolution on" (2026-12-10); None = the last working day before
    # the effective date (services/price_lists.default_evo_date).
    evo_date: Optional[date] = None


class ChangeIn(BaseModel):
    price_list_id: int
    stock_id: int
    entered_as: Literal["U", "P"]
    entered_price: float = Field(gt=0)
    # Typed incl or excl VAT (2026-12-07).
    incl_excl: Literal["I", "E"] = "I"
    adjust_pct: Optional[float] = None


class BatchSave(BatchCreate):
    adjust_note: Optional[str] = Field(None, max_length=400)
    changes: List[ChangeIn] = []


@router.get("/price-lists")
def price_lists(db: Session = Depends(get_db)):
    return pl.list_price_lists(db)


class ListChangeDraft(BaseModel):
    stock_ids: List[int]
    effective_date: date


@router.get("/price-lists/{list_id}/view")
def price_list_view(list_id: int, db: Session = Depends(get_db)):
    """Price enquiry: one price list's items, coming / pending prices, problems."""
    return pe.price_list_view(db, list_id)


@router.post("/price-lists/{list_id}/change-draft", status_code=201)
def price_list_change_draft(list_id: int, body: ListChangeDraft, db: Session = Depends(get_db),
                            username: str = Depends(get_current_user)):
    """Ticked items -> a draft batch for this list at their current prices."""
    return {"id": pe.create_change_draft(db, username, list_id, body.stock_ids, body.effective_date)}


@router.get("/price-check/items")
def price_check_items(account: str, db: Session = Depends(get_db)):
    """The items on a customer's price list (the enquiry's item picker)."""
    return pe.customer_items(db, account)


@router.get("/price-check")
def price_check(account: str, on_date: date, stock_codes: List[str] = Query(default=[]),
                warehouse: str = "ALL", db: Session = Depends(get_db)):
    """What a customer pays on a delivery date and why: no codes = every item on their list."""
    return pe.price_check(db, account, stock_codes, on_date, warehouse)


@router.get("/status")
def pricing_status(db: Session = Depends(get_db)):
    return pl.status(db)


@router.get("/catalog")
def catalog(price_list_ids: List[int] = Query(default=[]), db: Session = Depends(get_db)):
    return {"item_groups": list(pl.ITEM_GROUPS), "items": pl.load_catalog(db, price_list_ids)}


@router.get("/batches")
def list_batches(status: Optional[str] = None, db: Session = Depends(get_db)):
    return pl.batch_summaries(db, status=status if status in pl.STATUSES else None)


@router.post("/batches", status_code=201)
def create_batch(body: BatchCreate, db: Session = Depends(get_db),
                 username: str = Depends(get_current_user)):
    bid = pl.create_batch(db, username, body.description, body.effective_date, body.price_list_ids, body.evo_date)
    return pl.batch_detail(db, bid)


@router.get("/batches/{batch_id}")
def get_batch(batch_id: int, db: Session = Depends(get_db)):
    return pl.batch_detail(db, batch_id)


@router.get("/batches/{batch_id}/other-prices")
def other_prices(batch_id: int, price_list_ids: List[int] = Query(default=[]),
                 db: Session = Depends(get_db)):
    """Other open batches' new prices on these price lists (clash warnings)."""
    return pl.other_open_prices(db, batch_id, price_list_ids)


@router.put("/batches/{batch_id}")
def save_batch(batch_id: int, body: BatchSave, db: Session = Depends(get_db),
               username: str = Depends(get_current_user),
               rights: frozenset = Depends(get_current_rights)):
    pl.save_batch(db, batch_id, username, body.description, body.effective_date,
                  body.price_list_ids, body.adjust_note, [c.model_dump() for c in body.changes],
                  can_approve="pricing.approve" in rights, evo_date=body.evo_date)
    return pl.batch_detail(db, batch_id)


@router.post("/batches/{batch_id}/submit")
def submit(batch_id: int, db: Session = Depends(get_db),
           username: str = Depends(get_current_user)):
    pl.submit_batch(db, batch_id, username)
    return pl.batch_detail(db, batch_id)


@router.post("/batches/{batch_id}/withdraw")
def withdraw(batch_id: int, db: Session = Depends(get_db),
             username: str = Depends(get_current_user)):
    pl.withdraw_batch(db, batch_id, username)
    return pl.batch_detail(db, batch_id)


@router.post("/batches/{batch_id}/return", dependencies=[_APPROVE])
def send_back(batch_id: int, body: ReturnBody, db: Session = Depends(get_db),
              username: str = Depends(get_current_user)):
    pl.return_batch(db, batch_id, username, body.note)
    return pl.batch_detail(db, batch_id)


@router.delete("/batches/{batch_id}", status_code=204)
def delete_batch(batch_id: int, db: Session = Depends(get_db)):
    pl.delete_draft(db, batch_id)


@router.post("/batches/{batch_id}/schedule", dependencies=[_APPROVE])
def schedule(batch_id: int, db: Session = Depends(get_db),
             username: str = Depends(get_current_user)):
    res = pl.schedule_batch(db, batch_id, username)
    return {**pl.batch_detail(db, batch_id), **res}


@router.post("/batches/{batch_id}/unschedule", dependencies=[_APPROVE])
def unschedule(batch_id: int, db: Session = Depends(get_db),
               username: str = Depends(get_current_user)):
    pl.unschedule_batch(db, batch_id, username)
    return pl.batch_detail(db, batch_id)


@router.post("/batches/{batch_id}/cancel", dependencies=[_APPROVE])
def cancel(batch_id: int, db: Session = Depends(get_db),
           username: str = Depends(get_current_user)):
    pl.cancel_batch(db, batch_id, username)
    return pl.batch_detail(db, batch_id)


@router.get("/batches/{batch_id}/scheduled-use")
def scheduled_use(batch_id: int, db: Session = Depends(get_db)):
    return pl.scheduled_use(db, batch_id)


@router.post("/apply-due", dependencies=[_APPROVE])
def apply_due(db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    return pl.apply_due(db, username)
