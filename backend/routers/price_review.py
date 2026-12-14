"""Price Review reports (supervisor screen, next to the orders waiting for
review). Same SQL as sql/diagnostics/broken_price_list_rows.sql.

PERFORMANCE: both run ONLY when a supervisor opens the tab (no timers, no
auto-refresh). The broken-rows query reads the price list for the two DCs
only (warehouses 48 / 49); the PO-differences query reads the small
_tb_SOImportPriceDecision table plus keyed lookups, then re-prices each
customer once through the normal price resolver. Only OPEN lines are
re-priced: settled ones (fixed / within 5c / dismissed with a reason) are
archived on that load, so the work doesn't grow with every import.
"""
import logging
from datetime import date, datetime
from typing import Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from auth import get_current_rights, get_current_user, require_right
from database import get_db
from services.order_import.validate import (
    PO_ABOVE_OURS_TOL,
    PRICE_TOL_INCL,
    _norm,
    _stock_info,
    _tax_rates,
    load_customer,
)
from services import alert_counts, pricing_whse, proposals
from services.pricing import inclusive_unit_price, resolve_customer_prices

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/price-review",
    tags=["price-review"],
    # Broken price-list rows + PO price differences (Pricing -> Price
    # alerts): anyone who drafts or approves price batches.
    dependencies=[Depends(require_right("pricing.draft"))],
)


class BrokenPriceRow(BaseModel):
    effect: str
    price_list: str
    whse: str
    stock_code: str
    description: str = ""
    stored_excl: float
    stored_incl: float
    vat_pct: float
    correct_incl: float
    diff: float
    customers: int
    # The Evolution row (for the fix).
    price_list_id: int = 0
    stock_id: int = 0
    whse_id: int = 0


class PoDiffLine(BaseModel):
    """One imported PO line whose PO price differed from ours.

    status:
      PROBLEM    ours today is above the PO, the PO is more than 5c above
                 ours, or there's no price at all: needs fixing
      TOLERANCE  the PO is up to 5c above ours (the import charges ours
                 automatically): a difference, not a problem   -> archived
      FIXED      ours today matches the PO                     -> archived
      DISMISSED  a supervisor chose not to fix it, with a      -> archived
                 reason (archive_note)
    """
    id: int
    status: str
    archived: bool = False
    archived_at: Optional[str] = None
    archived_by: str = ""
    archive_note: str = ""            # the dismiss reason
    customer_account: str
    po_number: str
    order_num: str
    stock_code: str
    description: str = ""
    whse: str = ""
    qty: float = 0.0
    price_list: str = ""
    source_then: str = ""
    our_price_then: float
    po_price: float
    charged: str = ""                 # PO / OURS / SET
    charged_price: float = 0.0
    charged_auto: bool = False
    # Ours TODAY for that customer, exactly as an import would charge it
    # (deal beats price list, customer deal beats group deal). For archived
    # lines: ours when it was archived.
    our_price_now: Optional[float] = None
    source_now: str = ""              # Price List / Customer Deal / Group Deal / None
    diff_now: Optional[float] = None  # PO - ours now
    deal_for: str = ""                # deal's customer account / customer group
    deal_from: Optional[str] = None
    deal_to: Optional[str] = None
    # A fix already on its way (Fix our price): the price batch / deal load
    # that changes this item for this customer and isn't applied yet.
    pending_batch_id: Optional[int] = None
    pending_load_id: Optional[int] = None
    # Dismiss only: what happened to the fix that was on its way.
    fix_note: str = ""
    # The order in Evolution now: OPEN / PARTLY / INVOICED / CANCELLED / GONE.
    order_state: str = ""


class PoDiffPo(BaseModel):
    """One imported PO (= one sales order) with differing lines."""
    customer_group: str
    customer_account: str
    customer_name: str = ""
    po_number: str
    order_num: str
    imported_on: Optional[str] = None
    document_id: Optional[int] = None
    to_fix: int = 0
    tolerance: int = 0
    fixed: int = 0
    dismissed: int = 0
    cancelled: int = 0                # settled: the order was cancelled / deleted
    order_state: str = ""             # the order in Evolution (see order_state())


class PoDiffReport(BaseModel):
    pos: List[PoDiffPo]
    lines: List[PoDiffLine]          # the open (not archived) lines


BROKEN_SQL = """
SELECT Effect      = CASE WHEN CAST(PR.fInclPrice AS decimal(19, 6)) > C.CorrectIncl
                          THEN 'Evolution overcharges' ELSE 'Evolution undercharges' END,
       PriceList   = PN.cName,
       Whse        = WH.Code,
       StockCode   = STK.Code,
       Description = STK.Description_1,
       StoredExcl  = CAST(PR.fExclPrice AS float),
       StoredIncl  = CAST(PR.fInclPrice AS float),
       VatPct      = CAST(T.TaxRate AS float),
       CorrectIncl = CAST(C.CorrectIncl AS float),
       Diff        = CAST(CAST(PR.fInclPrice AS decimal(19, 6)) - C.CorrectIncl AS float),
       Customers   = (SELECT COUNT(*) FROM dbo.Client CL
                      WHERE CL.iARPriceListNameID = PR.iPriceListNameID),
       PriceListId = PR.iPriceListNameID, StockId = PR.iStockID, WhseId = PR.iWarehouseID
FROM dbo._etblPriceListPrices PR
JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = PR.iPriceListNameID
JOIN dbo.StkItem STK           ON STK.StockLink      = PR.iStockID
JOIN dbo.WhseMst WH            ON WH.WhseLink        = PR.iWarehouseID
CROSS APPLY (
    SELECT TOP 1 TX.TaxRate
    FROM dbo._etblStockDetails DET
    JOIN dbo.TaxRate TX ON TX.idTaxRate = DET.TTInvID
    WHERE DET.StockID = STK.StockLink AND DET.WhseID < 1
) T
CROSS APPLY (
    SELECT CorrectIncl = ROUND(CAST(PR.fExclPrice AS decimal(19, 6))
                               * (1 + CAST(T.TaxRate AS decimal(9, 4)) / 100), 5, 1)  -- 5 dp, rounded down
) C
WHERE PR.fExclPrice > 0
  AND STK.ItemActive = 1
  AND PR.iWarehouseID IN :whse    -- the pricing warehouses (services/pricing_whse.py)
  AND EXISTS (SELECT 1 FROM dbo.Client CL WHERE CL.iARPriceListNameID = PR.iPriceListNameID)
  AND ABS(CAST(ISNULL(PR.fInclPrice, 0) AS decimal(19, 6)) - C.CorrectIncl) > 0.02
ORDER BY CASE WHEN CAST(PR.fInclPrice AS decimal(19, 6)) > C.CorrectIncl THEN 0 ELSE 1 END,
         ABS(CAST(ISNULL(PR.fInclPrice, 0) AS decimal(19, 6)) - C.CorrectIncl) DESC,
         PN.cName, STK.Code
"""

