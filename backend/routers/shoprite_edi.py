"""Shoprite (Checkers) EDI orders: the inbox on the Import Order screen.

  GET  /order-import/edi/inbox              downloaded orders (anyone who imports)
  GET  /order-import/edi/orders/{id}        one order as a ParsedOrder + the
                                            customers that carry its store code
  POST /order-import/edi/fetch              ADMIN: download new orders (never acks)
  POST /order-import/edi/acknowledge        ADMIN, QA only: acknowledge stored orders
  POST /order-import/edi/orders/{id}/dismiss|reopen   supervisor / admin
  POST /order-import/edi/login-block/clear  ADMIN

An opened order goes through the normal Order Import flow (validate, map,
review, create in routers/order_import.py): the EDI is only a new source.

We run ALONGSIDE the current Checkers EDI provider (it creates these orders
in Evolution itself, see order_intake.NO_AGENT). So acknowledging, which
takes the orders away from whoever hasn't fetched them, is refused on PROD
outright until it's settled with Shoprite.
"""
import logging
from datetime import date, datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import config
from auth import get_current_rights, get_current_user, require_min_role, require_right
from database import get_db
from services.order_import.parsers import ParsedOrder
from services.shoprite_edi import inbox
from services.shoprite_edi.client import (
    Config,
    LoginError,
    ProdBlockedError,
    ShopriteClient,
    ShopriteError,
)

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/order-import/edi",
    tags=["shoprite-edi"],
    # EDI Orders is its own right (2026-12-10): not in the agent / supervisor
    # defaults, an admin gives it per user. Fetch / acknowledge / clear block
    # are admin-only on top of it.
    dependencies=[Depends(require_right("orders.edi"))],
)
_ADMIN = [Depends(require_min_role("ADMIN"))]


class EdiOrder(BaseModel):
    id: int
    order_number: str
    order_header_id: str = ""
    depot: str = ""
    order_type: str = ""
    store_code: str = ""
    store_name: str = ""
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    lines: int = 0
    total_incl: Optional[float] = None
    document_id: Optional[int] = None          # the JSON as Shoprite sent it
    pdf_document_id: Optional[int] = None      # our PO PDF of it
    first_seen: Optional[datetime] = None
    last_seen: Optional[datetime] = None
    times_seen: int = 1
    changed: bool = False
    # NEW / CREATED (a sales order was created from it) / DISMISSED
    status: str = "NEW"
    status_by: str = ""
    status_at: Optional[datetime] = None
    status_note: str = ""
    acknowledged_at: Optional[datetime] = None
    acknowledged_by: str = ""
    order_num: str = ""
    customer_account: str = ""
    # The stored check (inbox.check_order): None until checked.
    check_account: str = ""
    problem_lines: Optional[int] = None
    can_create: Optional[bool] = None
    checked_at: Optional[datetime] = None
    check: Optional[dict] = None


class EdiInbox(BaseModel):
    env: str
    # Tables created (soassistant_setup.sql run).
    ready: bool = True
    fetch_allowed: bool
    ack_allowed: bool
    login_blocked: bool = False
    block_reason: str = ""
    orders: List[EdiOrder] = []


class EdiStoreCustomer(BaseModel):
    account: str
    name: str = ""
    corporate: bool = False


class EdiOrderDetail(BaseModel):
    order: EdiOrder
    document: ParsedOrder
    store_customers: List[EdiStoreCustomer] = []
    # The one corporate customer carrying the store code, if exactly one.
    suggested_account: Optional[str] = None


class EdiFetchResult(BaseModel):
    env: str
    batch_id: Optional[int] = None
    orders: int = 0
    new: int = 0
    seen_again: int = 0
    changed: int = 0
    skipped: int = 0
    order_numbers: List[str] = []
    # Orders checked straight after the download (and any that failed).
    checked: int = 0
    failed: int = 0


class EdiSearchResult(BaseModel):
    total: int
    orders: List[EdiOrder] = []


class EdiRecheckRequest(BaseModel):
    # Inbox ids (at most RECHECK_MAX per call: the screen sends them in batches),
    ids: List[int] = []
    # or every open order whose problem lines include this article (after
    # it was mapped).
    item_code: Optional[str] = None
    # Check the (single) order for this customer and remember it.
    account: Optional[str] = None


class EdiRecheckResult(BaseModel):
    checked: int = 0
    failed: int = 0
    orders: List[EdiOrder] = []


class EdiAckRequest(BaseModel):
    ids: List[int]


class EdiAckResult(BaseModel):
    acknowledged: List[str]
    response: str = ""


class EdiStatusRequest(BaseModel):
    note: str = ""


