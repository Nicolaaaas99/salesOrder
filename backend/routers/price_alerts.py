"""Price Alerts (Pricing tab) — services/price_alerts.py.

Needs the `pricing.draft` right (drafters + approvers, auth.RIGHTS). PERFORMANCE: on click
only; the card badge reuses these counts (services/alert_counts.py, at most once per 15 min).
"""
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import get_current_user, require_right
from database import get_db
from services import alert_counts
from services import item_whse_removal as iwr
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


# The Price Alerts card badge (services/alert_counts.py): each full list
# below stores its count when a supervisor loads it; these work a count out
# from scratch when the stored one is older than 15 min.
alert_counts.register("open", lambda db: pa.order_count(pa.order_alerts(db, "open")))
alert_counts.register("invoiced", lambda db: pa.order_count(pa.order_alerts(db, "invoiced"), open_only=True))
alert_counts.register("warehouse", lambda db: len(pa.warehouse_differences(db)))


@router.get("/open-orders")
def open_orders(batch_id: Optional[int] = None, db: Session = Depends(get_db)):
    rows = pa.order_alerts(db, "open", batch_id=batch_id)
    if batch_id is None:
        alert_counts.record("open", pa.order_count(rows))
    return rows


@router.get("/invoiced")
def invoiced(batch_id: Optional[int] = None,
             days: int = Query(pa.DEFAULT_INVOICED_DAYS, ge=1, le=pa.MAX_INVOICED_DAYS),
             include_closed: bool = False, db: Session = Depends(get_db)):
    rows = pa.order_alerts(db, "invoiced", batch_id=batch_id, days=days, include_closed=include_closed)
    # The badge counts the page's default view (last 90 days, all batches).
    if batch_id is None and days == pa.DEFAULT_INVOICED_DAYS:
        alert_counts.record("invoiced", pa.order_count(rows, open_only=True))
    return pa.add_corp_groups(db, rows)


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
    rows = pa.warehouse_differences(db)
    alert_counts.record("warehouse", len(rows))
    return rows


@router.post("/warehouse-differences/fix")
def fix_warehouses(body: FixWarehouses, db: Session = Depends(get_db),
                   username: str = Depends(get_current_user)):
    return {"batch_ids": pa.create_fix_batches(db, username, [p.model_dump() for p in body.pairs], body.use)}


# "The difference is intended" (2026-12-12): a supervisor decision that
# silences an alert, so it needs the approve right; anyone with Price Alerts
# sees the list.
class IntendedPair(BaseModel):
    price_list_id: int
    stock_id: int
    other_whse_id: Optional[int] = None


class MarkIntended(BaseModel):
    pairs: List[IntendedPair]
    reason: str = Field(..., min_length=1, max_length=400)


@router.get("/warehouse-differences/intended")
def intended(db: Session = Depends(get_db)):
    return pa.list_intended(db)


@router.post("/warehouse-differences/intended", dependencies=[Depends(require_right("pricing.approve"))])
def mark_intended(body: MarkIntended, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    n = pa.mark_intended(db, username, [p.model_dump() for p in body.pairs], body.reason)
    alert_counts.record("warehouse", len(pa.warehouse_differences(db)))
    return {"marked": n}


@router.post("/warehouse-differences/intended/{exception_id}/undo",
             dependencies=[Depends(require_right("pricing.approve"))])
def undo_intended(exception_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    pa.undo_intended(db, username, exception_id)
    alert_counts.record("warehouse", len(pa.warehouse_differences(db)))
    return {"ok": True}


# "Remove the warehouse from the item" (2026-12-14, services/item_whse_removal.py):
# writes to Evolution, so approvers only; the check is read-only.
class ItemWhse(BaseModel):
    stock_id: int
    whse_id: int


class CheckItemWhse(BaseModel):
    items: List[ItemWhse] = Field(..., min_length=1, max_length=200)


class RemoveItemWhse(CheckItemWhse):
    reason: str = Field(..., min_length=1, max_length=400)


@router.post("/item-warehouse/check", dependencies=[Depends(require_right("pricing.approve"))])
def check_item_warehouse(body: CheckItemWhse, db: Session = Depends(get_db)):
    return [iwr.check(db, i.stock_id, i.whse_id) for i in body.items]


@router.post("/item-warehouse/remove", dependencies=[Depends(require_right("pricing.approve"))])
def remove_item_warehouse(body: RemoveItemWhse, db: Session = Depends(get_db),
                          username: str = Depends(get_current_user)):
    done = iwr.remove(db, username, [i.model_dump() for i in body.items], body.reason)
    alert_counts.record("warehouse", len(pa.warehouse_differences(db)))
    return {"removed": done}


@router.get("/item-warehouse/removed")
def removed_item_warehouses(db: Session = Depends(get_db)):
    return iwr.history(db)
