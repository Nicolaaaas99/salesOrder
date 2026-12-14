"""
Order Intake dashboard — ordered / invoiced / lost qty, litres and excl amount per
hour of capture, split by where the order was created (SO Assistant app vs
Evolution) and by who captured it.

Source of truth is [SOAssistant].dbo._fn_SOOrderIntake(@from, @to): one row
per order (originals only — split-order copies are excluded there), keyed on
InvNum_dCreatedDate. See soassistant_setup.sql for the counting rules and
order_intake_checks.sql for the verification queries.

Cost (PERFORMANCE.md): runs on screen open / Refresh / filter change only —
no timers. Range capped at MAX_RANGE_DAYS. The summary is the same answer
for every viewer, so it's cached for CACHE_TTL_SECONDS per range.
"""
import logging
from datetime import date, datetime, timedelta
from io import BytesIO
from typing import List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import text
from sqlalchemy.orm import Session

import schemas
from auth import get_current_user, require_min_role, require_right
from database import get_db
from services import price_lists as pl
from services import short_cache

logger = logging.getLogger(__name__)

# SUPERVISOR + ADMIN only — agents don't see the Order Intake dashboard
# (the hub card is hidden for them too; this is the server-side gate).
router = APIRouter(
    prefix="/analytics/order-intake",
    tags=["analytics"],
    dependencies=[Depends(get_current_user), Depends(require_right("analytics.intake"))],
)

MAX_RANGE_DAYS = 31
CACHE_TTL_SECONDS = 60
CACHE_NS = "order_intake"

# :cats = '|Milk|Juice|' (only lines in those categories) or NULL (every line).
_FN = "[SOAssistant].dbo._fn_SOOrderIntake(:from_date, :to_date, :cats)"

# The Category filter offers the pricing module's categories (item groups).
CATEGORIES = pl.ITEM_GROUPS

_METRICS_SQL = """
    COUNT(*)                AS orders,
    SUM(OrderedQty)         AS ordered_qty,
    SUM(OrderedLitres)      AS ordered_litres,
    SUM(OrderedExclAmnt)    AS ordered_excl,
    SUM(InvoicedQty)        AS invoiced_qty,
    SUM(InvoicedLitres)     AS invoiced_litres,
    SUM(InvoicedExclAmnt)   AS invoiced_excl,
    SUM(LostQty)            AS lost_qty,
    SUM(LostLitres)         AS lost_litres,
    SUM(LostExclAmnt)       AS lost_excl,
    -- Pending: ordered on orders still unprocessed (DocState 1) in Evolution.
    SUM(CASE WHEN DocState = 1 THEN OrderedQty      ELSE 0 END) AS pending_qty,
    SUM(CASE WHEN DocState = 1 THEN OrderedLitres   ELSE 0 END) AS pending_litres,
    SUM(CASE WHEN DocState = 1 THEN OrderedExclAmnt ELSE 0 END) AS pending_excl
"""

SUMMARY_SQL = f"""
    SELECT CreatedDate, CreatedHour, OrderSource, AppScreen, UserName, CorpGroup,
           DistCentre, Route,
           {_METRICS_SQL}
    FROM {_FN}
    GROUP BY CreatedDate, CreatedHour, OrderSource, AppScreen, UserName, CorpGroup,
             DistCentre, Route
    ORDER BY CreatedDate, CreatedHour
"""

ORDERS_SQL = f"""
    SELECT OrderNum, CreatedAt, CreatedHour, OrderSource, AppScreen, UserName,
           CorpGroup, DistCentre, Route, CustomerAccount, CustomerName, DocState,
           OrderedQty, OrderedLitres, OrderedExclAmnt,
           InvoicedQty, InvoicedLitres, InvoicedExclAmnt,
           LostQty, LostLitres, LostExclAmnt
    FROM {_FN}
    WHERE (:hour IS NULL OR CreatedHour = :hour)
      AND (:source IS NULL OR OrderSource = :source)
    ORDER BY CreatedAt
"""