PD_TABLE = "[SOAssistant].dbo._tb_SOImportPriceDecision"

_LINE_COLS = """
SELECT PD.idPriceDecision, PD.cCustomerAccount, PD.cPONumber, PD.cOrderNum,
       PD.cStockCode, Description = STK.Description_1, PD.cWhseCode,
       PriceList = PN.cName, PD.cPriceSource, PD.fQty, PD.fEvoIncl, PD.fPOIncl,
       PD.fChargedIncl, PD.cChoice, PD.bAuto,
       ArchivedAt = CONVERT(varchar(16), PD.dtArchivedAt, 120),
       PD.cArchiveStatus, PD.cArchivedBy, PD.fOursAtArchive, PD.cSourceAtArchive,
       PD.cArchiveNote,
       PriceListId = CL.iARPriceListNameID, StockId = STK.StockLink,
       CustomerDC = CL.DCLink, CustomerGroupId = CL.iClassID,
       DeliveryDate = ORD.DeliveryDate,
       OrderCopies = ORD.Copies, OrderCancelled = ORD.AllCancelled,
       OrderInvoiced = ORD.Invoiced, OrderPartly = ORD.Partly
FROM {table} PD
LEFT JOIN dbo.Client CL   ON CL.Account = PD.cCustomerAccount COLLATE DATABASE_DEFAULT
LEFT JOIN dbo.StkItem STK ON STK.Code   = PD.cStockCode       COLLATE DATABASE_DEFAULT
LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = CL.iARPriceListNameID
-- The order in Evolution: its delivery date (ours is re-priced as of it,
-- 2026-12-08) and its state (2026-12-14): every copy cancelled / none left
-- (the line settles as CANCELLED), invoiced, partly processed. Keyed seek on
-- LPD_INVNUM_IDX (DocType, OrderNum); OrderNum repeats on split copies.
OUTER APPLY (
    SELECT DeliveryDate = MAX(CAST(N.DeliveryDate AS date)),
           Copies       = COUNT(*),
           AllCancelled = MIN(CASE WHEN N.DocState = 7 THEN 1 ELSE 0 END),
           Invoiced     = MAX(CASE WHEN N.DocState = 4 AND N.InvNumber > '' THEN 1 ELSE 0 END),
           Partly       = MAX(CASE WHEN N.DocState = 3 THEN 1 ELSE 0 END)
    FROM dbo.InvNum N
    WHERE N.DocType = 4 AND N.OrderNum = PD.cOrderNum COLLATE DATABASE_DEFAULT
) ORD
""".format(table=PD_TABLE)

OPEN_LINES_SQL = _LINE_COLS + "WHERE PD.dtArchivedAt IS NULL"

ARCHIVED_LINES_SQL = _LINE_COLS + """
WHERE PD.dtArchivedAt IS NOT NULL
  AND PD.cCustomerAccount = :account
  AND PD.cPONumber = :po
  AND PD.cOrderNum = :order_num
"""

ARCHIVE_SQL = f"""
UPDATE {PD_TABLE}
SET dtArchivedAt = SYSDATETIME(), cArchiveStatus = :status, cArchivedBy = :user,
    fOursAtArchive = :ours, cSourceAtArchive = :source
WHERE idPriceDecision = :id AND dtArchivedAt IS NULL
"""

# One row per imported PO (sales order) with its line counts. Only POs with
# open lines unless :all_pos = 1 ("show archived POs").
PO_SUMMARY_SQL = f"""
SELECT P.*, CustomerName = CL.Name,
       DocumentId = COALESCE(
           (SELECT TOP 1 D.idDocument FROM [SOAssistant].dbo._tb_SOImportDocument D
            WHERE D.cOrderNum = P.cOrderNum ORDER BY D.idDocument DESC),
           (SELECT TOP 1 R.iDocumentID FROM [SOAssistant].dbo._tb_SOImportReview R
            WHERE R.cOrderNum = P.cOrderNum AND R.iDocumentID IS NOT NULL))
FROM (
    SELECT cCustomerAccount, cPONumber, cOrderNum,
           Scope      = MAX(cScope),
           ImportedOn = CONVERT(varchar(10), MAX(dtCreatedAt), 23),
           OpenLines  = SUM(CASE WHEN dtArchivedAt IS NULL THEN 1 ELSE 0 END),
           Tolerance  = SUM(CASE WHEN cArchiveStatus = 'TOLERANCE'  THEN 1 ELSE 0 END),
           Fixed      = SUM(CASE WHEN cArchiveStatus = 'FIXED'      THEN 1 ELSE 0 END),
           Dismissed  = SUM(CASE WHEN cArchiveStatus = 'DISMISSED'  THEN 1 ELSE 0 END),
           Cancelled  = SUM(CASE WHEN cArchiveStatus = 'CANCELLED'  THEN 1 ELSE 0 END)
    FROM {PD_TABLE}
    GROUP BY cCustomerAccount, cPONumber, cOrderNum
    HAVING :all_pos = 1 OR SUM(CASE WHEN dtArchivedAt IS NULL THEN 1 ELSE 0 END) > 0
) P
LEFT JOIN dbo.Client CL ON CL.Account = P.cCustomerAccount COLLATE DATABASE_DEFAULT
"""

# The deal behind a resolved deal price, picked the same way as
# _fn_SOCustomerPriceAsOf (customer deal before group deal).
DEAL_SQL = """
SELECT AD.StockCode, AD.DealType, AD.Account, AD.CustGroup,
       DealFrom = CONVERT(varchar(10), AD.dEffDate, 23),
       DealTo   = CONVERT(varchar(10), AD.dExpDate, 23)
FROM [SOAssistant].dbo._vw_SOActiveDeals AD
WHERE AD.Account = :account
  AND AD.StockCode IN :codes
  AND AD.dEffDate <= :as_of
  AND AD.dExpDate >= :as_of
ORDER BY AD.StockCode, CASE AD.DealType WHEN 'Customer Deal' THEN 1 ELSE 2 END,
         AD.dEffDate DESC, AD.iVDLnID DESC
"""


