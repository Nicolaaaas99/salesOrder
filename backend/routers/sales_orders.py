import logging
from datetime import date, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

import schemas
from auth import get_current_user, load_rights, require_right, resolve_role
from routers.auth import _default_warehouse_for
from services.dc_warehouse import can_choose_own_warehouse, check_customer_dc, check_order_line_warehouses
from database import get_db
from routers.lookups import (
    corporate_groups,
    CUSTOMER_CREDIT_SQL,
    _build_customer_detail,
    is_corporate_customer,
)
from services.audit import write_order_audit
from services.contact_log import write_contact_log
from services.drafts import delete_after_order
from services.price_lists import record_scheduled_price_use
from services.forecasting.suggestions import record_order_decisions
from services.sales_order_service import create_sales_order, update_sales_order
from services import short_cache
from services.order_import import store as import_store


def _app_version(
    x_app_version: Optional[str] = Header(None, alias="X-App-Version"),
) -> Optional[str]:
    """Dependency — pulls the SPA's baked build version off the request so
    we can stamp it onto every audit row. Lets us tell which client build
    placed an order after a reload-mismatch is reported."""
    return (x_app_version or "").strip()[:32] or None

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/sales-orders",
    tags=["sales-orders"],
    dependencies=[Depends(get_current_user)],
)


DOC_STATE_LABELS = {
    0: "Unknown",
    1: "Unprocessed",
    2: "Quote",
    3: "Partial Processed",
    4: "Archived",
    5: "Template",
    6: "Contract Template",
    7: "Cancelled",
}


def _resolve_agent_id(db: Session, username: str) -> Optional[int]:
    """Look up the Evolution agent's idAgents from the username on the token
    so cancel / delivery-date updates can stamp iINVNUMAgentID on InvNum.
    Returns None if the user isn't registered as an active agent (we still
    perform the update — the audit column just stays untouched)."""
    row = db.execute(
        text("SELECT idAgents FROM dbo._rtblAgents WHERE cAgentName = :name AND bAgentActive = 1"),
        {"name": (username or "").strip()},
    ).mappings().first()
    return int(row["idAgents"]) if row and row["idAgents"] is not None else None


def _to_date(v) -> Optional[date]:
    if v is None:
        return None
    if isinstance(v, date):
        return v
    try:
        return v.date()
    except AttributeError:
        return None


def _fmt_money(v: float) -> str:
    return f"{v:,.2f}"


def _enforce_ext_order_requirement(db: Session, payload: schemas.SalesOrderCreate) -> None:
    """Defensive backend check mirroring Evolution's OrdersDf.bForceExtOrderNum.
    The frontend disables the save button when the setting is on and the field
    is blank, but if a stale client bypasses it we still want a clean 400."""
    try:
        row = db.execute(
            text("SELECT ForceExtOrderNum FROM [SOAssistant].dbo._vw_SOSalesOrderConfig")
        ).mappings().first()
    except Exception as e:
        # View missing: fail-open so orders aren't blocked by infra, but say so.
        logging.getLogger(__name__).warning(
            "ForceExtOrderNum check skipped (_vw_SOSalesOrderConfig unreadable): %s", e)
        return
    if not row or not row["ForceExtOrderNum"]:
        return
    if not (payload.external_order or "").strip():
        raise HTTPException(400, "External Order Number is required by the Evolution configuration.")


def _compute_order_incl_total(payload: schemas.SalesOrderCreate, db: Session) -> float:
    unique_tax_ids = {int(l.tax_type_id) for l in payload.lines if l.tax_type_id is not None}
    rates: dict[int, float] = {}
    if unique_tax_ids:
        id_list = ",".join(str(i) for i in unique_tax_ids)
        rows = db.execute(
            text(f"SELECT idTaxRate AS id, TaxRate AS rate FROM TaxRate WHERE idTaxRate IN ({id_list})")
        ).mappings().all()
        rates = {int(r["id"]): float(r["rate"] or 0) for r in rows}

    inclusive_mode = (payload.tax_mode or "Exclusive").strip().lower() == "inclusive"
    total_excl = 0.0
    total_tax = 0.0

    for line in payload.lines:
        rate = rates.get(line.tax_type_id, 0.0) if line.tax_type_id is not None else 0.0
        gross = line.quantity * line.unit_price
        disc_factor = 1 - (line.discount_percent or 0) / 100
        if inclusive_mode:
            incl = gross * disc_factor
            excl = incl / (1 + rate / 100) if rate else incl
            tax = incl - excl
        else:
            excl = gross * disc_factor
            tax = excl * (rate / 100)
        total_excl += excl
        total_tax += tax

    doc_disc_factor = 1 - (payload.discount_percent or 0) / 100
    return (total_excl + total_tax) * doc_disc_factor