def cats_param(categories: Optional[List[str]]) -> Optional[str]:
    """'|Milk|Juice|' for the function's @cats, or None for every line.
    Only known categories (case-insensitive) — anything else is refused."""
    picked = sorted({c.strip() for c in (categories or []) if c and c.strip()})
    if not picked:
        return None
    known = {c.lower(): c for c in CATEGORIES}
    bad = [c for c in picked if c.lower() not in known]
    if bad:
        raise HTTPException(400, f"Unknown category: {', '.join(bad)}")
    return "|" + "|".join(sorted({known[c.lower()] for c in picked})) + "|"


def resolve_range(from_date: Optional[date], to_date: Optional[date]) -> Tuple[date, date]:
    """Default to today; swap a reversed range; cap the span."""
    frm = from_date or to_date or date.today()
    to = to_date or frm
    if frm > to:
        frm, to = to, frm
    if (to - frm).days + 1 > MAX_RANGE_DAYS:
        raise HTTPException(400, f"Pick a range of at most {MAX_RANGE_DAYS} days.")
    return frm, to


def _f(v) -> float:
    return float(v or 0)


def _metrics(r) -> dict:
    return dict(
        orders=int(r["orders"] or 0),
        ordered_qty=_f(r["ordered_qty"]),
        ordered_litres=_f(r["ordered_litres"]),
        ordered_excl=_f(r["ordered_excl"]),
        invoiced_qty=_f(r["invoiced_qty"]),
        invoiced_litres=_f(r["invoiced_litres"]),
        invoiced_excl=_f(r["invoiced_excl"]),
        lost_qty=_f(r["lost_qty"]),
        lost_litres=_f(r["lost_litres"]),
        lost_excl=_f(r["lost_excl"]),
        pending_qty=_f(r["pending_qty"]),
        pending_litres=_f(r["pending_litres"]),
        pending_excl=_f(r["pending_excl"]),
    )


def _pending(r) -> dict:
    """An order is pending while it is unprocessed (DocState 1): all of it."""
    is_open = int(r["DocState"] or 0) == 1
    return dict(
        pending_qty=_f(r["OrderedQty"]) if is_open else 0.0,
        pending_litres=_f(r["OrderedLitres"]) if is_open else 0.0,
        pending_excl=_f(r["OrderedExclAmnt"]) if is_open else 0.0,
    )


def _fetch_summary(db: Session, frm: date, to: date, cats: Optional[str] = None) -> List[schemas.OrderIntakeRow]:
    rows = db.execute(
        text(SUMMARY_SQL), {"from_date": frm, "to_date": to, "cats": cats}
    ).mappings().all()
    return [
        schemas.OrderIntakeRow(
            date=r["CreatedDate"],
            hour=int(r["CreatedHour"]),
            source=r["OrderSource"],
            app_screen=r["AppScreen"],
            user=(r["UserName"] or "SDK").strip(),
            corp_group=r["CorpGroup"],
            dist_centre=r["DistCentre"],
            route=r["Route"],
            **_metrics(r),
        )
        for r in rows
    ]


@router.get("", response_model=schemas.OrderIntakeSummary)
def order_intake_summary(
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    category: List[str] = Query([]),
    db: Session = Depends(get_db),
):
    """Rows grouped by (date, hour, source, app screen, user, corp group, DC,
    route), for the ticked categories (none = every line).
    A few hundred rows at most — the frontend pivots and filters them."""
    frm, to = resolve_range(from_date, to_date)
    cats = cats_param(category)
    rows = short_cache.get_or_compute(
        CACHE_NS, (frm, to, cats), CACHE_TTL_SECONDS,
        lambda: _fetch_summary(db, frm, to, cats),
    )
    return schemas.OrderIntakeSummary(from_date=frm, to_date=to, rows=rows, categories=list(CATEGORIES))


