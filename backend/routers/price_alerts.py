"""Price Alerts (Pricing tab) — services/price_alerts.py.

Needs the `pricing.draft` right (drafters + approvers, auth.RIGHTS). PERFORMANCE: on click only.
"""
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import get_current_user, require_right
from database import get_db
from services import price_alerts as pa

router = APIRouter(
    prefix="/price-alerts",
    tags=["price-alerts"],
    dependencies=[Depends(require_right("pricing.draft"))],
)


class CloseLines(BaseModel):
    order_ids: List[int]
    line_ids: List[int]
    status: Literal["CREDITED", "CLOSED"]
    credit_note_no: Optional[str] = Field(None, max_length=50)
    note: Optional[str] = Field(None, max_length=400)


class ReopenLines(BaseModel):
    line_ids: List[int]


class FixPair(BaseModel):
    price_list_id: int
    stock_id: int


class FixWarehouses(BaseModel):
    pairs: List[FixPair]
    use: Literal["MAK", "POL", "HIGHER", "LOWER"]


@router.get("/open-orders")
def open_orders(batch_id: Optional[int] = None, db: Session = Depends(get_db)):
    return pa.order_alerts(db, "open", batch_id=batch_id)


@router.get("/invoiced")
def invoiced(batch_id: Optional[int] = None,
             days: int = Query(pa.DEFAULT_INVOICED_DAYS, ge=1, le=pa.MAX_INVOICED_DAYS),
             include_closed: bool = False, db: Session = Depends(get_db)):
    return pa.order_alerts(db, "invoiced", batch_id=batch_id, days=days, include_closed=include_closed)


@router.post("/invoiced/close")
def close_lines(body: CloseLines, db: Session = Depends(get_db),
                username: str = Depends(get_current_user)):
    return {"closed": pa.close_invoice_lines(db, username, body.order_ids, body.line_ids,
                                             body.status, body.credit_note_no, body.note)}


@router.post("/invoiced/reopen")
def reopen_lines(body: ReopenLines, db: Session = Depends(get_db)):
    return {"reopened": pa.reopen_invoice_lines(db, body.line_ids)}


@router.get("/warehouse-differences")
def warehouse_differences(db: Session = Depends(get_db)):
    return pa.warehouse_differences(db)


@router.post("/warehouse-differences/fix")
def fix_warehouses(body: FixWarehouses, db: Session = Depends(get_db),
                   username: str = Depends(get_current_user)):
    return {"batch_ids": pa.create_fix_batches(db, username, [p.model_dump() for p in body.pairs], body.use)}