# Which right places an order from each screen (payload.source).
_CREATE_RIGHTS = {
    "ORDER_ASSISTANT": ("orders.assistant",),
    "SALES_ORDER_ENTRY": ("orders.entry",),
    "ORDER_IMPORT": ("orders.import", "pricereview.approve"),
    "SHOPRITE_EDI": ("orders.edi",),
}
# Editing / cancelling / rescheduling an order: either order screen.
_EDIT = Depends(require_right("orders.assistant", "orders.entry"))


@router.post("", response_model=schemas.SalesOrderCreateResponse, status_code=201)
def place_order(
    payload: schemas.SalesOrderCreate,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    app_version: Optional[str] = Depends(_app_version),
):
    if not payload.lines:
        raise HTTPException(400, "At least one line is required")

    _enforce_ext_order_requirement(db, payload)

    # Access + which warehouse the lines may come from depend on who is
    # capturing (auth.RIGHTS, services/dc_warehouse.py). Resolved here, not
    # as a dependency, because Order Import / Price Review call place_order
    # directly.
    rights = load_rights(db, username, resolve_role(db, username))
    need = _CREATE_RIGHTS.get(payload.source or "", ("orders.assistant", "orders.entry"))
    if not any(r in rights for r in need):
        raise HTTPException(403, "You don't have access to place orders here. Ask an admin on Users & Roles.")
    check_order_line_warehouses(
        db,
        can_choose_own_warehouse(rights),
        _default_warehouse_for(db, username),
        (l.warehouse_code for l in payload.lines),
    )
    # ...and they must come from the customer's own DC (customer card).
    check_customer_dc(db, payload.customer_account, (l.warehouse_code for l in payload.lines))

    row = db.execute(text(CUSTOMER_CREDIT_SQL), {"account": payload.customer_account}).mappings().first()
    if not row:
        raise HTTPException(404, f"Customer '{payload.customer_account}' not found")

    customer = _build_customer_detail(row)

    # Sales Order Entry (and Order Import, which lives inside it) is limited
    # to corporate customers (the picker only offers those); re-check here so
    # a stale or hand-crafted request can't bypass it. Only on CREATE —
    # editing an existing order is unaffected.
    if payload.source in ("SALES_ORDER_ENTRY", "ORDER_IMPORT", "SHOPRITE_EDI") and not is_corporate_customer(
        db, payload.customer_account
    ):
        raise HTTPException(
            400,
            f"{customer.name} is not a corporate customer "
            f"({', '.join(corporate_groups(db))}). Use the Order Assistant "
            f"to place orders for this customer.",
        )

    # Only hard-block when the customer is flagged with CheckTerms = 1. For
    # CheckTerms = 0 customers the UI still shows the OVER LIMIT / OVER TERMS
    # badges so the rep sees the warning, but we let the order through.
    if customer.check_terms:
        if customer.over_terms:
            term_desc = f"{customer.terms_days} days" if customer.terms_days > 0 else "current period"
            raise HTTPException(
                400,
                f"{customer.name} is over their payment terms "
                f"({term_desc}) with {_fmt_money(customer.overdue_amount)} in overdue invoices. "
                f"Sales order cannot be created.",
            )

        if customer.credit_limit > 0:
            order_total = _compute_order_incl_total(payload, db)
            breakdown = (
                f"Outstanding invoices: {_fmt_money(customer.total_outstanding)}. "
                f"Existing sales orders: {_fmt_money(customer.total_ordered)}. "
                f"Credit limit: {_fmt_money(customer.credit_limit)}."
            )
            if customer.over_credit_limit:
                raise HTTPException(
                    400,
                    f"{customer.name} is already over their credit limit "
                    f"by {_fmt_money(-customer.available_credit)}. {breakdown} "
                    f"Sales order cannot be created.",
                )
            if order_total > customer.available_credit:
                raise HTTPException(
                    400,
                    f"This order ({_fmt_money(order_total)}) would push {customer.name} "
                    f"over their credit limit. Available credit: {_fmt_money(customer.available_credit)}. "
                    f"{breakdown}",
                )

    try:
        result = create_sales_order(payload, agent_username=username)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"Failed to create sales order: {e}")

    source_app = payload.source or "UNKNOWN"
    write_order_audit(
        db, result.order_no, "CREATE", username, app_version,
        customer_account=payload.customer_account,
        source_app=source_app,
    )
    # A placed order also counts as a PLACED outcome in the contact log so the
    # customer's dropdown dot turns green. Route comes from the customer master
    # — we resolve it here rather than trusting the client payload. No DB
    # prefix: the backend connects directly to the Evolution company DB.
    route_row = db.execute(
        text("SELECT ulARRoute FROM dbo.Client WHERE Account = :account"),
        {"account": payload.customer_account},
    ).mappings().first()
    # Look up the InvNum.AutoIndex for the row we just created so we can
    # stamp it onto the contact-log row. Gives downstream reports a direct
    # FK into the order rather than having to re-join on OrderNum (which
    # Evolution splits across multiple rows after partial processing).
    # TOP 1 DESC is a safety net — immediately after save there's exactly
    # one DocType=4 row with this OrderNum.
    inv_row = db.execute(
        text(
            "SELECT TOP 1 AutoIndex FROM dbo.InvNum "
            "WHERE OrderNum = :order_no AND DocType = 4 "
            "ORDER BY AutoIndex DESC"
        ),
        {"order_no": result.order_no},
    ).mappings().first()
    write_contact_log(
        db,
        customer_account=payload.customer_account,
        route_code=(route_row and route_row["ulARRoute"]) or None,
        outcome="PLACED",
        username=username,
        source_app=source_app,
        app_version=app_version,
        order_no=result.order_no,
        inv_num_auto_index=(inv_row and int(inv_row["AutoIndex"])) or None,
        # The order's own delivery date — gives the Deliveries report a
        # correct dDeliveryDate for the PLACED row without having to
        # backfill from InvNum later.
        delivery_date=payload.delivery_date,
        swallow_db_errors=True,
    )
    short_cache.invalidate("orders_today")
    # Phase 4: stamp the rep's decision on every suggestion the Order
    # Assistant showed (ACCEPTED / MODIFIED / REJECTED + MANUAL_ADD rows).
    # Best-effort — logs and returns None on failure, never fails the order.
    if payload.suggestion_ids is not None:
        record_order_decisions(
            db,
            suggestion_ids=payload.suggestion_ids,
            customer=payload.customer_account,
            username=username,
            order_no=result.order_no,
            delivery_date=payload.delivery_date,
            lines=[(l.stock_code, l.quantity) for l in payload.lines],
        )
    # The order finishes its draft (best-effort).
    delete_after_order(db, payload.draft_id, username)
    # Lines charged a scheduled price Evolution doesn't have yet (best-effort).
    record_scheduled_price_use(
        db, result.order_no, payload.customer_account, payload.delivery_date,
        username, payload.lines,
    )
    return result