@router.get("/broken-rows", response_model=List[BrokenPriceRow])
def broken_rows(db: Session = Depends(get_db)):
    rows = db.execute(text(BROKEN_SQL).bindparams(bindparam("whse", expanding=True)),
                      {"whse": pricing_whse.ids(db)}).mappings().all()
    alert_counts.record("broken", len(rows))
    return [
        BrokenPriceRow(
            effect=r["Effect"], price_list=r["PriceList"] or "", whse=r["Whse"] or "",
            stock_code=(r["StockCode"] or "").strip(),
            description=(r["Description"] or "").strip(),
            stored_excl=round(r["StoredExcl"] or 0, 5),
            stored_incl=round(r["StoredIncl"] or 0, 5),
            vat_pct=r["VatPct"] or 0, correct_incl=round(r["CorrectIncl"] or 0, 5),
            diff=round(r["Diff"] or 0, 5), customers=int(r["Customers"] or 0),
            price_list_id=int(r["PriceListId"]), stock_id=int(r["StockId"]), whse_id=int(r["WhseId"]),
        )
        for r in rows
    ]


def difference_status(diff_now: Optional[float]) -> str:
    """PO - ours today -> PROBLEM / TOLERANCE / FIXED. Same thresholds as the
    import (validate._resolve_line_price), so "within tolerance" here means
    exactly "the import charges ours automatically"."""
    if diff_now is None:
        return "PROBLEM"                       # no price for the customer today
    if abs(diff_now) <= PRICE_TOL_INCL + 1e-6:
        return "FIXED"
    if 0 < diff_now <= PO_ABOVE_OURS_TOL + 1e-6:
        return "TOLERANCE"
    return "PROBLEM"


def _deals(db: Session, account: str, codes: List[str], as_of: date) -> Dict[str, dict]:
    if not codes:
        return {}
    rows = db.execute(
        text(DEAL_SQL).bindparams(bindparam("codes", expanding=True)),
        {"account": account, "codes": codes, "as_of": as_of},
    ).mappings().all()
    out: Dict[str, dict] = {}
    for r in rows:
        out.setdefault(_norm(r["StockCode"]), dict(r))
    return out


def reprice_date(delivery: Optional[date], today: Optional[date] = None) -> date:
    """The date an open PO line is re-priced as of: the order's delivery
    date, or today once that has passed (2026-12-08). Re-pricing on today
    alone missed deals that start between import and delivery: a R10 deal
    from 10 Dec on an order delivered 16 Dec, PO R17, looked "fixed" on
    8 Dec because the list price that day matched the PO."""
    today = today or date.today()
    if isinstance(delivery, datetime):
        delivery = delivery.date()
    return max(delivery, today) if delivery else today


def _price_today(db: Session, account: str, whse: str, codes: List[str],
                 as_of: Optional[date] = None) -> Dict[str, dict]:
    """Ours for one customer on `as_of` (default today), as validate_import
    would charge it."""
    today = as_of or date.today()
    customer = load_customer(db, account) or {}
    prices = resolve_customer_prices(db, account, codes, as_of=today,
                                     warehouse_code=whse or None)
    stock = _stock_info(db, codes)
    tax_ids = [i["tax_type_id"] for i in stock.values()] + [customer.get("def_tax_type_id")]
    rates = _tax_rates(db, [t for t in tax_ids if t])
    deals = _deals(db, account, [c for c, p in prices.items() if "Deal" in p.source], today)
    out: Dict[str, dict] = {}
    for code, p in prices.items():
        info = stock.get(_norm(code)) or {}
        tax_id = info.get("tax_type_id") or customer.get("def_tax_type_id")
        rate = rates.get(tax_id, 0.0) if tax_id else 0.0
        out[_norm(code)] = {
            "incl": inclusive_unit_price(p.excl_price, p.incl_price, rate),
            "source": p.source,
            "deal": deals.get(_norm(code)) or {},
        }
    return out


_CHARGED = {"PO": "PO", "EVOLUTION": "OURS", "OVERRIDE": "SET", "REMOVED": "REMOVED"}
ARCHIVE_STATUSES = ("TOLERANCE", "FIXED")
# Settled on a load without anyone deciding (2026-12-14: + CANCELLED, the
# order was cancelled in Evolution or no longer exists: nothing to fix).
AUTO_SETTLE = ARCHIVE_STATUSES + ("CANCELLED",)


def order_state(r) -> str:
    """The imported order as Evolution has it now (2026-12-14):
      GONE       no copy of the order number left (deleted)
      CANCELLED  every copy cancelled (DocState 7)
      PARTLY     partly processed (a copy still to invoice)
      INVOICED   invoiced (the archived original has an invoice number)
      OPEN       unprocessed
    Pure (tested)."""
    if not int(r.get("OrderCopies") or 0):
        return "GONE"
    if int(r.get("OrderCancelled") or 0):
        return "CANCELLED"
    if int(r.get("OrderPartly") or 0):
        return "PARTLY"
    if int(r.get("OrderInvoiced") or 0):
        return "INVOICED"
    return "OPEN"


def line_status(diff_now: Optional[float], auto: bool) -> str:
    """Status of an open PO line, re-priced today.

    Settled lines split by what they were AT IMPORT, not by how exactly
    they match now:
      FIXED      was a problem (a supervisor decided its price) and ours
                 now matches the PO or is within 5c below it, i.e.
                 someone fixed it in Evolution
      TOLERANCE  was already within 5c at import (charged ours
                 automatically) and still is
    """
    status = difference_status(diff_now)
    if status in ARCHIVE_STATUSES:
        return "TOLERANCE" if auto else "FIXED"
    return status


def _group_name(scope: str) -> str:
    scope = scope or ""
    return scope[len("GROUP:"):] if scope.startswith("GROUP:") else "Non Corporate"


