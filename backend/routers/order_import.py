"""Order Import — turn a customer's emailed purchase order (PDF) into a
sales order.

Flow (frontend: OrderImportScreen):
  1. POST /order-import/parse      PDF -> ParsedOrder; the PDF itself is kept
                                   in _tb_SOImportDocument (document_id)
  2. POST /order-import/validate   ParsedOrder + customer + delivery date ->
                                   line matches, price / VAT / store /
                                   duplicate / total checks
  3. POST /order-import/mappings   user resolves an unmatched line; stored
                                   so the same code matches next time
  4. POST /order-import/create     re-validates server-side, then places
                                   the order through the normal create path
                                   (credit / terms checks, audit, contact log)
  4b. POST /order-import/reviews   a line's PO price is too far from ours: the
                                   agent hands the import to a supervisor, who
                                   sets the prices and creates it (create with
                                   review_id) or rejects it.
"""
import logging
from datetime import date
from typing import List, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, Response, UploadFile
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

import config
import schemas
from auth import get_current_rights, get_current_user, require_right
from database import get_db
from routers.auth import _default_warehouse_for
from routers.sales_orders import place_order
from services.order_import import store
from services.shoprite_edi import inbox as edi_inbox
from services.order_import.models import (
    ImportCreateRequest,
    ImportReviewDetail,
    ImportReviewReject,
    ImportReviewSubmit,
    ImportReviewSummary,
    ImportValidateRequest,
    ImportValidation,
    ItemMapping,
    ItemMappingUpsert,
    OurPackRequest,
    OurPackResult,
    PackFix,
    PackFixRequest,
    StoreCheck,
)
from services.order_import.parsers import (
    DESCRIPTION_KEY_PREFIX,
    OrderParseError,
    ParsedOrder,
    parse_order_pdf,
)
from services.order_import.validate import (
    EDI_FORMAT,
    MAP_TABLE,
    _stock_info,
    check_store,
    delete_pack_fix,
    load_customer,
    load_mappings,
    log_price_decisions,
    mapping_conflict,
    mapping_scope,
    set_our_pack,
    upsert_mapping,
    upsert_pack_fix,
    validate_import,
)

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/order-import",
    tags=["order-import"],
    # Importing, or seeing / approving imports awaiting price review.
    dependencies=[Depends(require_right("orders.import", "pricereview.own", "pricereview.approve"))],
)

MAX_PDF_BYTES = 10 * 1024 * 1024


class PropDocLine(BaseModel):
    stock_code: str
    price_source: Optional[str] = None


class PropDocRequest(BaseModel):
    account: str
    delivery_date: date
    lines: List[PropDocLine]


@router.post("/prop-docs")
def prop_docs(req: PropDocRequest, db: Session = Depends(get_db)):
    """The Proposal Document behind each line's price (2026-12-10): stock
    code -> [{id, number, title}]. Asked for after the check, so the check
    itself stays as fast as before."""
    from services import proposals
    return proposals.for_customer_prices(db, req.account, req.delivery_date,
                                         [l.model_dump() for l in req.lines])


def _app_version(
    x_app_version: Optional[str] = Header(None, alias="X-App-Version"),
) -> Optional[str]:
    return (x_app_version or "").strip()[:32] or None


def _is_supervisor(rights) -> bool:
    """Approve imports / set PO prices / fix pack sizes: the
    "pricereview.approve" right (supervisors by default, admins always)."""
    return "pricereview.approve" in (rights or ())


def _customer_or_404(db: Session, account: str) -> dict:
    customer = load_customer(db, account)
    if not customer:
        raise HTTPException(404, f"Customer '{account}' not found")
    return customer


def _trusted_document(db: Session, doc: ParsedOrder) -> ParsedOrder:
    """A Shoprite EDI order is re-read from the JSON Shoprite sent (stored in
    _tb_SOImportDocument), so what's validated and created is exactly that
    order, whatever the client sends back. Only the pack choices made on the
    screen are kept. Keyed on the stored document (one lookup by id, without
    its data), so an EDI order can't be passed off as a PDF either."""
    meta = (
        store.get_document(db, doc.document_id, with_data=False)
        if doc.document_id else None
    )
    is_edi_doc = bool(meta) and str(meta.get("cFileName") or "").lower().endswith(".json")
    if not is_edi_doc:
        if doc.format_name == EDI_FORMAT:
            raise HTTPException(400, "The Shoprite order's stored JSON wasn't found. "
                                     "Open the order from the EDI inbox again.")
        return doc
    rebuilt = edi_inbox.parsed_from_document(db, doc.document_id, config.SHOPRITE_SUPPLIER_ID)
    if rebuilt is None:
        raise HTTPException(400, "The stored Shoprite order could not be read.")
    rebuilt.pack_decisions = dict(doc.pack_decisions or {})
    return rebuilt