SEARCH_SQL = """
    SELECT TOP (:limit)
        inv.OrderNum           AS order_no,
        inv.DocState           AS doc_state,
        MAX(inv.ExtOrderNum)   AS external_order,
        MAX(inv.Description)   AS description,
        MAX(inv.InvDate)       AS invoice_date,
        MAX(inv.OrderDate)     AS order_date,
        MAX(inv.DeliveryDate)  AS delivery_date,
        -- Archived: the invoiced total, as Evolution's list shows it
        -- (2026-12-14: 01.HOFSO894318 invoiced R9 630,43 of R10 141,95
        -- ordered); other states: the order total.
        MAX(CASE WHEN inv.DocState = 4 THEN inv.InvTotIncl ELSE inv.OrdTotIncl END) AS total_incl,
        MAX(c.Account)         AS customer_account,
        MAX(c.Name)            AS customer_name
    FROM InvNum inv
    LEFT JOIN Client c ON c.DCLink = inv.AccountID
    WHERE inv.DocType = 4
      AND inv.DocState IN :states
      AND ISNULL(inv.OrderNum, '') <> ''
      AND (:account IS NULL OR c.Account LIKE :account OR c.Name LIKE :account)
      AND (:order_no IS NULL OR inv.OrderNum LIKE :order_no)
      AND (:ext_order IS NULL OR inv.ExtOrderNum LIKE :ext_order)
      AND (:description IS NULL OR inv.Description LIKE :description)
      AND (:date_from IS NULL OR inv.OrderDate >= :date_from)
      AND (:date_to_excl IS NULL OR inv.OrderDate < :date_to_excl)
    GROUP BY inv.OrderNum, inv.DocState
    ORDER BY inv.OrderNum DESC
"""