def _env() -> str:
    env = config.SHOPRITE_ENV
    if env not in ("QA", "PROD"):
        raise HTTPException(500, f"SHOPRITE_ENV must be QA or PROD (is {env!r}).")
    return env


def _fetch_allowed(env: str) -> bool:
    return env == "QA" or config.SHOPRITE_ALLOW_PROD


def _client(db: Session, env: str, username: str) -> ShopriteClient:
    try:
        cfg = Config(env)
    except ShopriteError as e:
        raise HTTPException(400, str(e))
    return ShopriteClient(cfg, inbox.DbLoginBlock(db, env, username),
                          allow_prod=config.SHOPRITE_ALLOW_PROD)


def _api_error(e: ShopriteError) -> HTTPException:
    if isinstance(e, LoginError):
        return HTTPException(423, str(e))
    if isinstance(e, ProdBlockedError):
        return HTTPException(403, str(e))
    return HTTPException(502, str(e))


@router.get("/inbox", response_model=EdiInbox)
def get_inbox(db: Session = Depends(get_db)):
    """Screen open / Refresh only: one keyed query on a small table."""
    env = _env()
    st = inbox.state(db, env)
    orders = inbox.list_inbox(db, env) if st["ready"] else []
    return EdiInbox(
        env=env, ready=bool(st["ready"]), fetch_allowed=_fetch_allowed(env),
        ack_allowed=env == "QA", login_blocked=bool(st["login_blocked"]),
        block_reason=str(st["block_reason"]), orders=[EdiOrder(**o) for o in orders],
    )


@router.get("/orders/{edi_id}", response_model=EdiOrderDetail)
def get_order(
    edi_id: int, db: Session = Depends(get_db), username: str = Depends(get_current_user),
):
    row = inbox.get_inbox_order(db, edi_id)
    if not row:
        raise HTTPException(404, "EDI order not found")
    doc = inbox.parsed_from_document(db, row["document_id"], config.SHOPRITE_SUPPLIER_ID)
    if doc is None:
        raise HTTPException(500, "The stored Shoprite order could not be read.")
    # Our PO PDF next to the JSON (made now for orders fetched before it
    # existed). Never stops the order from opening.
    try:
        row["pdf_document_id"] = inbox.ensure_pdf(
            db, row["document_id"], username, config.SHOPRITE_SUPPLIER_ID
        )
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("shoprite-edi: could not make the PDF for inbox order %s", edi_id)
    # The same store check as a PDF: the customers carrying this store code;
    # the screen pre-selects the customer it was checked for (a user's pick
    # is remembered), else the one corporate customer, if exactly one.
    customers = inbox.store_customers(db, doc.store_code)
    row.pop("env", None)
    return EdiOrderDetail(
        order=EdiOrder(**row), document=doc,
        store_customers=[EdiStoreCustomer(**c) for c in customers],
        suggested_account=row.get("check_account") or inbox.suggested_account(customers),
    )


SEARCH_MAX_DAYS = 400


@router.get("/search", response_model=EdiSearchResult)
def search(
    date_field: str = "order",
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    q: str = "",
    status: str = "ALL",
    offset: int = 0,
    db: Session = Depends(get_db),
):
    """Find Orders: older / finished orders by date range, status and text.
    On a click only; seeks on the date index; one page of 200."""
    if date_field not in ("order", "delivery"):
        raise HTTPException(400, "date_field is 'order' or 'delivery'.")
    if (status or "ALL").upper() not in inbox.SEARCH_STATUSES:
        raise HTTPException(400, "Unknown status.")
    if not date_from or not date_to:
        raise HTTPException(400, "Choose a From and To date.")
    if date_to < date_from:
        raise HTTPException(400, "The To date is before the From date.")
    if (date_to - date_from).days > SEARCH_MAX_DAYS:
        raise HTTPException(400, f"Search at most {SEARCH_MAX_DAYS} days at a time.")
    found = inbox.search_orders(db, _env(), date_field, date_from, date_to, q, status, offset)
    return EdiSearchResult(total=found["total"], orders=[EdiOrder(**o) for o in found["orders"]])


RECHECK_MAX = 25


@router.post("/recheck", response_model=EdiRecheckResult)
def recheck(payload: EdiRecheckRequest, db: Session = Depends(get_db)):
    """Run the Order Import checks again on open orders and store the result
    (the inbox's problem lines). On a click: the screen sends the open orders
    in batches of RECHECK_MAX and shows the progress."""
    env = _env()
    if payload.item_code:
        ids = inbox.open_ids_with_item(db, env, payload.item_code)
    else:
        ids = sorted({int(i) for i in payload.ids})
    if len(ids) > (100 if payload.item_code else RECHECK_MAX):
        raise HTTPException(400, f"Check at most {RECHECK_MAX} orders at a time.")
    account = (payload.account or "").strip() or None
    if account and len(ids) != 1:
        raise HTTPException(400, "A customer can only be set for one order at a time.")
    counts = inbox.check_orders(db, ids, config.SHOPRITE_SUPPLIER_ID, account)
    orders = []
    for i in ids:
        row = inbox.get_inbox_order(db, i)
        if row:
            row.pop("env", None)
            orders.append(EdiOrder(**row))
    return EdiRecheckResult(**counts, orders=orders)