def _fetch_orders(
    db: Session, frm: date, to: date,
    hour: Optional[int] = None, source: Optional[str] = None, cats: Optional[str] = None,
):
    return db.execute(
        text(ORDERS_SQL),
        {"from_date": frm, "to_date": to, "hour": hour, "source": source or None, "cats": cats},
    ).mappings().all()


def _picked(values: List[str]) -> set:
    """The ticked values of a multi-pick filter ('' ignored); empty = all."""
    return {v for v in values if v}


@router.get("/orders", response_model=List[schemas.OrderIntakeOrder])
def order_intake_orders(
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    hour: Optional[int] = Query(None, ge=0, le=23),
    source: Optional[str] = Query(None),
    # Multi-pick filters (2026-12-12): repeat the key for each ticked value.
    user: List[str] = Query([]),
    corp_group: List[str] = Query([]),
    dist_centre: List[str] = Query([]),
    route: List[str] = Query([]),
    category: List[str] = Query([]),
    db: Session = Depends(get_db),
):
    """The individual orders behind one chart bar / table cell. Hour, source
    and category narrow the query; the other filters are applied to its rows
    (one day to a month of orders, on a click only)."""
    frm, to = resolve_range(from_date, to_date)
    users, groups, dcs, routes = _picked(user), _picked(corp_group), _picked(dist_centre), _picked(route)
    rows = [
        r for r in _fetch_orders(db, frm, to, hour, source, cats_param(category))
        if (not users or (r["UserName"] or "SDK").strip() in users)
        and (not groups or r["CorpGroup"] in groups)
        and (not dcs or r["DistCentre"] in dcs)
        and (not routes or r["Route"] in routes)
    ]
    return [
        schemas.OrderIntakeOrder(
            order_no=r["OrderNum"] or "",
            created_at=r["CreatedAt"],
            hour=int(r["CreatedHour"]),
            source=r["OrderSource"],
            app_screen=r["AppScreen"],
            user=(r["UserName"] or "SDK").strip(),
            corp_group=r["CorpGroup"],
            dist_centre=r["DistCentre"],
            route=r["Route"],
            customer_account=r["CustomerAccount"] or "",
            customer_name=(r["CustomerName"] or "").strip(),
            doc_state=int(r["DocState"] or 0),
            ordered_qty=_f(r["OrderedQty"]),
            ordered_litres=_f(r["OrderedLitres"]),
            ordered_excl=_f(r["OrderedExclAmnt"]),
            invoiced_qty=_f(r["InvoicedQty"]),
            invoiced_litres=_f(r["InvoicedLitres"]),
            invoiced_excl=_f(r["InvoicedExclAmnt"]),
            lost_qty=_f(r["LostQty"]),
            lost_litres=_f(r["LostLitres"]),
            lost_excl=_f(r["LostExclAmnt"]),
            **_pending(r),
        )
        for r in rows
    ]