# Default ("All" in the Open dialog): the real sales-order states —
# Unprocessed, Partially Processed, Archived and (2026-12-14) Cancelled, as
# Evolution's own "All" shows them; a cancelled order was invisible here, so
# it looked deleted. Quotes / templates stay out.
DEFAULT_SEARCH_STATES = (1, 3, 4, 7)
# Read-only (View, or Load as Template): partly processed, archived and
# cancelled. Only Unprocessed orders can be edited (update_order refuses
# the rest), so a partly processed copy no longer opens as if editable
# (2026-12-14).
READ_ONLY_STATES = (3, 4, 7)


@router.get("", response_model=List[schemas.SalesOrderSearchResult])
def search_sales_orders(
    account: Optional[str] = Query(None),
    order_no: Optional[str] = Query(None),
    ext_order: Optional[str] = Query(None),
    description: Optional[str] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    states: Optional[List[int]] = Query(None),
    limit: int = Query(200, le=500),
    db: Session = Depends(get_db),
):
    def like(v: Optional[str]) -> Optional[str]:
        v = (v or "").strip()
        return f"%{v}%" if v else None

    chosen_states = tuple(states) if states else DEFAULT_SEARCH_STATES

    stmt = text(SEARCH_SQL).bindparams(bindparam("states", expanding=True))
    rows = db.execute(
        stmt,
        {
            "account": like(account),
            "order_no": like(order_no),
            "ext_order": like(ext_order),
            "description": like(description),
            "date_from": date_from,
            "date_to_excl": date_to + timedelta(days=1) if date_to else None,
            "states": chosen_states,
            "limit": limit,
        },
    ).mappings().all()

    return [
        schemas.SalesOrderSearchResult(
            order_no=r["order_no"] or "",
            external_order=r["external_order"] or "",
            description=r["description"] or "",
            invoice_date=_to_date(r["invoice_date"]),
            order_date=_to_date(r["order_date"]),
            delivery_date=_to_date(r["delivery_date"]),
            customer_account=r["customer_account"] or "",
            customer_name=r["customer_name"] or "",
            doc_state=int(r["doc_state"] or 0),
            doc_state_label=DOC_STATE_LABELS.get(int(r["doc_state"] or 0), "Unknown"),
            total_incl=float(r["total_incl"] or 0),
            is_archived=int(r["doc_state"] or 0) in READ_ONLY_STATES,
        )
        for r in rows
    ]


def _by_date_column(by: str) -> str:
    """Whitelist mapping so we can safely interpolate the column name into
    SQL without creating an injection vector."""
    return {"order": "OrderDate", "delivery": "DeliveryDate"}[by]