def _line(r, **extra) -> PoDiffLine:
    po = round(r["fPOIncl"] or 0, 5)
    status = r["cArchiveStatus"] or "PROBLEM"
    ours = r["fOursAtArchive"]
    fields = dict(
        id=int(r["idPriceDecision"]), status=status,
        archived=r["ArchivedAt"] is not None, archived_at=r["ArchivedAt"],
        archived_by=r["cArchivedBy"] or "",
        archive_note=r["cArchiveNote"] or "",
        customer_account=(r["cCustomerAccount"] or "").strip(),
        po_number=r["cPONumber"] or "", order_num=r["cOrderNum"] or "",
        stock_code=(r["cStockCode"] or "").strip(),
        description=(r["Description"] or "").strip(), whse=(r["cWhseCode"] or "").strip(),
        qty=float(r["fQty"] or 0), price_list=r["PriceList"] or "",
        source_then=r["cPriceSource"] or "", our_price_then=round(r["fEvoIncl"] or 0, 5),
        po_price=po, charged=_CHARGED.get(r["cChoice"] or "", r["cChoice"] or ""),
        charged_price=round(r["fChargedIncl"] or 0, 5), charged_auto=bool(r["bAuto"]),
        our_price_now=round(ours, 5) if ours is not None else None,
        source_now=r["cSourceAtArchive"] or "",
        diff_now=round(po - ours, 5) if ours is not None else None,
        order_state=order_state(r),
    )
    fields.update(extra)
    return PoDiffLine(**fields)


def _try(db: Session, what: str, fn) -> bool:
    """Archive writes are best effort: without the UPDATE grant (or before
    soassistant_setup.sql added the columns) the report still works, it just
    doesn't archive."""
    try:
        fn()
        db.commit()
        return True
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("price-review: could not %s", what)
        return False


def _missing_schema() -> HTTPException:
    return HTTPException(
        503,
        "The PO price differences table needs updating: run sql/soassistant_setup.sql "
        "(adds the archive columns).",
    )


@router.get("/po-differences", response_model=PoDiffReport)
def po_differences(all_pos: bool = False, db: Session = Depends(get_db)):
    """Imported PO lines whose PO price differed from ours, as a PO tree.

    On every load (a supervisor opening the tab / Refresh — never on a timer):
      1. the open lines are re-priced as of today with the import's own
         resolver; FIXED / within-5c lines are archived with the price that
         settled them (DISMISSED lines are archived by a supervisor);
      2. returns the lines still open, plus one row per PO with its counts
         (POs with nothing open only when all_pos).
    Archived lines load per PO on demand (/po-differences/lines).
    """
    try:
        rows = db.execute(text(OPEN_LINES_SQL)).mappings().all()
    except Exception:  # noqa: BLE001 — table / columns not created yet
        db.rollback()
        logger.exception("price-review: PO differences query failed")
        raise _missing_schema()

    # One resolver call per (customer, warehouse, re-price date): ours on the
    # order's delivery date (today once it has passed), as the import priced it.
    def _key(r) -> tuple:
        return ((r["cCustomerAccount"] or "").strip(), (r["cWhseCode"] or "").strip(),
                reprice_date(r.get("DeliveryDate")))

    groups: Dict[tuple, List[str]] = {}
    for r in rows:
        groups.setdefault(_key(r), []).append((r["cStockCode"] or "").strip())
    today_prices: Dict[tuple, Dict[str, dict]] = {
        key: _price_today(db, key[0], key[1], codes, as_of=key[2])
        for key, codes in groups.items() if key[0]
    }

    lines: List[PoDiffLine] = []
    for r in rows:
        code = (r["cStockCode"] or "").strip()
        po = round(r["fPOIncl"] or 0, 5)
        now = today_prices.get(_key(r), {}).get(_norm(code))
        ours_now = now["incl"] if now else None
        diff_now = round(po - ours_now, 5) if ours_now is not None else None
        deal = now["deal"] if now else {}
        # The order was cancelled in Evolution (or deleted): its PO price no
        # longer needs fixing (2026-12-14: PO 363076's first order sat in
        # To Fix a month after it was cancelled and captured again).
        st = "CANCELLED" if order_state(r) in ("CANCELLED", "GONE") else line_status(diff_now, bool(r["bAuto"]))
        lines.append(_line(
            r, status=st,
            our_price_now=ours_now, source_now=now["source"] if now else "None",
            diff_now=diff_now,
            deal_for=(deal.get("Account") if deal.get("DealType") == "Customer Deal"
                      else deal.get("CustGroup")) or "",
            deal_from=deal.get("DealFrom"), deal_to=deal.get("DealTo"),
        ))

    settled = [l for l in lines if l.status in AUTO_SETTLE]
    if settled and _try(db, "archive settled lines", lambda: db.execute(
        text(ARCHIVE_SQL),
        [{"id": l.id, "status": l.status, "user": "system",
          "ours": l.our_price_now, "source": l.source_now[:20]} for l in settled],
    )):
        lines = [l for l in lines if l.status not in AUTO_SETTLE]

    try:
        po_rows = db.execute(
            text(PO_SUMMARY_SQL), {"all_pos": 1 if all_pos else 0}
        ).mappings().all()
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("price-review: PO summary query failed")
        raise _missing_schema()

    # Counts of the lines still open (archived ones come from the SQL).
    open_counts: Dict[tuple, Dict[str, int]] = {}
    states: Dict[tuple, str] = {}
    for l in lines:
        c = open_counts.setdefault((l.customer_account, l.po_number, l.order_num), {})
        c[l.status] = c.get(l.status, 0) + 1
        states[(l.customer_account, l.po_number, l.order_num)] = l.order_state
    pos = []
    for r in po_rows:
        key = ((r["cCustomerAccount"] or "").strip(), r["cPONumber"] or "", r["cOrderNum"] or "")
        c = open_counts.get(key, {})
        pos.append(PoDiffPo(
            customer_group=_group_name(r["Scope"]), customer_account=key[0],
            customer_name=(r["CustomerName"] or "").strip(),
            po_number=key[1], order_num=key[2], imported_on=r["ImportedOn"],
            document_id=r["DocumentId"],
            to_fix=c.get("PROBLEM", 0),
            tolerance=int(r["Tolerance"] or 0) + c.get("TOLERANCE", 0),
            fixed=int(r["Fixed"] or 0) + c.get("FIXED", 0),
            dismissed=int(r["Dismissed"] or 0),
            cancelled=int(r.get("Cancelled") or 0) + c.get("CANCELLED", 0),
            order_state=states.get(key, ""),
        ))

    alert_counts.record("po", len(lines))
    _mark_pending_fixes(db, lines, rows)
    lines.sort(key=lambda x: (
        0 if x.status == "PROBLEM" else 1,
        -abs(x.diff_now if x.diff_now is not None else 999),
        x.stock_code,
    ))
    return PoDiffReport(pos=pos, lines=lines)