# Export (2026-12-12): one row per order AND category, so the category can be
# a column. The orders come from the function (all lines); their DC lines are
# then summed per category with the function's rules: the same DC warehouses
# (keep in step with @dcs in _fn_SOOrderIntake) and Lost on archived orders
# only, never below 0 per line. An order's category rows add up to the order.
# Category = the item group; items without one show 'No category'.
EXPORT_SQL = f"""
SET NOCOUNT ON;
IF OBJECT_ID('tempdb..#intake') IS NOT NULL DROP TABLE #intake;
SELECT * INTO #intake FROM {_FN};
SELECT F.CreatedAt, F.CreatedHour, F.OrderNum, F.OrderSource, F.AppScreen, F.UserName,
       F.DistCentre, F.Route, F.CorpGroup, F.CustomerAccount, F.CustomerName, F.DocState,
       C.Category, C.OrderedQty, C.OrderedLitres, C.OrderedExclAmnt,
       C.InvoicedQty, C.InvoicedLitres, C.InvoicedExclAmnt,
       C.LostQty, C.LostLitres, C.LostExclAmnt
FROM #intake F
JOIN (
    SELECT LIN.iInvoiceID AS AutoIndex,
           ISNULL(G.StGroup COLLATE DATABASE_DEFAULT, 'No category') AS Category,
           SUM(LIN.fQuantity) AS OrderedQty,
           SUM(STK.ulIISize * LIN.fQuantity) AS OrderedLitres,
           SUM(LIN.fQuantityLineTotExcl) AS OrderedExclAmnt,
           SUM(LIN.fQtyProcessed) AS InvoicedQty,
           SUM(STK.ulIISize * LIN.fQtyProcessed) AS InvoicedLitres,
           SUM(LIN.fQtyProcessedLineTotExcl) AS InvoicedExclAmnt,
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantity > LIN.fQtyProcessed
                    THEN LIN.fQuantity - LIN.fQtyProcessed ELSE 0 END) AS LostQty,
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantity > LIN.fQtyProcessed
                    THEN STK.ulIISize * (LIN.fQuantity - LIN.fQtyProcessed) ELSE 0 END) AS LostLitres,
           SUM(CASE WHEN O.DocState = 4 AND LIN.fQuantityLineTotExcl > LIN.fQtyProcessedLineTotExcl
                    THEN LIN.fQuantityLineTotExcl - LIN.fQtyProcessedLineTotExcl ELSE 0 END) AS LostExclAmnt
    FROM #intake O
    JOIN [BA_00_LPD_CON].dbo._btblInvoiceLines LIN ON LIN.iInvoiceID = O.AutoIndex
    JOIN [BA_00_LPD_CON].dbo.StkItem STK ON STK.StockLink = LIN.iStockCodeID
    OUTER APPLY (
        SELECT TOP 1 GRP.StGroup
        FROM [BA_00_LPD_CON].dbo._etblStockDetails DET
        JOIN [BA_00_LPD_CON].dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
        WHERE DET.StockID = LIN.iStockCodeID AND DET.WhseID < 1
        ORDER BY DET.WhseID DESC
    ) G
    WHERE LIN.iWarehouseID IN (48, 62, 49, 61)
    GROUP BY LIN.iInvoiceID, ISNULL(G.StGroup COLLATE DATABASE_DEFAULT, 'No category')
) C ON C.AutoIndex = F.AutoIndex
ORDER BY F.CreatedAt, F.OrderNum, C.Category;
"""

EXPORT_HEADERS = [
    "CreatedAt", "Hour", "OrderNum", "OrderSource", "AppScreen", "Agent",
    "DistCentre", "Route", "CorpGroup", "Category", "CustomerAccount", "CustomerName",
    "OrderedQty", "OrderedLitres", "OrderedExclAmnt",
    "InvoicedQty", "InvoicedLitres", "InvoicedExclAmnt",
    "LostQty", "LostLitres", "LostExclAmnt",
    "UnprocessedQty", "UnprocessedLitres", "UnprocessedExclAmnt", "Status",
]