@router.get("/by-order-date", response_model=List[schemas.SalesOrderSearchResult])
def list_orders_by_order_date(
    account: str = Query(...),
    on_date: Optional[date] = Query(None, alias="date"),
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    by: str = Query("order", pattern="^(order|delivery)$"),
    db: Session = Depends(get_db),
):
    """Sales orders for one customer where the chosen date column falls in
    the given range (inclusive). Pass `from=&to=` for a range or `date=`
    for a single day; one of the two forms is required.
    `by=order` (default) uses OrderDate; the Deliveries report passes
    `by=delivery` to use DeliveryDate."""
    if from_date is not None and to_date is not None:
        frm, to = (from_date, to_date) if from_date <= to_date else (to_date, from_date)
    elif on_date is not None:
        frm, to = on_date, on_date
    else:
        raise HTTPException(400, "must provide either `date` or `from`+`to`")

    date_col = _by_date_column(by)
    # Dedupe to one row per OrderNum: Evolution splits a partially-processed
    # order into multiple InvNum rows (one per fulfilment slice) sharing the
    # same OrderNum. We rank DocState so the "most open" slice wins —
    # Unprocessed (1) over Partial (3) over Archived (4) — tiebreak by
    # AutoIndex DESC so the newest split takes precedence. OrdTotIncl is
    # the full-order total and is identical across the slices, so the
    # picked row's total matches what the user placed.
    sql = f"""
        WITH ranked AS (
            SELECT
                inv.*,
                ROW_NUMBER() OVER (
                    PARTITION BY inv.OrderNum
                    ORDER BY
                        CASE inv.DocState
                            WHEN 1 THEN 1
                            WHEN 3 THEN 2
                            WHEN 4 THEN 3
                            ELSE 4
                        END,
                        inv.AutoIndex DESC
                ) AS rn
            FROM InvNum inv
            WHERE inv.DocType = 4
              AND inv.DocState IN (1, 3, 4)
              AND ISNULL(inv.OrderNum, '') <> ''
              AND inv.{date_col} >= :from_date
              AND inv.{date_col} <  :to_exclusive
        )
        SELECT
            inv.OrderNum      AS order_no,
            inv.ExtOrderNum   AS external_order,
            inv.Description   AS description,
            inv.InvDate       AS invoice_date,
            inv.OrderDate     AS order_date,
            inv.DeliveryDate  AS delivery_date,
            inv.DocState      AS doc_state,
            inv.OrdTotIncl    AS total_incl,
            c.Account         AS customer_account,
            c.Name            AS customer_name
        FROM ranked inv
        LEFT JOIN Client c ON c.DCLink = inv.AccountID
        WHERE inv.rn = 1
          AND c.Account = :account
        ORDER BY inv.OrderNum DESC
    """
    rows = db.execute(
        text(sql),
        {"account": account.strip(), "from_date": frm, "to_exclusive": to + timedelta(days=1)},
    ).mappings().all()

    return [
        schemas.SalesOrderSearchResult(
            order_no=r["order_no"] or "",
            external_order=r["external_order"] or "",
            description=r["description"] or "",
            invoice_date=_to_date(r["invoice_date"]),
            order_date=_to_date(r["order_date"]),
            delivery_date=_to_date(r["delivery_date"]),
            customer_account=r["customer_account"] or "",
            customer_name=r["customer_name"] or "",
            doc_state=int(r["doc_state"] or 0),
            doc_state_label=DOC_STATE_LABELS.get(int(r["doc_state"] or 0), "Unknown"),
            total_incl=float(r["total_incl"] or 0),
            is_archived=int(r["doc_state"] or 0) in READ_ONLY_STATES,
        )
        for r in rows
    ]


# TOP 1 + ORDER BY: a split order has several InvNum rows sharing the
# OrderNum (original archived + remainder copy). Without an ORDER BY SQL
# Server returns whichever it likes, so loading the same order could pick
# a different slice each time. Prefer the most open slice (Unprocessed >
# Partial > Archived), newest first — same rule as /by-order-date.
# :state (optional) puts the copy the user actually picked first: the Open
# dialog lists the archived copy and the partial copy as separate rows, and
# "Load as Template" on the archived one used to open the partial copy for
# EDITING, with its old prices (2026-12-02).
DETAIL_HEADER_SQL = """
    SELECT TOP 1
        inv.AutoIndex     AS auto_index,
        inv.OrderNum      AS order_no,
        inv.Description   AS description,
        inv.ExtOrderNum   AS external_order,
        inv.InvDate       AS invoice_date,
        inv.OrderDate     AS order_date,
        inv.DueDate       AS due_date,
        inv.DeliveryDate  AS delivery_date,
        inv.TaxInclusive  AS tax_inclusive,
        inv.DocState      AS doc_state,
        inv.InvDisc       AS discount_percent,
        inv.ProjectID     AS project_id,
        c.Account         AS customer_account,
        c.Name            AS customer_name,
        p.ProjectCode     AS default_project_code
    FROM InvNum inv
    LEFT JOIN Client c ON c.DCLink = inv.AccountID
    LEFT JOIN Project p ON p.ProjectLink = inv.ProjectID
    WHERE inv.OrderNum = :order_no AND inv.DocType = 4
    ORDER BY CASE WHEN inv.DocState = :state THEN 0 ELSE 1 END,
             CASE inv.DocState WHEN 1 THEN 1 WHEN 3 THEN 2 WHEN 4 THEN 3 ELSE 4 END,
             inv.AutoIndex DESC
"""