@router.get("/po-differences/lines", response_model=List[PoDiffLine])
def po_archived_lines(
    account: str, po: str, order_num: str, db: Session = Depends(get_db),
):
    """The archived lines of one PO, as they were when archived (no
    re-pricing). Loaded when a supervisor opens Within 5c / Fixed /
    Archived inside a PO."""
    try:
        rows = db.execute(
            text(ARCHIVED_LINES_SQL), {"account": account, "po": po, "order_num": order_num}
        ).mappings().all()
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("price-review: archived lines query failed")
        raise _missing_schema()
    return [_line(r) for r in rows]


# A search returns at most this many lines, newest first, so a wide date
# range can't load thousands of rows into the browser (2026-12-14); the
# total is counted only when the limit is hit, so the screen can say so.
HISTORY_LIMIT = 200
HISTORY_STATUSES = ("FIXED", "TOLERANCE", "DISMISSED", "CANCELLED")

# Settled lines, searched on purpose (2026-12-14): the PO tree only shows
# what still needs fixing. dtArchivedAt leads IX_SOImportPriceDecision_PO, so
# the date range is a seek; the text filter runs on the rows in range.
_HISTORY_WHERE = """
WHERE PD.dtArchivedAt >= :dfrom AND PD.dtArchivedAt < DATEADD(DAY, 1, CAST(:dto AS date))
  AND (:status = 'ALL' OR PD.cArchiveStatus = :status)
  AND (:q = ''
       OR PD.cCustomerAccount LIKE :like OR CL.Name LIKE :like COLLATE DATABASE_DEFAULT
       OR PD.cPONumber LIKE :like OR PD.cOrderNum LIKE :like OR PD.cStockCode LIKE :like
       OR STK.Description_1 LIKE :like COLLATE DATABASE_DEFAULT)
"""
HISTORY_SQL = _LINE_COLS + _HISTORY_WHERE + """
ORDER BY PD.dtArchivedAt DESC, PD.idPriceDecision DESC
OFFSET 0 ROWS FETCH NEXT :n ROWS ONLY
"""
HISTORY_COUNT_SQL = f"""
SELECT COUNT(*) FROM {PD_TABLE} PD
LEFT JOIN dbo.Client CL   ON CL.Account = PD.cCustomerAccount COLLATE DATABASE_DEFAULT
LEFT JOIN dbo.StkItem STK ON STK.Code   = PD.cStockCode       COLLATE DATABASE_DEFAULT
""" + _HISTORY_WHERE


class PoDiffHistory(BaseModel):
    lines: List[PoDiffLine]
    customer_names: Dict[str, str] = {}
    customer_groups: Dict[str, str] = {}   # account -> corporate group (the tree)
    more: bool = False                # hit the limit: narrow the search
    total: int = 0                    # every match (only more than `lines` when more)
    limit: int = HISTORY_LIMIT


@router.get("/po-differences/history", response_model=PoDiffHistory)
def po_history(
    date_from: date, date_to: date, q: str = "", status: str = "ALL",
    db: Session = Depends(get_db),
):
    """Settled PO price differences (fixed / within 5c / dismissed), by the
    date they were settled, optionally a customer, PO, order or item. Newest
    first, at most HISTORY_LIMIT rows."""
    status = (status or "ALL").upper()
    if status != "ALL" and status not in HISTORY_STATUSES:
        raise HTTPException(400, f"Unknown status {status}.")
    if date_to < date_from:
        raise HTTPException(400, "The To date is before the From date.")
    if (date_to - date_from).days > 400:
        raise HTTPException(400, "Search at most 400 days at a time.")
    q = (q or "").strip()[:60]
    like = "%" + q.replace("[", "[[]").replace("%", "[%]").replace("_", "[_]") + "%"
    params = {"dfrom": date_from, "dto": date_to, "status": status, "q": q, "like": like}
    try:
        rows = db.execute(text(HISTORY_SQL), {**params, "n": HISTORY_LIMIT + 1}).mappings().all()
        more = len(rows) > HISTORY_LIMIT
        total = int(db.execute(text(HISTORY_COUNT_SQL), params).scalar() or 0) if more else len(rows)
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("price-review: history query failed")
        raise _missing_schema()
    rows = rows[:HISTORY_LIMIT]
    from services.order_import import store
    info = store.customer_groups(db, [r["cCustomerAccount"] for r in rows])
    return PoDiffHistory(lines=[_line(r) for r in rows], customer_names={a: n for a, (n, _) in info.items()},
                         customer_groups={a: g for a, (_, g) in info.items()}, more=more, total=total)


class DismissRequest(BaseModel):
    reason: str


DISMISS_SQL = f"""
UPDATE {PD_TABLE}
SET dtArchivedAt = SYSDATETIME(), cArchiveStatus = 'DISMISSED',
    cArchivedBy = :user, cArchiveNote = :reason
WHERE idPriceDecision = :id AND dtArchivedAt IS NULL
"""


def _clean_reason(reason: Optional[str]) -> str:
    reason = " ".join((reason or "").split())
    if len(reason) < 3:
        raise HTTPException(400, "Give a reason for dismissing this price difference.")
    return reason