@router.get("/export")
def order_intake_export(
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    db: Session = Depends(get_db),
):
    """Excel export for the range: one row per order and category (an
    order's category rows add up to the order; count orders by OrderNum)."""
    from openpyxl import Workbook
    from openpyxl.styles import Font

    frm, to = resolve_range(from_date, to_date)
    rows = db.execute(text(EXPORT_SQL), {"from_date": frm, "to_date": to, "cats": None}).mappings().all()

    wb = Workbook()
    ws = wb.active
    label = frm.isoformat() if frm == to else f"{frm.isoformat()} to {to.isoformat()}"
    ws.title = f"Intake {label}"[:31]
    ws.append(EXPORT_HEADERS)
    for cell in ws[1]:
        cell.font = Font(bold=True)
    for r in rows:
        pend = _pending(r)
        ws.append([
            r["CreatedAt"], int(r["CreatedHour"]), r["OrderNum"], r["OrderSource"],
            r["AppScreen"] or "", (r["UserName"] or "SDK").strip(),
            r["DistCentre"], r["Route"], r["CorpGroup"], r["Category"],
            r["CustomerAccount"], (r["CustomerName"] or "").strip(),
            _f(r["OrderedQty"]), _f(r["OrderedLitres"]), _f(r["OrderedExclAmnt"]),
            _f(r["InvoicedQty"]), _f(r["InvoicedLitres"]), _f(r["InvoicedExclAmnt"]),
            _f(r["LostQty"]), _f(r["LostLitres"]), _f(r["LostExclAmnt"]),
            pend["pending_qty"], pend["pending_litres"], pend["pending_excl"],
            "Unprocessed" if int(r["DocState"] or 0) == 1 else "Processed",
        ])
    for i, width in enumerate((19, 6, 16, 13, 18, 16, 14, 14, 14, 12, 16, 40, 11, 13, 15, 11, 13, 15, 11, 13, 15, 11, 13, 15, 11)):
        ws.column_dimensions[chr(ord("A") + i)].width = width
    ws.freeze_panes = "A2"

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    filename = (
        f"order-intake-{frm.isoformat()}.xlsx" if frm == to
        else f"order-intake-{frm.isoformat()}_to_{to.isoformat()}.xlsx"
    )
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# =============================================================================
# Order Channels: how each corporate group's orders reach Evolution.
#
# Unlike the hourly report above, this does NOT go through _fn_SOOrderIntake:
# that function only counts lines on the two DC warehouses, so a corporate
# order shipped from any other warehouse would silently drop out. Here every
# original order counts (same originals rule: DocType 4, DocState 1/4, no
# split-order copies), and the channel comes from the app's CREATE audit row.
#
# Cost (PERFORMANCE.md): screen open / Refresh only, range capped at
# MAX_RANGE_DAYS. ONE batch per range fetches the order list (InvNum is
# scanned on InvNum_dCreatedDate, like the hourly report; the orders' lines
# are then summed in one set-based pass). The list is cached for
# CHANNELS_TTL_SECONDS (same as the hourly report, so Refresh is never more
# than a minute stale), and the summary and drill-downs are cut from it.
# =============================================================================

CHANNELS_NS = "order_channels"
CHANNELS_TTL_SECONDS = 60

# Corporate groups that have a PO importer (services/order_import/parsers.py
# PARSERS, plus Checkers through our own Shoprite EDI download,
# services/shoprite_edi). Add a group here when its importer goes live.
IMPORTABLE_GROUPS = ("Boxer", "Pick n Pay", "OK", "Spar", "Checkers")

# App audit cSourceApp -> channel. No audit row -> EVOLUTION (a person's
# agent on the order) or EDI (no agent): see channel_of. SHOPRITE_EDI is our
# own Shoprite download (Order Import from the EDI inbox), kept apart from
# the PDF imports and from the current provider's EDI.
_CHANNEL_BY_SOURCE = {
    "ORDER_IMPORT": "IMPORTED",
    "SHOPRITE_EDI": "SHOPRITE_EDI",
    "SALES_ORDER_ENTRY": "TYPED_IN_APP",
    "ORDER_ASSISTANT": "ORDER_ASSISTANT",
}