DETAIL_LINES_SQL = """
    SELECT
        il.iStockCodeID            AS stock_id,
        il.iWarehouseID            AS warehouse_id,
        il.iLineProjectID          AS project_id,
        il.iTaxTypeID              AS tax_type_id,
        il.cDescription            AS description,
        il.fQuantity               AS quantity,
        il.fUnitPriceExcl          AS unit_price_excl,
        il.fUnitPriceIncl          AS unit_price_incl,
        il.fQuantityLineTotExcl    AS line_total_excl,
        il.fQuantityLineTaxAmount  AS line_total_tax,
        il.fQuantityLineTotIncl    AS line_total_incl,
        il.fLineDiscount           AS discount_percent,
        si.Code                    AS stock_code,
        si.Description_1           AS item_description,
        ISNULL(si.ulIIPerCrate, 1) AS pack_size,
        w.Code                     AS warehouse_code,
        p.ProjectCode              AS project_code
    FROM _btblInvoiceLines il
    LEFT JOIN StkItem si ON si.StockLink = il.iStockCodeID
    LEFT JOIN WhseMst w ON w.WhseLink = il.iWarehouseID
    LEFT JOIN Project p ON p.ProjectLink = il.iLineProjectID
    WHERE il.iInvoiceID = :auto_index
    ORDER BY il.idInvoiceLines
"""


def _load_sales_order(
    order_no: str, db: Session, state: Optional[int] = None
) -> schemas.SalesOrderDetail:
    header = db.execute(
        text(DETAIL_HEADER_SQL), {"order_no": order_no, "state": state}
    ).mappings().first()
    if not header:
        raise HTTPException(404, f"Sales order '{order_no}' not found")

    inclusive = bool(header["tax_inclusive"])
    tax_mode = "Inclusive" if inclusive else "Exclusive"
    doc_state = int(header["doc_state"] or 0)

    line_rows = db.execute(
        text(DETAIL_LINES_SQL), {"auto_index": header["auto_index"]}
    ).mappings().all()

    logger.info(
        "load_sales_order: order_no=%s auto_index=%s doc_state=%s line_count=%d",
        order_no,
        header["auto_index"],
        doc_state,
        len(line_rows),
    )

    lines = [
        schemas.SalesOrderLineDetail(
            stock_code=r["stock_code"] or "",
            item_description=r["item_description"] or "",
            description=r["description"] or "",
            warehouse_code=r["warehouse_code"] or "",
            quantity=float(r["quantity"] or 0),
            # Always return both prices so the frontend can display the
            # Excl/Incl toggle without re-deriving. `unit_price` is excl
            # (frontend's invariant); `unit_price_incl` is what the Price
            # List / Evolution stored for incl.
            unit_price=float(r["unit_price_excl"] or 0),
            unit_price_incl=float(r["unit_price_incl"] or 0),
            # Line totals as stored by Evolution — avoids rounding drift from
            # multiplying rounded unit prices on the frontend (e.g. 12 * R9.19
            # = R110.28, but Evolution's stored total is R110.26).
            line_total_excl=float(r["line_total_excl"] or 0),
            line_total_tax=float(r["line_total_tax"] or 0),
            line_total_incl=float(r["line_total_incl"] or 0),
            tax_type_id=int(r["tax_type_id"]) if r["tax_type_id"] else None,
            discount_percent=float(r["discount_percent"] or 0),
            project_code=r["project_code"] or "",
            pack_size=int(r["pack_size"] or 1),
        )
        for r in line_rows
    ]

    # Enrich each line with the warehouses that stock item is set up in.
    # Mirrors the /lookups/inventory aggregation so the warehouse dropdown
    # in the loaded order matches the one shown when picking a fresh item.
    codes = list({l.stock_code for l in lines if l.stock_code})
    if codes:
        inv_rows = db.execute(
            text(
                """
                SELECT
                    StockCode,
                    MAX(CAST(IsWhseItem AS int))                               AS is_whse_item,
                    STRING_AGG(WhseCode, ',') WITHIN GROUP (ORDER BY WhseCode) AS warehouse_codes
                FROM [SOAssistant].dbo._vw_SOInventory
                WHERE StockCode IN :codes
                GROUP BY StockCode
                """
            ).bindparams(bindparam("codes", expanding=True)),
            {"codes": codes},
        ).mappings().all()
        inv_by_code = {r["StockCode"]: r for r in inv_rows}
        for line in lines:
            inv = inv_by_code.get(line.stock_code)
            if not inv:
                continue
            line.is_whse_item = bool(inv["is_whse_item"])
            line.warehouse_codes = [
                c for c in (inv["warehouse_codes"] or "").split(",") if c
            ]

    return schemas.SalesOrderDetail(
        order_no=header["order_no"] or order_no,
        customer_account=header["customer_account"] or "",
        customer_name=header["customer_name"] or "",
        order_date=_to_date(header["order_date"]),
        due_date=_to_date(header["due_date"]),
        invoice_date=_to_date(header["invoice_date"]),
        delivery_date=_to_date(header["delivery_date"]),
        external_order=header["external_order"] or "",
        default_project_code=header["default_project_code"] or "",
        discount_percent=float(header["discount_percent"] or 0),
        tax_mode=tax_mode,
        description=header["description"] or "",
        doc_state=doc_state,
        doc_state_label=DOC_STATE_LABELS.get(doc_state, "Unknown"),
        # Read-only: archived and cancelled orders load as a template only.
        is_archived=doc_state in READ_ONLY_STATES,
        source_document_id=import_store.document_for_order(
            db, header["order_no"] or order_no
        ),
        lines=lines,
    )