@router.post("/po-differences/{line_id}/dismiss", response_model=PoDiffLine)
def dismiss_line(
    line_id: int,
    payload: DismissRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    """A supervisor decides NOT to fix a price difference (e.g. the
    customer's PO price was never agreed). A reason is required; who, when
    and why are kept, and the line moves to "Dismissed" inside its PO."""
    return _dismiss_one(db, line_id, _clean_reason(payload.reason), username)


class DismissManyRequest(BaseModel):
    line_ids: List[int]
    reason: str


@router.post("/po-differences/dismiss")
def dismiss_lines(
    payload: DismissManyRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
):
    """Dismiss the ticked lines with one reason (2026-12-14: the button sits
    next to Fix Our Price and works on the ticked lines). Each line goes
    through the same steps as a single dismiss, its draft fix included.
    Lines no longer open are skipped, not an error."""
    reason = _clean_reason(payload.reason)
    ids = list(dict.fromkeys(int(i) for i in payload.line_ids))
    if not ids:
        raise HTTPException(400, "Tick at least one line.")
    done, skipped, notes = [], 0, []
    for i in ids:
        try:
            out = _dismiss_one(db, i, reason, username)
        except HTTPException as e:
            if e.status_code != 409:
                raise
            skipped += 1
            continue
        done.append(out.id)
        if out.fix_note:
            notes.append(out.fix_note)
    return {"dismissed": done, "skipped": skipped, "fix_note": " ".join(notes)}


def _dismiss_one(db: Session, line_id: int, reason: str, username: str) -> PoDiffLine:
    try:
        n = db.execute(
            text(DISMISS_SQL),
            {"id": line_id, "user": (username or "")[:50], "reason": reason[:200]},
        ).rowcount
        db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.exception("price-review: dismiss failed for line %s", line_id)
        raise HTTPException(
            500, "Could not dismiss: run sql/soassistant_setup.sql (adds cArchiveNote) and "
                 "the grants block (UPDATE on _tb_SOImportPriceDecision).")
    if not n:
        raise HTTPException(409, "This line is no longer open: refresh the list.")
    logger.info("price-review: %s dismissed line %s: %s", username, line_id, reason)
    row = db.execute(
        text(_LINE_COLS + "WHERE PD.idPriceDecision = :id"), {"id": line_id}
    ).mappings().first()
    out = _line(row)
    try:
        out.fix_note = _withdraw_fix(db, row, username)
    except Exception:  # noqa: BLE001 — the dismiss itself is done
        db.rollback()
        logger.exception("price-review: could not withdraw the fix for line %s", line_id)
        out.fix_note = "The dismiss is saved, but the draft fix couldn't be removed: check Price Batches."
    return out


_SAME = 0.00001   # price equality (5 dp)


def _withdraw_fix(db: Session, row, username: str) -> str:
    """Dismissed = we won't fix it, so the fix made for it ("Fix our
    price") shouldn't go ahead either (2026-12-03). A DRAFT price batch /
    deal load loses this item's price (the PO price for this line's price
    list / customer / group); a draft left empty is deleted. Kept when
    another OPEN PO line still needs the same price, and never touched once
    sent for approval or scheduled (the note says which to cancel)."""
    from services import deals as dl
    from services import price_lists as pl

    stock_id, list_id = row["StockId"], row["PriceListId"]
    po = float(row["fPOIncl"] or 0)
    if not stock_id or po <= 0:
        return ""
    stock_id = int(stock_id)
    others = [r for r in db.execute(text(OPEN_LINES_SQL)).mappings().all()
              if r["StockId"] and int(r["StockId"]) == stock_id
              and abs(float(r["fPOIncl"] or 0) - po) < _SAME]
    notes: List[str] = []

    # Price batches (price-list prices)
    if list_id and not any(r["PriceListId"] == list_id for r in others):
        hits = db.execute(text("""
            SELECT C.idChange, B.idBatch, B.cStatus
            FROM [SOAssistant].dbo._tb_SOPriceChange C
            JOIN [SOAssistant].dbo._tb_SOPriceBatch B ON B.idBatch = C.idBatch
            WHERE C.iPriceListID = :l AND C.iStockID = :s AND C.dtAppliedAt IS NULL
              AND B.cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
              AND ABS(C.fNewPriceIncl - :p) < :eq"""),
            {"l": int(list_id), "s": stock_id, "p": po, "eq": _SAME}).mappings().all()
        for h in hits:
            bid = int(h["idBatch"])
            if h["cStatus"] != "DRAFT":
                notes.append(f"Price batch #{bid} is {h['cStatus'].lower()}: cancel it or send it back "
                             f"if it shouldn't go ahead.")
                continue
            db.execute(text("DELETE FROM [SOAssistant].dbo._tb_SOPriceChange WHERE idChange = :c"),
                       {"c": int(h["idChange"])})
            left = db.execute(text("SELECT COUNT(*) FROM [SOAssistant].dbo._tb_SOPriceChange "
                                   "WHERE idBatch = :b"), {"b": bid}).scalar()
            if left:
                pl._event(db, bid, "EDITED", username, f"{row['cStockCode']} removed: PO difference dismissed")
                db.commit()
                notes.append(f"{row['cStockCode']} taken out of draft price batch #{bid}.")
            else:
                db.commit()
                pl.delete_draft(db, bid)
                notes.append(f"Draft price batch #{bid} deleted (it only had this fix).")

    # Deal loads (deal prices), for this customer or its group
    targets = [("CUSTOMER", int(row["CustomerDC"] or 0)), ("GROUP", int(row["CustomerGroupId"] or 0))]
    for ttype, tid in targets:
        if not tid:
            continue
        key_col = "CustomerDC" if ttype == "CUSTOMER" else "CustomerGroupId"
        if any(int(r[key_col] or 0) == tid for r in others):
            continue
        hits = db.execute(text("""
            SELECT C.idChange, B.idBatch, B.cStatus
            FROM [SOAssistant].dbo._tb_SODealChange C
            JOIN [SOAssistant].dbo._tb_SODealBatch B ON B.idBatch = C.idBatch
            JOIN [SOAssistant].dbo._tb_SODealBatchTarget T ON T.idBatch = B.idBatch
            WHERE T.cTargetType = :t AND T.iTargetID = :i AND C.iStockID = :s
              AND C.cAction = 'SET' AND C.cInclExcl = 'I'
              AND B.cStatus IN ('DRAFT', 'SUBMITTED')
              AND ABS(C.fUnitPrice - :p) < :eq"""),
            {"t": ttype, "i": tid, "s": stock_id, "p": po, "eq": _SAME}).mappings().all()
        for h in hits:
            lid = int(h["idBatch"])
            if h["cStatus"] != "DRAFT":
                notes.append(f"Deal load #{lid} is waiting for approval: cancel it or send it back "
                             f"if it shouldn't go ahead.")
                continue
            db.execute(text("DELETE FROM [SOAssistant].dbo._tb_SODealChange WHERE idChange = :c"),
                       {"c": int(h["idChange"])})
            left = db.execute(text("SELECT COUNT(*) FROM [SOAssistant].dbo._tb_SODealChange "
                                   "WHERE idBatch = :b"), {"b": lid}).scalar()
            if left:
                dl._event(db, lid, "EDITED", username, f"{row['cStockCode']} removed: PO difference dismissed")
                db.commit()
                notes.append(f"{row['cStockCode']} taken out of draft deal load #{lid}.")
            else:
                db.commit()
                dl.delete_draft(db, lid)
                notes.append(f"Draft deal load #{lid} deleted (it only had this fix).")
    if notes:
        logger.info("price-review: dismiss of %s withdrew fixes: %s", row["idPriceDecision"], notes)
    return " ".join(notes)


# ---------------------------------------------------------------------------
# Fixes (2026-11-18)
# ---------------------------------------------------------------------------

def _mark_pending_fixes(db: Session, lines: List[PoDiffLine], rows) -> None:
    """Open lines whose item already has a fix on its way: a price batch for
    the customer's price list that isn't applied yet, or an open deal load
    for the customer / its group. Two small queries on our own tables."""
    keys = {}
    for r in rows:
        keys[int(r["idPriceDecision"])] = (r["PriceListId"], r["StockId"], r["CustomerDC"], r["CustomerGroupId"])
    stock_ids = sorted({k[1] for k in keys.values() if k[1]})
    if not stock_ids or not lines:
        return
    try:
        batch = db.execute(text("""
            SELECT C.iPriceListID, C.iStockID, MAX(C.idBatch) AS idBatch
            FROM [SOAssistant].dbo._tb_SOPriceChange C
            JOIN [SOAssistant].dbo._tb_SOPriceBatch B ON B.idBatch = C.idBatch
            WHERE C.dtAppliedAt IS NULL AND B.cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
              AND C.iStockID IN :s
            GROUP BY C.iPriceListID, C.iStockID""").bindparams(bindparam("s", expanding=True)),
            {"s": stock_ids}).all()
        loads = db.execute(text("""
            SELECT T.cTargetType, T.iTargetID, C.iStockID, MAX(B.idBatch) AS idBatch
            FROM [SOAssistant].dbo._tb_SODealChange C
            JOIN [SOAssistant].dbo._tb_SODealBatch B ON B.idBatch = C.idBatch
            JOIN [SOAssistant].dbo._tb_SODealBatchTarget T ON T.idBatch = B.idBatch
            WHERE B.cStatus IN ('DRAFT', 'SUBMITTED') AND C.iStockID IN :s
            GROUP BY T.cTargetType, T.iTargetID, C.iStockID""").bindparams(bindparam("s", expanding=True)),
            {"s": stock_ids}).all()
    except Exception:  # noqa: BLE001 — deal tables not created yet
        db.rollback()
        logger.exception("price-review: pending fixes lookup failed")
        return
    by_list = {(int(a), int(b)): int(c) for a, b, c in batch}
    by_target = {(t, int(i), int(s)): int(b) for t, i, s, b in loads}
    for l in lines:
        k = keys.get(l.id)
        if not k or not k[1]:
            continue
        if k[0]:
            l.pending_batch_id = by_list.get((int(k[0]), int(k[1])))
        l.pending_load_id = by_target.get(("CUSTOMER", int(k[2] or 0), int(k[1]))) or (
            by_target.get(("GROUP", int(k[3] or 0), int(k[1]))) if k[3] else None)


class FixPoRequest(BaseModel):
    line_ids: List[int]


@router.post("/po-differences/fix")
def fix_po_lines(
    payload: FixPoRequest,
    db: Session = Depends(get_db),
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
):
    """"Our price is wrong": set it to the PO price, through the normal
    approval. Lines priced from the PRICE LIST -> one draft price batch
    (effective today; at most 8 lists per batch). Lines priced from a DEAL ->
    a draft deal load per customer / group (from today to the deal's current
    expiry), when the user may draft deals. The line leaves "to fix" once
    the batch / load is approved and ours equals the PO."""
    from services import deals as dl
    from services import price_alerts as pa
    from services import price_lists as pl

    wanted = set(payload.line_ids)
    if not wanted:
        raise HTTPException(400, "Tick at least one line.")
    report = po_differences(all_pos=False, db=db)
    rows = {int(r["idPriceDecision"]): r for r in db.execute(text(OPEN_LINES_SQL)).mappings().all()}
    lines = [l for l in report.lines if l.id in wanted and l.status == "PROBLEM"]
    if not lines:
        raise HTTPException(409, "These lines are no longer open: refresh.")
    today = date.today()
    skipped, list_changes, deal_groups = [], {}, {}
    for l in sorted(lines, key=lambda x: x.id):
        r = rows.get(l.id)
        if not r or not r["StockId"]:
            skipped.append({"stock_code": l.stock_code, "reason": "item not found"})
            continue
        if "Deal" in (l.source_now or ""):
            if "deals.draft" not in rights:
                skipped.append({"stock_code": l.stock_code,
                                "reason": f"priced by a {l.source_now.lower()}: needs the deals right"})
                continue
            if l.source_now == "Customer Deal":
                target = ("CUSTOMER", int(r["CustomerDC"]))
            else:
                target = ("GROUP", int(r["CustomerGroupId"] or 0))
            if not target[1]:
                skipped.append({"stock_code": l.stock_code, "reason": "customer has no group"})
                continue
            # Same dates as the deal being corrected: from its start (today
            # once that has passed) to its expiry. Starting today regardless
            # would add a deal price before a future deal starts (2026-12-08).
            eff = max(date.fromisoformat(l.deal_from), today) if l.deal_from else today
            exp = date.fromisoformat(l.deal_to) if l.deal_to else today
            deal_groups.setdefault(target, {})[int(r["StockId"])] = (l.po_price, eff, max(exp, eff))
        else:
            if not r["PriceListId"]:
                skipped.append({"stock_code": l.stock_code, "reason": "customer has no price list"})
                continue
            # latest line wins when the same item + list appears twice
            list_changes[(int(r["PriceListId"]), int(r["StockId"]))] = {
                "price_list_id": int(r["PriceListId"]), "stock_id": int(r["StockId"]),
                "entered_as": "U", "entered_price": l.po_price, "adjust_pct": None,
                "stock_code": l.stock_code,
            }

    batch_ids, load_ids = [], []
    # No customer Prop Doc for these: the customer's PO is the proof (2026-12-10).
    pos = sorted({f"{l.customer_account} PO {l.po_number}" for l in lines if l.po_number})
    reason = ("Fix Our Price from the customer's PO: " + ", ".join(pos))[:200] if pos else "Fix Our Price from the customer's PO"
    if list_changes:
        rows_ = list(list_changes.values())
        for chunk in pa.chunk_by_lists(rows_):
            list_ids = []
            for c in chunk:
                if c["price_list_id"] not in list_ids:
                    list_ids.append(c["price_list_id"])
            desc = "PO price fix"
            bid = pl.create_batch(db, username, desc, today, list_ids)
            try:
                pl.save_batch(db, bid, username, desc, today, list_ids, "Prices set to the customer's PO price",
                              [{k: v for k, v in c.items() if k != "stock_code"} for c in chunk])
            except HTTPException:
                pl.delete_draft(db, bid)
                raise
            # Only the ticked lines' prices can change in it (2026-12-14, as
            # the warehouse fix): no other lists or items.
            pl.set_fix_scope(db, bid, [(c["price_list_id"], c["stock_id"]) for c in chunk])
            proposals.set_no_proposal_reason(db, "PRICE", bid, reason)
            batch_ids.append(bid)
    for (ttype, tid), items in deal_groups.items():
        eff = min(f for _, f, _ in items.values())
        exp = max(e for _, _, e in items.values())
        lid = dl.create_batch(db, username, "PO price fix", eff, exp, "I",
                              [{"target_type": ttype, "target_id": tid}])
        dl.save_batch(db, lid, username, "PO price fix", eff, exp, "I", None,
                      [{"target_type": ttype, "target_id": tid}],
                      [{"stock_id": sid, "action": "SET", "eff": f, "exp": e,
                        "entered_as": "U", "incl_excl": "I", "entered_price": p}
                       for sid, (p, f, e) in items.items()])
        proposals.set_no_proposal_reason(db, "DEAL", lid, reason)
        load_ids.append(lid)
    return {"batch_ids": batch_ids, "load_ids": load_ids, "skipped": skipped}


class BrokenRowKey(BaseModel):
    price_list_id: int
    stock_id: int
    whse_id: int


class FixBrokenRequest(BaseModel):
    rows: List[BrokenRowKey]
    keep: str = "EXCL"     # EXCL: correct the incl from the excl; INCL: correct the excl from the incl


FIX_LOG = "[SOAssistant].dbo._tb_SOPriceRowFixLog"


@router.post("/broken-rows/fix", dependencies=[Depends(require_right("pricing.approve"))])
def fix_broken_rows(payload: FixBrokenRequest, db: Session = Depends(get_db),
                    username: str = Depends(get_current_user)):
    """Correct broken price-list rows straight in Evolution (no batch: it's a
    data correction, not a price decision). keep=EXCL sets incl = excl + VAT
    (5 dp, rounded down) — the price the app already charges; keep=INCL sets
    excl = incl less VAT (5 dp, rounded down). Each row is re-checked first
    and logged (old + new) in _tb_SOPriceRowFixLog."""
    from services.pricing import floor5

    keep = (payload.keep or "").upper()
    if keep not in ("EXCL", "INCL"):
        raise HTTPException(400, "keep must be EXCL or INCL")
    if not payload.rows:
        raise HTTPException(400, "Tick at least one row.")
    fixed, skipped = 0, 0
    try:
        for k in payload.rows:
            r = db.execute(text("""
                SELECT PR.fExclPrice, PR.fInclPrice, PN.cName, WH.Code AS Whse, STK.Code AS StockCode,
                       (SELECT TOP 1 TX.TaxRate FROM dbo._etblStockDetails DET
                        JOIN dbo.TaxRate TX ON TX.idTaxRate = DET.TTInvID
                        WHERE DET.StockID = PR.iStockID AND DET.WhseID < 1) AS TaxRate
                FROM dbo._etblPriceListPrices PR WITH (UPDLOCK)
                JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = PR.iPriceListNameID
                JOIN dbo.WhseMst WH ON WH.WhseLink = PR.iWarehouseID
                JOIN dbo.StkItem STK ON STK.StockLink = PR.iStockID
                WHERE PR.iPriceListNameID = :l AND PR.iStockID = :s AND PR.iWarehouseID = :w
            """), {"l": k.price_list_id, "s": k.stock_id, "w": k.whse_id}).mappings().first()
            if not r:
                skipped += 1
                continue
            excl, incl, rate = float(r["fExclPrice"] or 0), float(r["fInclPrice"] or 0), float(r["TaxRate"] or 0)
            correct_incl = floor5(excl * (1 + rate / 100))
            if excl <= 0 or abs(incl - correct_incl) <= 0.02:
                skipped += 1               # fixed meanwhile / no excl to work from
                continue
            if keep == "EXCL":
                new_excl, new_incl = excl, correct_incl
            else:
                if incl <= 0:
                    skipped += 1
                    continue
                new_excl, new_incl = floor5(incl * 100 / (100 + rate)), incl
            db.execute(text("""
                UPDATE dbo._etblPriceListPrices SET fExclPrice = :e, fInclPrice = :i
                WHERE iPriceListNameID = :l AND iStockID = :s AND iWarehouseID = :w
            """), {"e": new_excl, "i": new_incl, "l": k.price_list_id, "s": k.stock_id, "w": k.whse_id})
            db.execute(text(f"""
                INSERT INTO {FIX_LOG} (iPriceListID, iStockID, iWarehouseID, cPriceListName, cStockCode, cWhseCode,
                    fOldExcl, fOldIncl, fNewExcl, fNewIncl, fTaxRate, cKeep, cBy)
                VALUES (:l, :s, :w, :pn, :sc, :wc, :oe, :oi, :ne, :ni, :t, :k, :u)
            """), {"l": k.price_list_id, "s": k.stock_id, "w": k.whse_id, "pn": r["cName"][:50],
                   "sc": r["StockCode"][:20], "wc": r["Whse"][:20], "oe": excl, "oi": incl,
                   "ne": new_excl, "ni": new_incl, "t": rate, "k": keep, "u": (username or "")[:50]})
            fixed += 1
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("price-review: broken row fix failed")
        raise
    logger.info("price-review: %s fixed %s broken price-list rows (keep %s)", username, fixed, keep)
    return {"fixed": fixed, "skipped": skipped}


# The Price Alerts card badge (services/alert_counts.py): from-scratch counts
# for when the ones stored by the endpoints above are older than 15 min.
alert_counts.register("broken", lambda db: len(broken_rows(db=db)))
alert_counts.register("po", lambda db: len(po_differences(all_pos=False, db=db).lines))