EDI_RIGHT = "orders.edi"


def _require_edi_right(rights) -> None:
    """EDI orders are their own right (2026-12-10), given per user by an
    admin: without it an EDI order can't be checked, created, reviewed or
    opened, whatever the user's other import / review rights."""
    if EDI_RIGHT not in (rights or ()):
        raise HTTPException(403, "You don't have access to EDI orders. Ask an admin on Users & Roles.")


def _validate(
    db: Session, payload: ImportValidateRequest, username: str, rights, access_rights=None,
):
    """`rights` decide what the caller may decide (prices, removals); a
    review submission passes none so it's checked as an agent.
    `access_rights` (default `rights`) decide whether they may touch the
    order at all (EDI orders need orders.edi)."""
    customer = _customer_or_404(db, payload.customer_account)
    payload.document = _trusted_document(db, payload.document)
    if payload.document.format_name == EDI_FORMAT:
        _require_edi_right(rights if access_rights is None else access_rights)
    result = validate_import(
        db, customer, payload.document, payload.delivery_date,
        _default_warehouse_for(db, username),
        payload.price_overrides, _is_supervisor(rights),
        payload.pack_decisions,
        payload.removed_lines,
    )
    return customer, result


@router.post("/parse", response_model=ParsedOrder)
async def parse_order(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    data = await file.read(MAX_PDF_BYTES + 1)
    if len(data) > MAX_PDF_BYTES:
        raise HTTPException(413, "The file is larger than 10 MB.")
    try:
        doc = parse_order_pdf(data)
    except OrderParseError as e:
        raise HTTPException(422, str(e))
    # Keep the original PO so it can be opened later. A storage failure
    # (e.g. table not created yet) must not stop the import.
    try:
        doc.document_id = store.save_document(
            db, data, file.filename or "order.pdf", username, doc.order_no
        )
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("order-import: could not store the PDF %s", file.filename)
    logger.info(
        "order-import parse: file=%s format=%s order=%s store=%s lines=%d doc=%s",
        file.filename, doc.format_name, doc.order_no, doc.store_code, len(doc.lines),
        doc.document_id,
    )
    return doc


def _pdf_response(doc: dict) -> Response:
    """The source document inline, named "<account> - PO <po> - <order>.pdf"
    (or .json for a Shoprite EDI order: the order exactly as Shoprite sent
    it). The ASCII filename= is a fallback; filename*= carries the exact
    (UTF-8) name."""
    name = store.document_display_name(doc)
    ascii_name = name.encode("ascii", "replace").decode().replace("?", "_")
    return Response(
        content=bytes(doc["bData"]),
        media_type=store.document_media_type(doc),
        headers={
            "Content-Disposition": (
                f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"
            ),
            "Cache-Control": "private, no-store",
        },
    )


@router.get("/documents/{doc_id}")
def get_document(
    doc_id: int, db: Session = Depends(get_db), rights: frozenset = Depends(get_current_rights),
):
    """The original PO PDF, shown inline in the browser."""
    doc = store.get_document(db, doc_id)
    if not doc:
        raise HTTPException(404, "Document not found")
    if edi_inbox.is_edi_document(db, doc_id, doc.get("cFileName") or ""):
        _require_edi_right(rights)
    return _pdf_response(doc)


@router.post("/documents/{doc_id}/link")
def document_link(
    doc_id: int,
    as_: Optional[str] = Query(None, alias="as"),
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """A short-lived link that opens the PDF in a browser tab under its
    proper name (see store.issue_document_link). One keyed lookup, on click.

    A Shoprite EDI order's document is its JSON: it opens as our generated PO
    PDF of that JSON (made and stored now if it isn't yet), unless `as=json`
    asks for the JSON exactly as Shoprite sent it."""
    doc = store.get_document(db, doc_id, with_data=False)
    if not doc:
        raise HTTPException(404, "Document not found")
    if edi_inbox.is_edi_document(db, doc_id, doc.get("cFileName") or ""):
        _require_edi_right(rights)
    if str(doc.get("cFileName") or "").lower().endswith(".json") and (as_ or "").lower() != "json":
        try:
            pdf_id = edi_inbox.ensure_pdf(db, doc_id, username, config.SHOPRITE_SUPPLIER_ID)
        except Exception:  # noqa: BLE001 — fall back to the JSON itself
            db.rollback()
            logger.exception("order-import: could not make the PDF for document %s", doc_id)
            pdf_id = None
        if pdf_id:
            doc_id = pdf_id
            doc = store.get_document(db, doc_id, with_data=False) or doc
    ticket = store.issue_document_link(doc_id)
    name = quote(store.document_display_name(doc))
    return {"url": f"/api/order-import/files/{ticket}/{name}"}


# No auth header on this one: the browser tab opens it directly. The ticket
# (random, expires after 10 minutes) was issued to a signed-in user with the
# rights above; the name at the end is only there for the tab / "Save as".
files_router = APIRouter(prefix="/order-import/files", tags=["order-import"])


@files_router.get("/{ticket}/{name}")
def open_document_file(ticket: str, name: str, db: Session = Depends(get_db)):
    doc_id = store.document_for_link(ticket)
    if doc_id is None:
        raise HTTPException(
            404, "This link has expired. Open the document again from the app."
        )
    doc = store.get_document(db, doc_id)
    if not doc:
        raise HTTPException(404, "Document not found")
    return _pdf_response(doc)


@router.get("/store-check", response_model=StoreCheck)
def store_check(account: str, store_code: str = "", db: Session = Depends(get_db)):
    """Run straight after the PDF is read, before the order is shown: a PO
    for another store is stopped here and the user is offered the customer
    that does carry that store code. /validate and /create repeat the check."""
    customer = _customer_or_404(db, account)
    check, matches, issue = check_store(db, customer, store_code)
    return StoreCheck(
        customer_account=customer["account"],
        customer_name=customer["name"] or "",
        customer_store_code=(customer.get("store_code") or "").strip(),
        store_code=(store_code or "").strip(),
        store_check=check,
        store_code_customers=matches,
        message=issue.message if issue else None,
    )


@router.post("/validate", response_model=ImportValidation)
def validate_order(
    payload: ImportValidateRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    return _validate(db, payload, username, rights)[1]


@router.get("/mappings", response_model=List[ItemMapping])
def list_mappings(account: str, db: Session = Depends(get_db)):
    customer = _customer_or_404(db, account)
    return load_mappings(db, mapping_scope(customer))


@router.post("/mappings", response_model=ItemMapping)
def save_mapping(
    payload: ItemMappingUpsert,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    if not (payload.supplier_code or "").strip() and not (payload.item_code or "").strip():
        raise HTTPException(400, "The line has no supplier code or item code to map.")
    customer = _customer_or_404(db, payload.customer_account)
    info = _stock_info(db, [payload.stock_code.strip()])
    item = info.get(payload.stock_code.strip().upper())
    if not item:
        raise HTTPException(400, f"Stock item '{payload.stock_code}' is not an active item.")

    scope = mapping_scope(customer)
    clash = mapping_conflict(
        db, scope, payload.supplier_code, payload.item_code, item["code"]
    )
    if clash:
        # A description key (lines with no code, Spar) is a fingerprint:
        # name the item by its description instead.
        codes = " / ".join(
            c for c in (clash["cCustCode"], clash["cCustItemCode"])
            if c and not c.startswith(DESCRIPTION_KEY_PREFIX)
        )
        descr = (clash["cCustDescription"] or "").strip()
        if not codes:
            codes, descr = f'"{descr}"', ""
        raise HTTPException(
            409,
            f"{item['code']} is already mapped to the customer's item {codes}"
            + (f" ({descr})" if descr else "")
            + ". Each of the customer's items must map to its own stock item.",
        )
    map_id = upsert_mapping(
        db, scope, payload.supplier_code, payload.item_code,
        payload.description, item["code"], username, customer["account"],
    )
    logger.info(
        "order-import mapping: scope=%s supplier=%s item=%s -> %s by %s",
        scope, payload.supplier_code, payload.item_code, item["code"], username,
    )
    return ItemMapping(
        id=map_id, scope=scope, customer_account=customer["account"],
        supplier_code=(payload.supplier_code or "").strip(),
        item_code=(payload.item_code or "").strip(),
        description=(payload.description or "").strip(),
        stock_code=item["code"],
    )


@router.delete("/mappings/{map_id}", status_code=204)
def delete_mapping(map_id: int, db: Session = Depends(get_db)):
    db.execute(text(f"DELETE FROM {MAP_TABLE} WHERE idItemMap = :id"), {"id": map_id})
    db.commit()


# ---------------------------------------------------------------------------
# Pack sizes (supervisor / admin)
# ---------------------------------------------------------------------------

def _require_supervisor(rights, what: str) -> None:
    if not _is_supervisor(rights):
        raise HTTPException(403, f"Only a supervisor can {what}.")


@router.post("/pack-fixes", response_model=PackFix)
def save_pack_fix(
    payload: PackFixRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """THEIR pack size: correct it (the line is read with `pack`) or accept
    it (`pack` = `doc_pack`: their case and our crate differ, both right).
    Remembered for the corporate group while their PO prints `doc_pack`."""
    _require_supervisor(rights, "change a retailer's pack size")
    if not (payload.supplier_code or "").strip() and not (payload.item_code or "").strip():
        raise HTTPException(400, "The line has no supplier code or item code.")
    if not (0 < payload.doc_pack <= 10000 and 0 < payload.pack <= 10000):
        raise HTTPException(400, "The pack size must be between 1 and 10 000.")
    if abs(payload.pack - round(payload.pack)) > 1e-9:
        raise HTTPException(400, "The pack size must be a whole number.")
    customer = _customer_or_404(db, payload.customer_account)
    scope = mapping_scope(customer)
    try:
        fix_id = upsert_pack_fix(db, scope, payload, username)
        db.commit()
    except Exception as e:
        db.rollback()
        logger.exception("order-import pack fix failed")
        raise HTTPException(
            503, "Could not save the pack size (has soassistant_setup.sql been run?): " + str(e)[:200]
        ) from e
    logger.info(
        "order-import pack fix: scope=%s supplier=%s item=%s printed=%s -> %s by %s",
        scope, payload.supplier_code, payload.item_code, payload.doc_pack, payload.pack, username,
    )
    return PackFix(
        id=fix_id, scope=scope,
        supplier_code=(payload.supplier_code or "").strip(),
        item_code=(payload.item_code or "").strip(),
        doc_pack=payload.doc_pack, pack=payload.pack,
    )


@router.delete("/pack-fixes/{fix_id}", status_code=204)
def remove_pack_fix(
    fix_id: int,
    db: Session = Depends(get_db),
    rights: frozenset = Depends(get_current_rights),
):
    _require_supervisor(rights, "change a retailer's pack size")
    delete_pack_fix(db, fix_id)
    db.commit()


@router.post("/our-pack", response_model=OurPackResult)
def save_our_pack(
    payload: OurPackRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """OUR pack size: StkItem.ulIIPerCrate in Evolution. Used everywhere
    (Order Assistant pack snapping, forecasting), so supervisor only and
    logged in _tb_SOPackSizeAudit."""
    _require_supervisor(rights, "change our pack size in Evolution")
    if not 1 <= payload.pack <= 10000:
        raise HTTPException(400, "The pack size must be between 1 and 10 000.")
    try:
        old = set_our_pack(db, payload, username)
        db.commit()
    except LookupError:
        db.rollback()
        raise HTTPException(404, f"Stock item '{payload.stock_code}' not found.")
    except Exception as e:
        db.rollback()
        logger.exception("order-import our pack update failed")
        raise HTTPException(
            503,
            "Could not update the pack size in Evolution (does the app's login have "
            "UPDATE on StkItem.ulIIPerCrate? See the grants block in soassistant_setup.sql): "
            + str(e)[:200],
        ) from e
    logger.info(
        "order-import OUR pack: %s %s -> %s by %s (PO %s, %s)",
        payload.stock_code, old, payload.pack, username, payload.po_number, payload.customer_account,
    )
    return OurPackResult(stock_code=payload.stock_code.strip(), old_pack=old, new_pack=payload.pack)


@router.post("/create", response_model=schemas.SalesOrderCreateResponse, status_code=201)
def create_imported_order(
    payload: ImportCreateRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
    app_version: Optional[str] = Depends(_app_version),
):
    if not payload.dates_confirmed:
        raise HTTPException(400, "Confirm the order dates before creating the order.")

    review = None
    if payload.review_id is not None:
        if not _is_supervisor(rights):
            raise HTTPException(403, "Only a supervisor can create an order from a review.")
        review = store.get_review(db, payload.review_id)
        if not review:
            raise HTTPException(404, "Review not found")
        if review.status != "PENDING":
            raise HTTPException(409, f"This review is already {review.status.lower()}.")

    customer, result = _validate(db, payload, username, rights)
    if not result.can_create:
        if result.can_submit_review:
            raise HTTPException(
                400,
                "Some prices differ from the PO and need a supervisor. "
                "Submit the order for review.",
            )
        problems = [i.message for i in result.issues if i.blocking]
        if not problems and not result.totals.agrees:
            problems = ["The order total does not agree with the purchase order."]
        raise HTTPException(400, "The order can't be created yet: " + " ".join(problems))

    order = schemas.SalesOrderCreate(
        customer_account=customer["account"],
        order_date=payload.order_date,
        due_date=payload.due_date or payload.order_date,
        invoice_date=payload.invoice_date or payload.delivery_date,
        delivery_date=payload.delivery_date,
        external_order=payload.document.order_no,
        discount_percent=0,
        # Inclusive: unit_price below is the incl price Evolution charges
        # (qty x incl exactly): our price, or a supervisor's price.
        tax_mode="Inclusive",
        description=((payload.description or "").strip() or "Sales Order")[:40],
        lines=[
            schemas.SalesOrderLineInput(
                stock_code=l.stock_code,
                description=(l.stock_description or None) and l.stock_description[:100],
                warehouse_code=l.warehouse_code,
                quantity=l.qty,
                unit_price=l.unit_incl,
                tax_type_id=l.tax_type_id,
                discount_percent=0,
                # Recorded only when the line charges OUR scheduled price
                # (not the PO's or a supervisor's).
                scheduled_change_id=(
                    l.scheduled_change_id
                    if l.scheduled_change_id and l.unit_incl is not None
                    and l.evo_unit_incl is not None
                    and abs(l.unit_incl - l.evo_unit_incl) < 1e-6
                    else None
                ),
            )
            for l in result.lines
            if not l.excluded   # crates: not charged
        ],
        # Its own channel on Order Channels (not "Imported" PDFs, nor the
        # current provider's EDI).
        source="SHOPRITE_EDI" if result.document.format_name == EDI_FORMAT else "ORDER_IMPORT",
    )
    logger.info(
        "order-import create: customer=%s po=%s lines=%d incl=%.2f review=%s by %s",
        customer["account"], payload.document.order_no, len(order.lines),
        result.totals.order_incl, payload.review_id, username,
    )
    # Normal create path: corporate / credit / terms checks, Evolution SDK
    # save, audit row (cSourceApp = ORDER_IMPORT) and PLACED contact-log row.
    created = place_order(order, db=db, username=username, app_version=app_version)

    # Bookkeeping after the order exists in Evolution: never fail the request.
    log_price_decisions(db, result, customer, created.order_no, username)
    try:
        store.link_document(db, payload.document.document_id, customer["account"],
                            created.order_no)
        if review:
            store.close_review(db, review.id, "CREATED", username,
                               order_num=created.order_no, note=_pack_decision_note(result))
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("order-import: post-create bookkeeping failed for %s", created.order_no)
    return created


def _pack_decision_note(result) -> Optional[str]:
    """What the supervisor decided on lines that rounded down to 0 crates,
    and lines removed for their price, kept on the review (cReviewNote) as
    the record of it."""
    parts = []
    for l in result.lines:
        if l.pack_decision == "ONE_CRATE":
            parts.append(f"Line {l.line_no} {l.stock_code}: rounded up to one crate "
                         f"({l.qty:g} units, PO {l.qty_before_pack:g})")
        elif l.pack_decision == "OFF_PACK":
            parts.append(f"Line {l.line_no} {l.stock_code}: off-pack ({l.qty:g} units)")
        if l.removed:
            parts.append(
                f"Line {l.line_no} {l.stock_code}: removed for its price "
                f"(PO {l.doc_unit_incl:.2f}, ours {(l.evo_unit_incl or 0):.2f}, "
                f"{l.qty:g} units, R{l.doc_line_incl:.2f})"
            )
    return "; ".join(parts) or None


# ---------------------------------------------------------------------------
# Reviews: imports whose prices need a supervisor
# ---------------------------------------------------------------------------

@router.post("/reviews", response_model=ImportReviewSummary, status_code=201)
def submit_review(
    payload: ImportReviewSubmit,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    # Re-checked as an agent: price overrides never count towards a
    # submission. The pack choices do, and are stored with the document so
    # the supervisor opens the review with them.
    payload.price_overrides = {}
    payload.removed_lines = []      # a supervisor's decision, like prices
    payload.document.pack_decisions = {
        **(payload.document.pack_decisions or {}), **(payload.pack_decisions or {})
    }
    payload.pack_decisions = {}
    customer, result = _validate(db, payload, username, frozenset(), access_rights=rights)
    if not result.can_submit_review:
        raise HTTPException(
            400,
            "Only orders whose sole problems are PO prices that differ from ours "
            "can be submitted for review. Fix the other items first.",
        )
    if result.pending_reviews:
        raise HTTPException(
            409, f"PO {payload.document.order_no} is already waiting for review "
                 f"(#{result.pending_reviews[0]}).",
        )
    review_id = store.create_review(
        db, result, payload.document, payload.order_date, payload.description,
        payload.note, username,
    )
    try:
        store.link_document(db, payload.document.document_id, customer["account"])
    except Exception:  # noqa: BLE001
        db.rollback()
    logger.info(
        "order-import review submitted: #%d customer=%s po=%s by %s",
        review_id, customer["account"], payload.document.order_no, username,
    )
    return store.get_review(db, review_id)


@router.get("/reviews", response_model=List[ImportReviewSummary])
def list_reviews(
    status: Optional[str] = "PENDING",
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """Supervisors see every review; agents see the ones they submitted."""
    status = (status or "").upper() or None
    if status and status not in ("PENDING", "CREATED", "REJECTED"):
        raise HTTPException(400, "Unknown status")
    return store.list_reviews(
        db, status, None if _is_supervisor(rights) else username,
        include_edi=EDI_RIGHT in rights,
    )


class ReviewHistory(BaseModel):
    reviews: List[ImportReviewSummary]
    groups: dict = {}          # account -> corporate group
    more: bool = False         # hit the limit: narrow the search
    total: int = 0             # every match
    limit: int = 200


@router.get("/reviews/history", response_model=ReviewHistory)
def review_history(
    date_from: date,
    date_to: date,
    q: str = "",
    status: str = "ALL",
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """Decided reviews (created / rejected), searched on purpose (2026-12-14):
    the Price Review landing shows only those still waiting. By the date
    they were decided. Supervisors see all; agents their own. Declared
    before /reviews/{review_id} so the path isn't read as an id."""
    status = (status or "ALL").upper()
    if status not in ("ALL", "CREATED", "REJECTED"):
        raise HTTPException(400, "Unknown status")
    if date_to < date_from:
        raise HTTPException(400, "The To date is before the From date.")
    if (date_to - date_from).days > 400:
        raise HTTPException(400, "Search at most 400 days at a time.")
    reviews, total = store.search_reviews(
        db, date_from, date_to, None if status == "ALL" else status, q,
        None if _is_supervisor(rights) else username, include_edi=EDI_RIGHT in rights)
    groups = {a: g for a, (_, g) in store.customer_groups(db, [r.customer_account for r in reviews]).items()}
    return ReviewHistory(reviews=reviews, groups=groups, more=total > len(reviews), total=total,
                         limit=len(reviews) if total > len(reviews) else 200)


@router.get("/reviews/pending-count")
def pending_review_count(
    db: Session = Depends(get_db),
    rights: frozenset = Depends(get_current_rights),
):
    """Badge count for supervisors / admins; agents always get 0 (no query).
    Declared before /reviews/{review_id} so the path isn't read as an id."""
    return {"pending": store.count_pending_reviews(db, include_edi=EDI_RIGHT in rights)
            if _is_supervisor(rights) else 0}


@router.get("/reviews/{review_id}", response_model=ImportReviewDetail)
def get_review(
    review_id: int,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    review = store.get_review(db, review_id)
    if not review or (
        not _is_supervisor(rights)
        and review.submitted_by.lower() != (username or "").lower()
    ) or (
        # An EDI order's review: only with the EDI Orders right.
        review.document.format_name == EDI_FORMAT and EDI_RIGHT not in rights
    ):
        raise HTTPException(404, "Review not found")
    return review


@router.post("/reviews/{review_id}/reject", response_model=ImportReviewSummary)
def reject_review(
    review_id: int,
    payload: ImportReviewReject,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    if not _is_supervisor(rights):
        raise HTTPException(403, "Only a supervisor can reject a review.")
    if not (payload.note or "").strip():
        raise HTTPException(400, "Give a reason for rejecting the order.")
    existing = store.get_review(db, review_id)
    if not existing:
        raise HTTPException(404, "Review not found")
    if existing.document.format_name == EDI_FORMAT:
        _require_edi_right(rights)
    if not store.close_review(db, review_id, "REJECTED", username, note=payload.note):
        raise HTTPException(409, "This review is no longer pending.")
    return store.get_review(db, review_id)