@router.get("/{order_no}", response_model=schemas.SalesOrderDetail)
def get_sales_order(
    order_no: str,
    state: Optional[int] = Query(None, description="DocState of the copy picked (split orders)"),
    db: Session = Depends(get_db),
):
    return _load_sales_order(order_no, db, state)


@router.put("/{order_no}", response_model=schemas.SalesOrderCreateResponse, dependencies=[_EDIT])
def update_order(
    order_no: str,
    payload: schemas.SalesOrderCreate,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    app_version: Optional[str] = Depends(_app_version),
):
    header = db.execute(
        text(
            "SELECT DocState FROM InvNum WHERE OrderNum = :order_no AND DocType = 4"
        ),
        {"order_no": order_no},
    ).mappings().first()
    if not header:
        raise HTTPException(404, f"Sales order '{order_no}' not found")
    if int(header["DocState"] or 0) != 1:
        raise HTTPException(
            400,
            f"Sales order '{order_no}' has state "
            f"{DOC_STATE_LABELS.get(int(header['DocState'] or 0), 'Unknown')} "
            f"and cannot be edited. Only Unprocessed orders can be updated.",
        )

    if not payload.lines:
        raise HTTPException(400, "At least one line is required")

    _enforce_ext_order_requirement(db, payload)

    try:
        result = update_sales_order(order_no, payload, agent_username=username)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"Failed to update sales order: {e}")

    write_order_audit(
        db, result.order_no, "UPDATE", username, app_version,
        customer_account=payload.customer_account,
        source_app=payload.source or "UNKNOWN",
    )
    short_cache.invalidate("orders_today")
    record_scheduled_price_use(
        db, result.order_no, payload.customer_account, payload.delivery_date,
        username, payload.lines, replace=True,
    )
    return result