# Shape (measured 2026-12-09 on the dev copy, 28 days ≈ 6,000 orders): one
# joined SELECT over orders + lines took ~12 s; picking the orders into
# @orders first and summing their lines in ONE set-based pass (the same
# fix as _fn_SOOrderIntake) brings it down to the cost of the order scan.
# InvNum_dCreatedDate is UTC; the audit's dtActionAt and the requested days
# are SQL Server local time (SAST). @off converts (see _fn_SOOrderIntake).
CHANNEL_ORDERS_SQL = """
SET NOCOUNT ON;
DECLARE @off INT = DATEDIFF(MINUTE, SYSUTCDATETIME(), SYSDATETIME());
DECLARE @fromUtc DATETIME = DATEADD(MINUTE, -@off, :from_local);
DECLARE @toUtc   DATETIME = DATEADD(MINUTE, -@off, :to_local);

-- Agent: Evolution stamps the person on iINVNUMAgentID when an order is
-- typed in Evolution (InvNum_iCreatedAgentID is often left NULL: confirmed
-- 2026-12-09), so a person is found through either column.
DECLARE @orders TABLE (
    AutoIndex INT NOT NULL PRIMARY KEY, OrderNum VARCHAR(100) NULL, AccountID INT NULL,
    ExtOrderNum VARCHAR(100) NULL, DocState INT NULL, CreatedUtc DATETIME NULL,
    AgentID INT NULL);

-- 1a. Originals created in the range (no split-order copies, no cancelled).
INSERT INTO @orders
SELECT NUM.AutoIndex, NUM.OrderNum, NUM.AccountID, NUM.ExtOrderNum,
       NUM.DocState, NUM.InvNum_dCreatedDate,
       COALESCE(NULLIF(NUM.InvNum_iCreatedAgentID, 0), NULLIF(NUM.iINVNUMAgentID, 0))
FROM dbo.InvNum NUM
WHERE NUM.DocType = 4
  AND NUM.DocState IN (1, 4)
  AND (NUM.OrigDocID IS NULL OR NUM.OrigDocID = 0 OR NUM.OrigDocID = NUM.AutoIndex)
  AND NUM.InvNum_dCreatedDate >= @fromUtc
  AND NUM.InvNum_dCreatedDate <  @toUtc;

-- 1b. App orders the SDK left without a created date (seen on dev copies).
INSERT INTO @orders
SELECT NUM.AutoIndex, NUM.OrderNum, NUM.AccountID, NUM.ExtOrderNum,
       NUM.DocState, NUM.InvNum_dCreatedDate,
       COALESCE(NULLIF(NUM.InvNum_iCreatedAgentID, 0), NULLIF(NUM.iINVNUMAgentID, 0))
FROM dbo.InvNum NUM
WHERE NUM.AutoIndex IN (
        SELECT AU.iInvNumAutoIndex
        FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit AU
        WHERE AU.cAction = 'CREATE'
          AND AU.dtActionAt >= :from_local
          AND AU.dtActionAt <  :to_local)
  AND NUM.InvNum_dCreatedDate IS NULL
  AND NUM.DocType = 4
  AND NUM.DocState IN (1, 4)
  AND (NUM.OrigDocID IS NULL OR NUM.OrigDocID = 0 OR NUM.OrigDocID = NUM.AutoIndex);

-- 2. Line totals for exactly those orders, in one pass.
DECLARE @lines TABLE (AutoIndex INT NOT NULL PRIMARY KEY, ExclAmnt FLOAT NULL, Litres FLOAT NULL);
INSERT INTO @lines
SELECT O.AutoIndex, SUM(LIN.fQuantityLineTotExcl), SUM(STK.ulIISize * LIN.fQuantity)
FROM @orders O
JOIN dbo._btblInvoiceLines LIN ON LIN.iInvoiceID = O.AutoIndex
LEFT JOIN dbo.StkItem STK ON STK.StockLink = LIN.iStockCodeID
GROUP BY O.AutoIndex;

-- 3. One row per order, with its channel (first CREATE audit row only,
-- so a duplicate audit row can't double it; seeks
-- IX_SOOrderAssistantAudit_InvNumAction) and who captured it.
SELECT O.AutoIndex, O.OrderNum, O.ExtOrderNum, O.DocState,
       COALESCE(A.dtActionAt, DATEADD(MINUTE, @off, O.CreatedUtc)) AS CreatedAt,
       A.cSourceApp                                                AS SourceApp,
       COALESCE(AG.cAgentName, A.cUsername)                        AS CapturedBy,
       CL.Account                                                  AS CustomerAccount,
       CL.Name                                                     AS CustomerName,
       CL.ulARCorpGroup                                            AS CorpGroup,
       L.ExclAmnt, L.Litres
FROM @orders O
JOIN dbo.Client CL ON CL.DCLink = O.AccountID
OUTER APPLY (
    SELECT TOP 1 AU.dtActionAt, AU.cSourceApp, AU.cUsername, AU.iAgentID
    FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit AU
    WHERE AU.iInvNumAutoIndex = O.AutoIndex AND AU.cAction = 'CREATE'
    ORDER BY AU.idSOAppAudit
) A
LEFT JOIN dbo._rtblAgents AG ON AG.idAgents = COALESCE(A.iAgentID, O.AgentID)
LEFT JOIN @lines L ON L.AutoIndex = O.AutoIndex;
"""