@router.post("/fetch", response_model=EdiFetchResult, dependencies=_ADMIN)
def fetch(db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    env = _env()
    if not _fetch_allowed(env):
        raise HTTPException(403, "Shoprite PROD is switched off (SHOPRITE_ALLOW_PROD).")
    client = _client(db, env, username)
    try:
        result = inbox.fetch_orders(db, client, env, username, config.SHOPRITE_SUPPLIER_ID)
    except ShopriteError as e:
        logger.warning("shoprite-edi fetch failed (%s) by %s: %s", env, username, e)
        raise _api_error(e)
    finally:
        client.close()
    logger.info("shoprite-edi fetch (%s) by %s: batch=%s orders=%s new=%s",
                env, username, result["batch_id"], result["orders"], result["new"])
    return EdiFetchResult(env=env, **result)


@router.post("/acknowledge", response_model=EdiAckResult, dependencies=_ADMIN)
def acknowledge(
    payload: EdiAckRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    env = _env()
    if env != "QA":
        # Acknowledging takes the orders away from the current EDI provider:
        # not on PROD until it's agreed with Shoprite (2026-12-09).
        raise HTTPException(
            403, "Acknowledging Shoprite orders is switched off on PROD: we run alongside "
                 "the current EDI provider.",
        )
    ids = sorted({int(i) for i in payload.ids})
    if not ids:
        raise HTTPException(400, "Choose the orders to acknowledge.")
    client = _client(db, env, username)
    try:
        result = inbox.acknowledge(db, client, env, username, ids)
    except ShopriteError as e:
        raise _api_error(e)
    finally:
        client.close()
    logger.info("shoprite-edi ack (%s) by %s: %s", env, username, result["acknowledged"])
    return EdiAckResult(**result)


def _set_status(edi_id: int, status: str, note: str, db: Session, username: str, rights) -> EdiOrder:
    if "pricereview.approve" not in (rights or ()):
        raise HTTPException(403, "Only a supervisor can dismiss or reopen an EDI order.")
    row = inbox.get_inbox_order(db, edi_id)
    if not row:
        raise HTTPException(404, "EDI order not found")
    if status == "DISMISSED" and not (note or "").strip():
        raise HTTPException(400, "Give a reason for dismissing the order.")
    inbox.set_status(db, edi_id, status, username, note, row["env"], row["order_number"])
    updated = inbox.get_inbox_order(db, edi_id)
    updated.pop("env", None)
    return EdiOrder(**updated)


@router.post("/orders/{edi_id}/dismiss", response_model=EdiOrder)
def dismiss(
    edi_id: int, payload: EdiStatusRequest, db: Session = Depends(get_db),
    username: str = Depends(get_current_user), rights: frozenset = Depends(get_current_rights),
):
    return _set_status(edi_id, "DISMISSED", payload.note, db, username, rights)


@router.post("/orders/{edi_id}/reopen", response_model=EdiOrder)
def reopen(
    edi_id: int, db: Session = Depends(get_db),
    username: str = Depends(get_current_user), rights: frozenset = Depends(get_current_rights),
):
    return _set_status(edi_id, "NEW", "", db, username, rights)


class EdiDismissManyRequest(BaseModel):
    ids: List[int]
    note: str = ""


@router.post("/orders/dismiss-many", dependencies=_ADMIN)
def dismiss_many(
    payload: EdiDismissManyRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    """ADMIN: dismiss every listed open order at once ("Dismiss all"). Only
    our inbox status changes; nothing is sent to Shoprite."""
    if not (payload.note or "").strip():
        raise HTTPException(400, "Give a reason for dismissing the orders.")
    ids = sorted({int(i) for i in payload.ids})
    if not ids:
        raise HTTPException(400, "No orders to dismiss.")
    numbers = inbox.dismiss_many(db, _env(), ids, username, payload.note)
    logger.info("shoprite-edi dismissed %d by %s", len(numbers), username)
    return {"dismissed": numbers}


@router.post("/login-block/clear", dependencies=_ADMIN)
def clear_block(db: Session = Depends(get_db), username: str = Depends(get_current_user)):
    """Only after the account / backend/.env has been fixed: the next fetch
    logs in again, and a wrong password counts towards the lockout."""
    env = _env()
    return {"cleared": inbox.clear_login_block(db, env, username)}