@router.patch("/{order_no}/delivery-date", response_model=schemas.SalesOrderDetail, dependencies=[_EDIT])
def update_delivery_date(
    order_no: str,
    payload: schemas.UpdateDeliveryDateRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    app_version: Optional[str] = Depends(_app_version),
):
    """Reschedule an unprocessed order by just moving its delivery date.
    Used by the summary modal when the rep opens an order whose delivery
    date has already passed — full editing is disabled in that case but a
    reschedule is still allowed. Full editing of future orders goes through
    the Sales Order Entry PUT path."""
    header = db.execute(
        text(
            "SELECT DocState FROM InvNum WHERE OrderNum = :order_no AND DocType = 4"
        ),
        {"order_no": order_no},
    ).mappings().first()
    if not header:
        raise HTTPException(404, f"Sales order '{order_no}' not found")
    current_state = int(header["DocState"] or 0)
    if current_state != 1:
        raise HTTPException(
            400,
            f"Sales order '{order_no}' has state "
            f"{DOC_STATE_LABELS.get(current_state, 'Unknown')} "
            f"and cannot be rescheduled. Only Unprocessed orders can be rescheduled.",
        )

    agent_id = _resolve_agent_id(db, username)
    try:
        db.execute(
            text(
                """
                UPDATE InvNum
                SET DeliveryDate   = :new_date,
                    iINVNUMAgentID = COALESCE(:agent_id, iINVNUMAgentID)
                WHERE OrderNum = :order_no
                  AND DocType = 4
                  AND DocState = 1
                """
            ),
            {
                "new_date": payload.delivery_date,
                "order_no": order_no,
                "agent_id": agent_id,
            },
        )
        db.commit()
    except Exception as e:
        db.rollback()
        raise HTTPException(500, f"Failed to reschedule sales order: {e}")

    logger.info(
        "update_delivery_date: order_no=%s new_date=%s by %s",
        order_no,
        payload.delivery_date,
        username,
    )
    write_order_audit(db, order_no, "RESCHEDULE", username, app_version)
    short_cache.invalidate("orders_today")
    return _load_sales_order(order_no, db)


@router.post("/{order_no}/cancel", response_model=schemas.CancelOrderResponse, dependencies=[_EDIT])
def cancel_order(
    order_no: str,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    app_version: Optional[str] = Depends(_app_version),
):
    """Cancel an unprocessed sales order (DocState 1 → 7) and recompute the
    QtyOnSO column on _etblStockQtys so stock-on-order reflects the drop.
    Only Unprocessed orders are cancellable — Partially Processed and later
    states have already created shipments and must be reversed in Evolution."""
    header = db.execute(
        text(
            "SELECT DocState FROM InvNum WHERE OrderNum = :order_no AND DocType = 4"
        ),
        {"order_no": order_no},
    ).mappings().first()
    if not header:
        raise HTTPException(404, f"Sales order '{order_no}' not found")
    current_state = int(header["DocState"] or 0)
    if current_state != 1:
        raise HTTPException(
            400,
            f"Sales order '{order_no}' has state "
            f"{DOC_STATE_LABELS.get(current_state, 'Unknown')} "
            f"and cannot be cancelled. Only Unprocessed orders can be cancelled.",
        )

    agent_id = _resolve_agent_id(db, username)
    try:
        db.execute(
            text(
                """
                UPDATE InvNum
                SET DocState       = 7,
                    iINVNUMAgentID = COALESCE(:agent_id, iINVNUMAgentID)
                WHERE OrderNum = :order_no
                  AND DocType = 4
                  AND DocState = 1
                """
            ),
            {"order_no": order_no, "agent_id": agent_id},
        )

        # Recompute QtyOnSO across all stock/warehouse combos with open SO
        # activity (DocState 1 or 3). Mirrors the SQL script the business
        # supplied — see note in the PR description about the INNER JOIN
        # leaving a combo with no remaining open lines un-reset.
        db.execute(
            text(
                """
                UPDATE QTY
                SET QtyOnSO = SO.SOQty
                FROM _etblStockQtys QTY
                JOIN (
                    SELECT iStockCodeID, iWarehouseID,
                           SUM(fQuantity - fQtyProcessed) AS SOQty
                    FROM _btblInvoiceLines LIN
                    JOIN (
                        SELECT AutoIndex
                        FROM InvNum
                        WHERE DocType = 4
                          AND DocState IN (1, 3)
                    ) NUM ON NUM.AutoIndex = LIN.iInvoiceID
                    GROUP BY iWarehouseID, iStockCodeID
                ) SO ON SO.iStockCodeID = QTY.StockID
                    AND SO.iWarehouseID = QTY.WhseID
                """
            )
        )

        db.commit()
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(500, f"Failed to cancel sales order: {e}")

    logger.info("cancel_order: order_no=%s cancelled by %s", order_no, username)
    write_order_audit(db, order_no, "CANCEL", username, app_version)
    short_cache.invalidate("orders_today")
    return schemas.CancelOrderResponse(
        order_no=order_no,
        doc_state=7,
        doc_state_label=DOC_STATE_LABELS.get(7, "Cancelled"),
    )