PENDING_REVIEWS_SQL = """
    SELECT COUNT(*) AS pending, MIN(dtSubmittedAt) AS oldest
    FROM [SOAssistant].dbo._tb_SOImportReview
    WHERE cStatus = 'PENDING'
"""

PDFS_WITHOUT_ORDER_SQL = """
    SELECT COUNT(*) AS pdfs
    FROM [SOAssistant].dbo._tb_SOImportDocument
    WHERE cOrderNum IS NULL
      AND dtUploadedAt >= :from_local
      AND dtUploadedAt <  :to_local
"""


# Orders with no app audit row AND no Evolution agent (neither
# InvNum_iCreatedAgentID nor iINVNUMAgentID) were created by an automatic
# process, not typed by a person. The current Checkers EDI does this:
# verified on the dev copy 2026-12-09, 1,464 of 1,489 Checkers orders have
# no agent in either column. The audit row is checked first because our own
# app orders can also lack an Evolution agent.
NO_AGENT = "No agent (EDI / integration)"


def channel_of(source_app: Optional[str], captured_by: Optional[str] = "person") -> str:
    if source_app and source_app.strip():
        return _CHANNEL_BY_SOURCE.get(source_app.strip().upper(), "OTHER_APP")
    return "EVOLUTION" if (captured_by or "").strip() else "EDI"


def corp_group_of(raw: Optional[str]) -> str:
    g = (raw or "").strip()
    return g if g else "Non Corporate"


def _local_bounds(frm: date, to: date) -> dict:
    return {
        "from_local": datetime.combine(frm, datetime.min.time()),
        "to_local": datetime.combine(to + timedelta(days=1), datetime.min.time()),
    }


def _fetch_channel_orders(db: Session, frm: date, to: date) -> List[schemas.OrderChannelOrder]:
    rows = db.execute(text(CHANNEL_ORDERS_SQL), _local_bounds(frm, to)).mappings().all()
    return [
        schemas.OrderChannelOrder(
            order_no=(r["OrderNum"] or "").strip(),
            created_at=r["CreatedAt"],
            corp_group=corp_group_of(r["CorpGroup"]),
            channel=channel_of(r["SourceApp"], r["CapturedBy"]),
            captured_by=(r["CapturedBy"] or NO_AGENT).strip(),
            customer_account=(r["CustomerAccount"] or "").strip(),
            customer_name=(r["CustomerName"] or "").strip(),
            po_number=(r["ExtOrderNum"] or "").strip(),
            doc_state=int(r["DocState"] or 0),
            excl=_f(r["ExclAmnt"]),
            litres=_f(r["Litres"]),
        )
        for r in rows
    ]


def _channel_orders(db: Session, frm: date, to: date) -> List[schemas.OrderChannelOrder]:
    return short_cache.get_or_compute(
        CHANNELS_NS, (frm, to), CHANNELS_TTL_SECONDS,
        lambda: _fetch_channel_orders(db, frm, to),
    )


def _add(acc: dict, key: tuple, o: schemas.OrderChannelOrder) -> None:
    t = acc.setdefault(key, [0, 0.0, 0.0])
    t[0] += 1
    t[1] += o.excl
    t[2] += o.litres


def build_channel_summary(
    orders: List[schemas.OrderChannelOrder], frm: date, to: date,
    pending_reviews: int = 0, oldest_pending=None, pdfs_without_order: int = 0,
) -> schemas.OrderChannelSummary:
    importable = {g.lower() for g in IMPORTABLE_GROUPS}
    days: dict = {}
    stores: dict = {}
    names: dict = {}
    capturers: dict = {}
    for o in orders:
        day = o.created_at.date() if o.created_at else frm
        _add(days, (day, o.corp_group, o.channel), o)
        _add(capturers, (o.corp_group, o.channel, o.captured_by), o)
        if o.corp_group.lower() in importable:
            _add(stores, (o.corp_group, o.customer_account, o.channel), o)
            names[(o.corp_group, o.customer_account)] = o.customer_name

    def totals(t):
        return dict(orders=t[0], excl=round(t[1], 2), litres=round(t[2], 2))

    return schemas.OrderChannelSummary(
        from_date=frm,
        to_date=to,
        importable_groups=list(IMPORTABLE_GROUPS),
        days=[
            schemas.OrderChannelDayRow(date=d, corp_group=g, channel=c, **totals(t))
            for (d, g, c), t in sorted(days.items())
        ],
        stores=[
            schemas.OrderChannelStoreRow(
                corp_group=g, account=a, name=names.get((g, a), ""), channel=c, **totals(t))
            for (g, a, c), t in sorted(stores.items())
        ],
        capturers=[
            schemas.OrderChannelCapturerRow(corp_group=g, channel=c, captured_by=u, **totals(t))
            for (g, c, u), t in sorted(capturers.items())
        ],
        pending_reviews=pending_reviews,
        oldest_pending_review_at=oldest_pending,
        pdfs_without_order=pdfs_without_order,
    )


# ADMIN only for now (2026-12-09): the view ships before it has been checked
# against production data. Drop this to open it to every analytics.intake user.
_ADMIN_ONLY = [Depends(require_min_role("ADMIN"))]


@router.get("/channels", response_model=schemas.OrderChannelSummary, dependencies=_ADMIN_ONLY)
def order_channels_summary(
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    db: Session = Depends(get_db),
):
    """Orders per corporate group per channel (by day, store and capturer),
    plus imports that haven't become orders yet."""
    frm, to = resolve_range(from_date, to_date)
    orders = _channel_orders(db, frm, to)
    pending = db.execute(text(PENDING_REVIEWS_SQL)).mappings().first() or {}
    pdfs = db.execute(text(PDFS_WITHOUT_ORDER_SQL), _local_bounds(frm, to)).mappings().first() or {}
    return build_channel_summary(
        orders, frm, to,
        pending_reviews=int(pending.get("pending") or 0),
        oldest_pending=pending.get("oldest"),
        pdfs_without_order=int(pdfs.get("pdfs") or 0),
    )


@router.get("/channels/orders", response_model=List[schemas.OrderChannelOrder], dependencies=_ADMIN_ONLY)
def order_channels_orders(
    from_date: Optional[date] = Query(None, alias="from"),
    to_date: Optional[date] = Query(None, alias="to"),
    corp_group: Optional[str] = Query(None),
    channel: Optional[str] = Query(None),
    account: Optional[str] = Query(None),
    captured_by: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """The orders behind one cell of the Order Channels view (cut from the
    cached list, so a drill-down costs no extra query)."""
    frm, to = resolve_range(from_date, to_date)
    out = [
        o for o in _channel_orders(db, frm, to)
        if (not corp_group or o.corp_group == corp_group)
        and (not channel or o.channel == channel)
        and (not account or o.customer_account == account)
        and (not captured_by or o.captured_by == captured_by)
    ]
    out.sort(key=lambda o: o.created_at or datetime.min)
    return out
