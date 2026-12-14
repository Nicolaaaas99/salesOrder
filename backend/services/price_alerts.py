"""Price Alerts (Pricing tab) — everything charged or set up at the wrong price.

  * Open orders on the wrong price   — Unprocessed sales orders (DocState 1).
  * Invoiced at the wrong price      — Archived sales orders WITH an invoice
    number (DocState 4, InvNumber <> ''), at the processed quantity. A split
    order's copy also reaches DocState 4 but has no invoice number and repeats
    the original's processed quantities (checked 2026-11-17), so it's skipped.
    Over- AND undercharges are listed; a supervisor marks each line credited
    (credit note number) or closed (reason) -> _tb_SOPriceInvoiceAlert, which
    also holds what a later step needs to create the credit note in Evolution.
  * Warehouse price differences      — the same price list + item priced
    differently in 01.HOF_MAK and 01.HOF_POL. "Fix" creates draft price
    batches (effective today) so the fix goes through the normal, logged update.

The RIGHT price of an order line = the latest SCHEDULED / APPLIED batch change
for the customer's price list + item with an effective date on or before the
order's delivery date (latest effective date, then latest scheduled — the same
order as _sp_SOApplyScheduledPrices). Lines with a customer deal at that date
are skipped (a deal beats the price list). Only items that have been through a
price batch are checked: there's no record of the right price before that.

Also listed: lines that took a price from a batch that was later CANCELLED or
taken back to DRAFT (from _tb_SOPriceScheduledUse) and differ from Evolution's
price in their warehouse, when no other batch covers them.

DEALS (2026-12-06): lines where a volume discount deal covers the delivery
date but the order isn't at the deal price (e.g. captured before the deal was
approved, or the deal changed after). The right deal is picked as the price
resolver does (customer deal before group deal, then the latest start, then
the newest line). Checked from the day this app first wrote a deal, so older
history isn't listed. Differences under half a cent are ignored: Evolution
rounds a derived deal price half-up (25.00) where the app truncates
(24.99999), and that isn't a wrong price.

PERFORMANCE: on a supervisor's click only (no timers). The orders are
collected first (customers on the batches' price lists, delivery date window)
into a table variable, then one set-based join to their lines.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Dict, Iterable, List, Literal, Optional

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from services import price_lists as pl
from services import pricing_whse, proposals

logger = logging.getLogger(__name__)

T_ALERT = "[SOAssistant].dbo._tb_SOPriceInvoiceAlert"
T_BATCH, T_LIST, T_CHANGE, T_USE = pl.T_BATCH, pl.T_LIST, pl.T_CHANGE, pl.T_USE
T_DEAL_LOG = "[SOAssistant].dbo._tb_SODealWriteLog"

Kind = Literal["open", "invoiced"]
DEFAULT_INVOICED_DAYS = 90
MAX_INVOICED_DAYS = 400
PRICE_EPS = 0.00001

_STATE = {
    "open": "N.DocState = 1",
    # Invoiced: the archived original with its invoice number (not split copies).
    "invoiced": "N.DocState = 4 AND N.InvNumber > ''",
}
_QTY = {"open": "L.fQuantity", "invoiced": "L.fQtyProcessed"}

# The orders' deals, collected ONCE from the deals view for the customers in
# @orders (2026-12-14). Checking the view per order line instead cost ~370k
# reads on the dev copy (it re-derived every deal's tax-inclusive price for
# each line); the table variable makes it ~1k.
_ORDER_DEALS = """
DECLARE @deals TABLE (DCLink INT, iStockID INT, dEffDate DATETIME, dExpDate DATETIME, DealType VARCHAR(20),
                      fPriceDiscIncl FLOAT, fPriceDiscExcl FLOAT, iVDLnID INT,
                      INDEX ix CLUSTERED (DCLink, iStockID));
INSERT INTO @deals
SELECT AD.DCLink, AD.iStockID, AD.dEffDate, AD.dExpDate, AD.DealType, AD.fPriceDiscIncl, AD.fPriceDiscExcl, AD.iVDLnID
FROM [SOAssistant].dbo._vw_SOActiveDeals AD
WHERE AD.DCLink IN (SELECT DCLink FROM @orders) AND AD.dExpDate >= @from;
"""

_NO_ORDER_DEAL = """
  AND NOT EXISTS (
      SELECT 1 FROM @deals AD
      WHERE AD.DCLink = O.DCLink AND AD.iStockID = L.iStockCodeID
        AND AD.dEffDate <= O.DeliveryDate AND AD.dExpDate >= O.DeliveryDate)"""

_DEAL = """
  AND NOT EXISTS (
      SELECT 1 FROM [SOAssistant].dbo._vw_SOActiveDeals AD
      WHERE AD.DCLink = {dc} AND AD.iStockID = L.iStockCodeID
        AND AD.dEffDate <= {dd} AND AD.dExpDate >= {dd})"""

_APPLICABLE = f"""
    SELECT TOP 1 C.idChange, C.idBatch, C.fNewPriceIncl, C.fNewPriceExcl
    FROM {T_CHANGE} C
    JOIN {T_BATCH} B ON B.idBatch = C.idBatch
    WHERE C.iPriceListID = {{pl}} AND C.iStockID = L.iStockCodeID
      AND B.cStatus IN ('SCHEDULED', 'APPLIED') AND B.dEffectiveDate <= {{dd}}
    ORDER BY B.dEffectiveDate DESC, B.dtScheduledAt DESC, C.idChange DESC"""

_LINE_COLS = """
       L.idInvoiceLines AS line_id, L.iStockCodeID AS stock_id,
       LTRIM(RTRIM(STK.Code)) AS stock_code, LTRIM(RTRIM(STK.Description_1)) AS description,
       L.iWarehouseID AS whse_id, W.Code AS whse,
       {qty} AS qty, L.fUnitPriceIncl AS ch_incl, L.fUnitPriceExcl AS ch_excl, L.fTaxRate AS tax_rate,
       A.cStatus AS a_status, A.cCreditNoteNo AS a_cn, A.cNote AS a_note, A.cBy AS a_by, A.dtAt AS a_at"""

_DIFFERS = """
  AND ABS(CASE WHEN {ti} = 1 THEN L.fUnitPriceIncl - {ei} ELSE L.fUnitPriceExcl - {ee} END) >= 0.00001"""


def _batch_sql() -> str:
    """Orders whose price differs from the batch price for their delivery date."""
    return f"""
SET NOCOUNT ON;
DECLARE @from DATE = (SELECT MIN(B.dEffectiveDate) FROM {T_BATCH} B
                      WHERE B.cStatus IN ('SCHEDULED', 'APPLIED') {{batch_b}});
IF @from IS NULL SET @from = '9999-12-31';
IF @from < :floor SET @from = :floor;
DECLARE @lists TABLE (iPriceListID INT PRIMARY KEY);
INSERT INTO @lists
SELECT DISTINCT C.iPriceListID FROM {T_CHANGE} C JOIN {T_BATCH} B ON B.idBatch = C.idBatch
WHERE B.cStatus IN ('SCHEDULED', 'APPLIED') {{batch_c}};
DECLARE @orders TABLE (AutoIndex INT PRIMARY KEY, OrderNum VARCHAR(50), InvNumber VARCHAR(50),
                       InvDate DATE, DeliveryDate DATE, TaxInclusive BIT, DCLink INT,
                       Account VARCHAR(50), Name VARCHAR(100), PriceListID INT);
INSERT INTO @orders
SELECT N.AutoIndex, N.OrderNum, N.InvNumber, CAST(N.InvDate AS date), CAST(N.DeliveryDate AS date),
       N.TaxInclusive, CL.DCLink, LTRIM(RTRIM(CL.Account)), CL.Name, CL.iARPriceListNameID
FROM dbo.InvNum N
JOIN dbo.Client CL ON CL.DCLink = N.AccountID
JOIN @lists LS ON LS.iPriceListID = CL.iARPriceListNameID
WHERE N.DocType = 4 AND {{state}} AND {{scope}};
{_ORDER_DEALS}
SELECT 'batch' AS source, O.AutoIndex AS order_id, O.OrderNum AS order_num,
       O.InvNumber AS invoice_num, O.InvDate AS invoice_date, O.DeliveryDate AS delivery_date,
       O.TaxInclusive AS tax_inclusive, O.Account AS account, O.Name AS customer,
       PL.cPriceListName AS price_list,{_LINE_COLS},
       X.fNewPriceIncl AS ex_incl, X.fNewPriceExcl AS ex_excl, X.idChange AS change_id, X.idBatch AS batch_id
FROM @orders O
JOIN dbo._btblInvoiceLines L ON L.iInvoiceID = O.AutoIndex
CROSS APPLY ({_APPLICABLE.format(pl="O.PriceListID", dd="O.DeliveryDate")}) X
JOIN {T_LIST} PL ON PL.idBatch = X.idBatch AND PL.iPriceListID = O.PriceListID
JOIN dbo.StkItem STK ON STK.StockLink = L.iStockCodeID
LEFT JOIN dbo.WhseMst W ON W.WhseLink = L.iWarehouseID
LEFT JOIN {T_ALERT} A ON A.iInvoiceLineID = L.idInvoiceLines
WHERE {{qty}} > 0 {{batch_x}}{_NO_ORDER_DEAL}{_DIFFERS.format(ti="O.TaxInclusive", ei="X.fNewPriceIncl", ee="X.fNewPriceExcl")}
ORDER BY O.DeliveryDate, O.OrderNum, STK.Code;
"""


# Half a cent: Evolution rounds derived deal prices half-up, the app truncates.
DEAL_EPS = 0.005


def _deal_sql() -> str:
    """Orders whose price differs from the deal running on their delivery date."""
    return f"""
SET NOCOUNT ON;
DECLARE @from DATE = (SELECT MIN(CAST(G.dtAt AS date)) FROM {T_DEAL_LOG} G
                      WHERE G.cAction IN ('ADD', 'SPLIT', 'END', 'MOVE', 'SHORTEN', 'DELETE'));
IF @from IS NULL SET @from = '9999-12-31';
IF @from < :floor SET @from = :floor;
DECLARE @orders TABLE (AutoIndex INT PRIMARY KEY, OrderNum VARCHAR(50), InvNumber VARCHAR(50),
                       InvDate DATE, DeliveryDate DATE, TaxInclusive BIT, DCLink INT,
                       Account VARCHAR(50), Name VARCHAR(100));
INSERT INTO @orders
SELECT N.AutoIndex, N.OrderNum, N.InvNumber, CAST(N.InvDate AS date), CAST(N.DeliveryDate AS date),
       N.TaxInclusive, CL.DCLink, LTRIM(RTRIM(CL.Account)), CL.Name
FROM dbo.InvNum N
JOIN dbo.Client CL ON CL.DCLink = N.AccountID
WHERE N.DocType = 4 AND {{state}} AND {{scope}};
{_ORDER_DEALS}
-- Only customers with a deal: the rest can't be off their deal price.
DELETE O FROM @orders O WHERE NOT EXISTS (SELECT 1 FROM @deals D WHERE D.DCLink = O.DCLink);

SELECT 'deal' AS source, O.AutoIndex AS order_id, O.OrderNum AS order_num,
       O.InvNumber AS invoice_num, O.InvDate AS invoice_date, O.DeliveryDate AS delivery_date,
       O.TaxInclusive AS tax_inclusive, O.Account AS account, O.Name AS customer,
       X.DealType AS price_list,{_LINE_COLS},
       X.fPriceDiscIncl AS ex_incl, X.fPriceDiscExcl AS ex_excl,
       CAST(NULL AS INT) AS change_id, CAST(NULL AS INT) AS batch_id
FROM @orders O
JOIN dbo._btblInvoiceLines L ON L.iInvoiceID = O.AutoIndex
CROSS APPLY (
    SELECT TOP 1 AD.DealType, AD.fPriceDiscIncl, AD.fPriceDiscExcl
    FROM @deals AD
    WHERE AD.DCLink = O.DCLink AND AD.iStockID = L.iStockCodeID
      AND AD.dEffDate <= O.DeliveryDate AND AD.dExpDate >= O.DeliveryDate
    ORDER BY CASE AD.DealType WHEN 'Customer Deal' THEN 1 ELSE 2 END, AD.dEffDate DESC, AD.iVDLnID DESC) X
JOIN dbo.StkItem STK ON STK.StockLink = L.iStockCodeID
LEFT JOIN dbo.WhseMst W ON W.WhseLink = L.iWarehouseID
LEFT JOIN {T_ALERT} A ON A.iInvoiceLineID = L.idInvoiceLines
WHERE {{qty}} > 0
  AND ABS(CASE WHEN O.TaxInclusive = 1 THEN L.fUnitPriceIncl - X.fPriceDiscIncl
               ELSE L.fUnitPriceExcl - X.fPriceDiscExcl END) >= {DEAL_EPS}
ORDER BY O.DeliveryDate, O.OrderNum, STK.Code;
"""


def _cancelled_sql() -> str:
    """Orders that took a price from a batch later cancelled / back to draft,
    not covered by another batch, and different from Evolution's price in
    the line's warehouse."""
    return f"""
SELECT 'cancelled' AS source, N.AutoIndex AS order_id, N.OrderNum AS order_num,
       N.InvNumber AS invoice_num, CAST(N.InvDate AS date) AS invoice_date,
       CAST(N.DeliveryDate AS date) AS delivery_date, N.TaxInclusive AS tax_inclusive,
       LTRIM(RTRIM(CL.Account)) AS account, CL.Name AS customer,
       PN.cName AS price_list,{_LINE_COLS},
       P.fInclPrice AS ex_incl, P.fExclPrice AS ex_excl, UC.idChange AS change_id, UC.idBatch AS batch_id
FROM (SELECT U.cOrderNum, C.iPriceListID, C.iStockID, MAX(C.idChange) AS idChange, MAX(C.idBatch) AS idBatch
      FROM {T_USE} U
      JOIN {T_CHANGE} C ON C.idChange = U.idChange
      JOIN {T_BATCH} B ON B.idBatch = C.idBatch
      WHERE B.cStatus IN ('DRAFT', 'SUBMITTED', 'CANCELLED') {{batch_c}}
      GROUP BY U.cOrderNum, C.iPriceListID, C.iStockID) UC
JOIN dbo.InvNum N ON N.DocType = 4 AND N.OrderNum = UC.cOrderNum COLLATE DATABASE_DEFAULT
JOIN dbo.Client CL ON CL.DCLink = N.AccountID
JOIN dbo._btblInvoiceLines L ON L.iInvoiceID = N.AutoIndex AND L.iStockCodeID = UC.iStockID
JOIN dbo._etblPriceListPrices P ON P.iPriceListNameID = UC.iPriceListID
                               AND P.iStockID = L.iStockCodeID AND P.iWarehouseID = L.iWarehouseID
JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = UC.iPriceListID
JOIN dbo.StkItem STK ON STK.StockLink = L.iStockCodeID
LEFT JOIN dbo.WhseMst W ON W.WhseLink = L.iWarehouseID
LEFT JOIN {T_ALERT} A ON A.iInvoiceLineID = L.idInvoiceLines
WHERE {{state}} AND {{qty}} > 0 AND {{scope}}
  AND NOT EXISTS ({_APPLICABLE.format(pl="UC.iPriceListID", dd="N.DeliveryDate")}){_DEAL.format(dc="CL.DCLink", dd="N.DeliveryDate")}{_DIFFERS.format(ti="N.TaxInclusive", ei="P.fInclPrice", ee="P.fExclPrice")}
ORDER BY N.DeliveryDate, N.OrderNum, STK.Code;
"""


def _early_sql() -> str:
    """2026-12-10: a batch written to Evolution on its "Update Evolution on"
    day, BEFORE its effective date. An order keyed in Evolution in between
    for a delivery before the effective date took the new price too early:
    the right price is the old one (logged per warehouse just before the
    update). Only lines with no earlier batch for that delivery (those are
    checked against the batch) and no deal. Orders delivered in the window
    only (:wf .. :wt), so the scan stays small."""
    return f"""
SELECT 'early' AS source, N.AutoIndex AS order_id, N.OrderNum AS order_num,
       N.InvNumber AS invoice_num, CAST(N.InvDate AS date) AS invoice_date,
       CAST(N.DeliveryDate AS date) AS delivery_date, N.TaxInclusive AS tax_inclusive,
       LTRIM(RTRIM(CL.Account)) AS account, CL.Name AS customer,
       PN.cName AS price_list,{_LINE_COLS},
       EA.fOldPriceIncl AS ex_incl, EA.fOldPriceExcl AS ex_excl, EA.idChange AS change_id, EA.idBatch AS batch_id
FROM dbo.InvNum N
JOIN dbo.Client CL ON CL.DCLink = N.AccountID
JOIN dbo._btblInvoiceLines L ON L.iInvoiceID = N.AutoIndex
JOIN dbo.StkItem STK ON STK.StockLink = L.iStockCodeID
JOIN dbo.WhseMst W ON W.WhseLink = L.iWarehouseID
LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = CL.iARPriceListNameID
LEFT JOIN {T_ALERT} A ON A.iInvoiceLineID = L.idInvoiceLines
CROSS APPLY (
    SELECT TOP 1 C.idChange, C.idBatch, G.fOldPriceIncl, G.fOldPriceExcl
    FROM {T_BATCH} B
    JOIN {T_CHANGE} C ON C.idBatch = B.idBatch AND C.iPriceListID = CL.iARPriceListNameID
                     AND C.iStockID = L.iStockCodeID
    JOIN {pl.T_LOG} G ON G.idChange = C.idChange AND G.cWhseCode = W.Code COLLATE DATABASE_DEFAULT
    WHERE B.cStatus IN ('SCHEDULED', 'APPLIED') AND B.dEvoDate < B.dEffectiveDate
      AND B.dEffectiveDate > CAST(N.DeliveryDate AS date) AND C.cApplyResult = 'APPLIED'
    ORDER BY B.dEffectiveDate, C.idChange) EA
WHERE N.DocType = 4 AND {{state}} AND {{qty}} > 0 AND {{scope}}
  AND N.DeliveryDate >= :wf AND N.DeliveryDate < :wt
  AND NOT EXISTS ({_APPLICABLE.format(pl="CL.iARPriceListNameID", dd="N.DeliveryDate")}){_DEAL.format(dc="CL.DCLink", dd="N.DeliveryDate")}{_DIFFERS.format(ti="N.TaxInclusive", ei="EA.fOldPriceIncl", ee="EA.fOldPriceExcl")}
ORDER BY N.DeliveryDate, N.OrderNum, STK.Code;
"""


def _early_window(db: Session, floor: date):
    """(first update day, last effective date) of batches written to
    Evolution early, or None — then there's nothing to check."""
    r = db.execute(text(
        f"""
        SELECT MIN(dEvoDate), MAX(dEffectiveDate) FROM {T_BATCH}
        WHERE cStatus IN ('SCHEDULED', 'APPLIED') AND dEvoDate < dEffectiveDate AND dEffectiveDate > :f
          AND EXISTS (SELECT 1 FROM {T_CHANGE} C WHERE C.idBatch = {T_BATCH}.idBatch AND C.cApplyResult = 'APPLIED')
        """), {"f": floor}).first()
    return (r[0], r[1]) if r and r[0] else None


# ---------------------------------------------------------------------------
# Pure helpers (unit-tested)
# ---------------------------------------------------------------------------

def line_difference(qty: float, charged_incl: float, expected_incl: float) -> float:
    """qty x (charged - right price), incl VAT, to the cent. > 0 = the
    customer was charged too much (credit note); < 0 = too little."""
    return round(float(qty) * (float(charged_incl) - float(expected_incl)) + 0.0, 2)


def _cents(x) -> Decimal:
    """Half-up to the cent, as Evolution rounds a line (never float banker's rounding)."""
    return Decimal(str(x)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def line_total(qty: float, unit_excl: float, unit_incl: float, tax_rate: float, tax_inclusive: bool) -> dict:
    """A line's total the way Evolution works it out (2026-12-14):
      exclusive order: excl = qty x unit excl, to the cent; VAT = excl x rate,
                       to the cent; incl = excl + VAT
      inclusive order: incl = qty x unit incl, to the cent
    Each rounded half-up per line (seen on BOX005 305 x 30 = 869.57 + 130.44).
    Pure (tested)."""
    q = Decimal(str(qty))
    if tax_inclusive:
        incl = _cents(q * Decimal(str(unit_incl)))
        return {"excl": None, "vat": None, "incl": float(incl)}
    excl = _cents(q * Decimal(str(unit_excl)))
    vat = _cents(excl * Decimal(str(tax_rate)) / Decimal(100))
    return {"excl": float(excl), "vat": float(vat), "incl": float(excl + vat)}


def money_difference(qty, ch_excl, ch_incl, ex_excl, ex_incl, tax_rate, tax_inclusive) -> tuple:
    """(charged line, expected line, difference incl): the difference that
    reaches the invoice. Unit prices that differ only past the cent (e.g.
    9.21667 vs 9.21666 x 6 = R55,30 both ways) give 0: not an alert."""
    ch = line_total(qty, ch_excl, ch_incl, tax_rate, tax_inclusive)
    ex = line_total(qty, ex_excl, ex_incl, tax_rate, tax_inclusive)
    return ch, ex, round(ch["incl"] - ex["incl"], 2)


def fix_price(mak: float, pol: float, use: str) -> float:
    """The price both warehouses get. A zero price is a MISSING price, never
    a choice: when one warehouse is 0 the other's price is used whatever was
    picked (MAK 0 / POL 49.50 -> 49.50 for MAK, POL, higher and lower)."""
    if use not in ("MAK", "POL", "HIGHER", "LOWER"):
        raise ValueError(f"Unknown choice {use!r}")
    mak, pol = float(mak or 0), float(pol or 0)
    if mak <= 0 or pol <= 0:
        return max(mak, pol)
    if use == "MAK":
        return mak
    if use == "POL":
        return pol
    if use == "HIGHER":
        return max(mak, pol)
    return min(mak, pol)


def chunk_by_lists(rows: List[dict], max_lists: int = pl.MAX_LISTS_PER_BATCH) -> List[List[dict]]:
    """Group fix rows into batches of at most `max_lists` price lists each
    (a list's rows always stay together)."""
    by_list: Dict[int, List[dict]] = {}
    for r in rows:
        by_list.setdefault(int(r["price_list_id"]), []).append(r)
    ids = sorted(by_list, key=lambda i: by_list[i][0].get("price_list") or "")
    return [[r for lid in ids[i:i + max_lists] for r in by_list[lid]]
            for i in range(0, len(ids), max_lists)]


# ---------------------------------------------------------------------------
# Orders on the wrong price
# ---------------------------------------------------------------------------

def _f(v) -> Optional[float]:
    return float(v) if v is not None else None


def _row_out(r) -> dict:
    qty = float(r["qty"] or 0)
    ch, ex = float(r["ch_incl"] or 0), float(r["ex_incl"] or 0)
    ch_excl, ex_excl = float(r["ch_excl"] or 0), float(r["ex_excl"] or 0)
    rate = float(r["tax_rate"] or 0)
    ch_line, ex_line, diff = money_difference(qty, ch_excl, ch, ex_excl, ex, rate, bool(r["tax_inclusive"]))
    return {
        "source": r["source"],
        "order_id": int(r["order_id"]), "order_num": r["order_num"],
        "invoice_num": r["invoice_num"] or None, "invoice_date": pl._iso(r["invoice_date"]),
        "delivery_date": pl._iso(r["delivery_date"]),
        "tax_inclusive": bool(r["tax_inclusive"]),
        "account": r["account"], "customer": r["customer"] or "", "price_list": r["price_list"],
        "line_id": int(r["line_id"]), "stock_id": int(r["stock_id"]),
        "stock_code": r["stock_code"], "description": r["description"] or "",
        "warehouse_id": int(r["whse_id"] or 0), "warehouse": r["whse"] or "",
        "qty": qty, "tax_rate": float(r["tax_rate"] or 0),
        "charged": round(ch, 5), "charged_excl": round(float(r["ch_excl"] or 0), 5),
        "expected": round(ex, 5), "expected_excl": round(float(r["ex_excl"] or 0), 5),
        # What reaches the invoice (2026-12-14): each side's line total as
        # Evolution works it out, and their difference incl VAT. The screen
        # shows the working; a 0,00 difference isn't listed.
        "charged_line": ch_line, "expected_line": ex_line,
        "line_difference": diff,
        "change_id": int(r["change_id"]) if r["change_id"] is not None else None,
        "batch_id": int(r["batch_id"]) if r["batch_id"] is not None else None,
        "status": r["a_status"], "credit_note_no": r["a_cn"], "note": r["a_note"],
        "closed_by": r["a_by"], "closed_at": pl._iso(r["a_at"]),
    }


PRICE_ALERT_SECTIONS = ("open", "invoiced", "warehouse", "broken", "po")


def order_count(rows: Iterable[dict], open_only: bool = False) -> int:
    """Orders in an alert list, counted as the page groups them
    (PriceAlertParts.groupAlertLines: per invoice number, else order number).
    open_only: invoices with at least one line not credited / closed."""
    return len({r["invoice_num"] or r["order_num"] for r in rows
                if not (open_only and r.get("status"))})


GROUP_CHUNK = 1000  # accounts per lookup: SQL Server allows ~2100 parameters


def add_corp_groups(db: Session, rows: List[dict]) -> List[dict]:
    """Tag each row with its customer's corporate group (2026-12-14), so the
    Invoiced tab can show Corp Group -> Customer -> invoices. One small
    Client lookup by the accounts in the list; blank group = 'Non Corporate'."""
    from services.order_import.store import customer_groups
    accounts = sorted({r["account"] for r in rows if r.get("account")})
    groups: dict = {}
    for i in range(0, len(accounts), GROUP_CHUNK):
        groups.update(customer_groups(db, accounts[i:i + GROUP_CHUNK]))
    for r in rows:
        r["corp_group"] = groups.get(r.get("account"), ("", "Non Corporate"))[1]
    return rows


def order_alerts(db: Session, kind: Kind, batch_id: Optional[int] = None,
                 days: int = DEFAULT_INVOICED_DAYS, order_ids: Optional[Iterable[int]] = None,
                 include_closed: bool = False) -> List[dict]:
    """Order lines charged a different price than they should have.
    open: every unprocessed order from the earliest batch's effective date.
    invoiced: invoices delivered in the last `days` days (or `order_ids`)."""
    if kind not in _STATE:
        raise HTTPException(400, f"Unknown alert kind {kind!r}")
    days = max(1, min(int(days or DEFAULT_INVOICED_DAYS), MAX_INVOICED_DAYS))
    floor = date(1900, 1, 1) if kind == "open" else date.today() - timedelta(days=days)
    ids = sorted({int(i) for i in order_ids}) if order_ids is not None else None
    if ids is not None and not ids:
        return []
    params: dict = {"floor": floor}
    bp = []
    if ids is not None:
        scope_b, scope_c = "N.AutoIndex IN :ids", "N.AutoIndex IN :ids"
        params["ids"] = ids
        bp.append(bindparam("ids", expanding=True))
    else:
        scope_b, scope_c = "N.DeliveryDate >= @from", "N.DeliveryDate >= :floor"
    if batch_id is not None:
        params["b"] = int(batch_id)
        f_b, f_c, f_x = "AND B.idBatch = :b", "AND C.idBatch = :b", "AND X.idBatch = :b"
    else:
        f_b = f_c = f_x = ""
    fmt = {"state": _STATE[kind], "qty": _QTY[kind]}
    sql_a = _batch_sql().format(batch_b=f_b, batch_c=f_c, batch_x=f_x, scope=scope_b, **fmt)
    sql_b = _cancelled_sql().format(batch_c=f_c, scope=scope_c, **fmt)
    rows = list(db.execute(text(sql_a).bindparams(*bp), params).mappings().all())
    rows += db.execute(text(sql_b).bindparams(*bp), params).mappings().all()
    if batch_id is None:
        # Deals aren't part of a price batch: only on the full lists.
        sql_d = _deal_sql().format(scope=scope_b, **fmt)
        rows += db.execute(text(sql_d).bindparams(*bp), params).mappings().all()
    # Taken the new price before its effective date (written to Evolution
    # early, 2026-12-10). Skipped unless such a batch exists.
    win = _early_window(db, floor if kind == "invoiced" else date(1900, 1, 1))
    if win is not None:
        sql_e = _early_sql().format(scope=scope_c, **fmt)
        early = db.execute(text(sql_e).bindparams(*bp), {**params, "wf": win[0], "wt": win[1]}).mappings().all()
        rows += [r for r in early if batch_id is None or int(r["batch_id"]) == int(batch_id)]
    out = [_row_out(r) for r in rows]
    # Only lines whose price changes the invoice by at least a cent
    # (2026-12-14): the SQL compares unit prices to 5 decimals, so a price
    # that differs only past the cent (Checkers EDI 9.21667 vs our 9.21666)
    # was listed with a 0,00 difference. Lines already closed stay listed.
    out = [o for o in out if o["line_difference"] != 0 or o["status"]]
    if kind == "invoiced" and not include_closed:
        out = [o for o in out if not o["status"]]
    out.sort(key=lambda o: (o["delivery_date"] or "", o["order_num"], o["stock_code"]))
    return out


def close_invoice_lines(db: Session, username: str, order_ids: List[int], line_ids: List[int],
                        status: str, credit_note_no: Optional[str], note: Optional[str]) -> int:
    """Mark invoiced lines credited (credit note number) or closed (reason).
    The lines are re-checked here, and their figures stored as a snapshot."""
    status = (status or "").upper()
    if status not in ("CREDITED", "CLOSED"):
        raise HTTPException(400, "Status must be CREDITED or CLOSED.")
    cn = (credit_note_no or "").strip()[:50] or None
    note = (note or "").strip()[:400] or None
    if status == "CREDITED" and not cn:
        raise HTTPException(400, "Enter the credit note number.")
    if status == "CLOSED" and not note:
        raise HTTPException(400, "Give a reason for closing these lines.")
    wanted = {int(i) for i in line_ids}
    if not wanted:
        raise HTTPException(400, "Pick at least one line.")
    lines = [l for l in order_alerts(db, "invoiced", order_ids=order_ids, include_closed=True)
             if l["line_id"] in wanted]
    if len(lines) != len(wanted):
        raise HTTPException(409, "Some lines are no longer at a wrong price. Refresh and try again.")
    for l in lines:
        db.execute(text(f"DELETE FROM {T_ALERT} WHERE iInvoiceLineID = :id"), {"id": l["line_id"]})
        db.execute(text(
            f"""
            INSERT INTO {T_ALERT} (iInvoiceLineID, iInvoiceID, cInvNumber, cOrderNum, iAccountID, cAccount,
                iStockID, cStockCode, iWarehouseID, fQuantity, fChargedIncl, fChargedExcl,
                fExpectedIncl, fExpectedExcl, fTaxRate, fDiffIncl, idChange, idBatch,
                cStatus, cCreditNoteNo, cNote, cBy)
            SELECT :line, :inv, :invno, :ord, N.AccountID, :acc, :stk, :code, :whse, :qty, :ci, :ce,
                   :ei, :ee, :rate, :diff, :chg, :bat, :st, :cn, :note, :u
            FROM dbo.InvNum N WHERE N.AutoIndex = :inv
            """
        ), {"line": l["line_id"], "inv": l["order_id"], "invno": (l["invoice_num"] or "")[:50],
            "ord": l["order_num"][:50], "acc": l["account"][:50], "stk": l["stock_id"],
            "code": l["stock_code"][:20], "whse": l["warehouse_id"], "qty": l["qty"],
            "ci": l["charged"], "ce": l["charged_excl"], "ei": l["expected"], "ee": l["expected_excl"],
            "rate": l["tax_rate"], "diff": l["line_difference"], "chg": l["change_id"],
            "bat": l["batch_id"], "st": status, "cn": cn, "note": note, "u": username})
    db.commit()
    return len(lines)


def reopen_invoice_lines(db: Session, line_ids: List[int]) -> int:
    ids = sorted({int(i) for i in line_ids})
    if not ids:
        return 0
    n = db.execute(text(f"DELETE FROM {T_ALERT} WHERE iInvoiceLineID IN :ids AND iCreditNoteID IS NULL")
                   .bindparams(bindparam("ids", expanding=True)), {"ids": ids}).rowcount
    db.commit()
    return int(n or 0)


# ---------------------------------------------------------------------------
# Warehouse price differences (01.HOF_MAK vs 01.HOF_POL)
# ---------------------------------------------------------------------------

# Evolution can hold TWO OR MORE rows for one price list + item + warehouse
# (editing a price sometimes adds new rows and leaves the old ones; e.g.
# Mooncloud 170: 25.60 and 31.90 in both MAK and POL). Each warehouse is
# compared as a whole (2026-12-03): its newest row, lowest and highest price.
# The same duplicates in both warehouses are NOT a difference; joining row by
# row used to pair 25.60 with 31.90 and list phantom differences, twice.
WAREHOUSE_DIFF_SQL = f"""
WITH R AS (
    SELECT P.iPriceListNameID AS L, P.iStockID AS S, P.iWarehouseID AS W, P.fInclPrice AS incl,
           rn = ROW_NUMBER() OVER (PARTITION BY P.iPriceListNameID, P.iStockID, P.iWarehouseID
                                   ORDER BY P.IDPriceListPrices DESC),
           lo = MIN(P.fInclPrice) OVER (PARTITION BY P.iPriceListNameID, P.iStockID, P.iWarehouseID),
           hi = MAX(P.fInclPrice) OVER (PARTITION BY P.iPriceListNameID, P.iStockID, P.iWarehouseID)
    FROM dbo._etblPriceListPrices P
    WHERE P.iWarehouseID IN :whse
), A AS (SELECT * FROM R WHERE rn = 1)
SELECT PN.IDPriceListName AS price_list_id, PN.cName AS price_list,
       STK.StockLink AS stock_id, LTRIM(RTRIM(STK.Code)) AS stock_code,
       LTRIM(RTRIM(STK.Description_1)) AS description, GRP.StGroup AS item_group,
       CAST(ISNULL(NULLIF(STK.ulIIPerCrate, 0), 1) AS float) AS pack_size,
       MAK.incl AS mak_incl, MAK.lo AS mak_lo, MAK.hi AS mak_hi,
       POL.W AS other_whse_id,
       POL.incl AS pol_incl, POL.lo AS pol_lo, POL.hi AS pol_hi,
       PendingBatch = (SELECT TOP 1 C.idBatch FROM {T_CHANGE} C
                       JOIN {T_BATCH} B ON B.idBatch = C.idBatch
                       WHERE C.iPriceListID = MAK.L AND C.iStockID = MAK.S
                         AND C.dtAppliedAt IS NULL AND B.cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
                       ORDER BY B.dEffectiveDate DESC, C.idBatch DESC)
FROM A MAK
JOIN A POL ON POL.L = MAK.L AND POL.S = MAK.S AND POL.W IN :others
JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = MAK.L
JOIN dbo.StkItem STK ON STK.StockLink = MAK.S
JOIN dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
JOIN dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
WHERE MAK.W = :mak
  AND (ABS(MAK.incl - POL.incl) >= 0.000005 OR ABS(MAK.lo - POL.lo) >= 0.000005
       OR ABS(MAK.hi - POL.hi) >= 0.000005)
  AND STK.ItemActive = 1
  AND GRP.StGroup IN :groups
  AND LEFT(STK.Code, 2) NOT IN :excluded
ORDER BY PN.cName, STK.Code, POL.W
"""


def _other_price(newest: float, lo: float, hi: float) -> Optional[float]:
    """A warehouse with two prices on rows for the same item: the one that
    isn't the newest row's (None when it has a single price)."""
    if abs(hi - lo) < 0.000005:
        return None
    return round(lo if abs(newest - hi) < 0.000005 else hi, 5)


def warehouse_differences(db: Session, include_intended: bool = False) -> List[dict]:
    """Price list + item priced differently in the main pricing warehouse
    (01.HOF_MAK) and another one (01.HOF_POL) — the price-batch items, same
    item groups as the batch screen. One row per price list + item + other
    warehouse; prices are each warehouse's newest row, with the other price
    when a warehouse has duplicate rows that disagree. "mak_*" = the main
    warehouse, "pol_*" = the other (names from when there were only those
    two); main_whse / other_whse carry the codes.

    A difference marked intended (2026-12-12) is left out while both prices
    are still the ones it was marked with; include_intended=True keeps it,
    with `intended` set."""
    ws = pricing_whse.warehouses(db)
    if len(ws) < 2:
        return []
    code_of = {w.id: w.code for w in ws}
    rows = db.execute(
        text(WAREHOUSE_DIFF_SQL).bindparams(bindparam("groups", expanding=True),
                                             bindparam("excluded", expanding=True),
                                             bindparam("whse", expanding=True),
                                             bindparam("others", expanding=True)),
        {"mak": ws[0].id, "whse": [w.id for w in ws], "others": [w.id for w in ws[1:]],
         "groups": list(pl.ITEM_GROUPS), "excluded": list(pl.EXCLUDED_CODE_PREFIXES)},
    ).mappings().all()
    out = []
    for r in rows:
        mak, pol = float(r["mak_incl"] or 0), float(r["pol_incl"] or 0)
        other_id = int(r["other_whse_id"]) if r.get("other_whse_id") is not None else ws[1].id
        out.append({
            "price_list_id": int(r["price_list_id"]), "price_list": r["price_list"],
            "stock_id": int(r["stock_id"]), "stock_code": r["stock_code"],
            "description": r["description"] or "", "item_group": r["item_group"],
            "pack_size": float(r["pack_size"] or 1),
            "main_whse": ws[0].code, "main_whse_id": ws[0].id, "other_whse": code_of.get(other_id, str(other_id)),
            "other_whse_id": other_id,
            "mak_incl": round(mak, 5), "pol_incl": round(pol, 5), "difference": round(pol - mak, 5),
            "mak_also": _other_price(mak, float(r["mak_lo"] or 0), float(r["mak_hi"] or 0)),
            "pol_also": _other_price(pol, float(r["pol_lo"] or 0), float(r["pol_hi"] or 0)),
            "pending_batch_id": int(r["PendingBatch"]) if r["PendingBatch"] is not None else None,
        })
    return _apply_intended(db, ws[0].id, out, include_intended)


# ---------------------------------------------------------------------------
# "The difference is intended" (2026-12-12)
# ---------------------------------------------------------------------------

T_EXCEPTION = "[SOAssistant].dbo._tb_SOPriceWhseException"


def _same(a: Optional[float], b: Optional[float]) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return abs(float(a) - float(b)) < 0.000005


def still_matches(ex: dict, row: dict) -> bool:
    """The prices are still the ones the difference was marked with."""
    return (_same(ex["fMainIncl"], row["mak_incl"]) and _same(ex["fOtherIncl"], row["pol_incl"])
            and _same(ex["fMainAlso"], row["mak_also"]) and _same(ex["fOtherAlso"], row["pol_also"]))


def _active_exceptions(db: Session) -> List[dict]:
    try:
        if db.execute(text(f"SELECT OBJECT_ID('{T_EXCEPTION}', 'U')")).scalar() is None:
            return []                       # not rolled out yet
        return [dict(r) for r in db.execute(text(
            f"SELECT * FROM {T_EXCEPTION} WHERE bActive = 1 ORDER BY idException")).mappings().all()]
    except Exception as e:  # noqa: BLE001 — never hide the alerts because of this
        logger.warning("Warehouse price exceptions not read: %s", e)
        return []


def _apply_intended(db: Session, main_id: int, rows: List[dict], include: bool) -> List[dict]:
    exs = _active_exceptions(db)
    if not exs:
        return rows
    by_key = {(int(e["iPriceListID"]), int(e["iStockID"]), int(e["iOtherWhseID"])): e
              for e in exs if int(e["iMainWhseID"]) == main_id}
    out = []
    for r in rows:
        ex = by_key.get((r["price_list_id"], r["stock_id"], r["other_whse_id"]))
        quiet = ex is not None and still_matches(ex, r)
        if quiet and not include:
            continue
        out.append({**r, "intended": _exception_out(ex) if quiet else None})
    return out


def _exception_out(e: dict) -> dict:
    return {"id": int(e["idException"]), "reason": e["cReason"], "by": e["cBy"],
            "at": e["dtAt"].isoformat() if e.get("dtAt") else None}


def mark_intended(db: Session, username: str, pairs: List[dict], reason: str) -> int:
    """Save "the difference is intended" for the picked rows (price list +
    item + other warehouse), with the prices as they are now. The alert
    stays quiet until either price changes. Needs a reason."""
    reason = (reason or "").strip()
    if not reason:
        raise HTTPException(400, "Say why the difference is intended.")
    current = {(d["price_list_id"], d["stock_id"], d["other_whse_id"]): d for d in warehouse_differences(db)}
    main_id = pricing_whse.main(db).id
    picked = []
    for p in pairs:
        k = (int(p["price_list_id"]), int(p["stock_id"]),
             int(p.get("other_whse_id") or pricing_whse.others(db)[0].id))
        if k in current:
            picked.append(current[k])
    if not picked:
        raise HTTPException(409, "These prices are no longer different (or already marked). Refresh.")
    for r in picked:
        # One active exception per row: an older one (prices since changed) is closed.
        db.execute(text(
            f"""UPDATE {T_EXCEPTION} SET bActive = 0, cUndoneBy = :u, dtUndoneAt = SYSDATETIME()
                WHERE iPriceListID = :l AND iStockID = :s AND iOtherWhseID = :o AND bActive = 1"""),
            {"u": username[:50], "l": r["price_list_id"], "s": r["stock_id"], "o": r["other_whse_id"]})
        db.execute(text(
            f"""INSERT INTO {T_EXCEPTION} (iPriceListID, iStockID, cStockCode, iMainWhseID, iOtherWhseID,
                    fMainIncl, fOtherIncl, fMainAlso, fOtherAlso, cReason, cBy)
                VALUES (:l, :s, :c, :m, :o, :mi, :oi, :ma, :oa, :why, :u)"""),
            {"l": r["price_list_id"], "s": r["stock_id"], "c": (r["stock_code"] or "")[:20], "m": main_id,
             "o": r["other_whse_id"], "mi": r["mak_incl"], "oi": r["pol_incl"], "ma": r["mak_also"],
             "oa": r["pol_also"], "why": reason[:400], "u": username[:50]})
    db.commit()
    return len(picked)


def list_intended(db: Session) -> List[dict]:
    """Every active "intended" difference, and whether it is still quiet
    (prices unchanged) or the alert is back (a price changed since)."""
    exs = _active_exceptions(db)
    if not exs:
        return []
    now = {(d["price_list_id"], d["stock_id"], d["other_whse_id"]): d
           for d in warehouse_differences(db, include_intended=True)}
    names = pl._price_list_names(db, [int(e["iPriceListID"]) for e in exs])
    code_of = {w.id: w.code for w in pricing_whse.warehouses(db)}
    out = []
    for e in exs:
        cur = now.get((int(e["iPriceListID"]), int(e["iStockID"]), int(e["iOtherWhseID"])))
        state = "QUIET" if cur is not None and cur.get("intended") else ("SAME_NOW" if cur is None else "CHANGED")
        out.append({**_exception_out(e), "price_list_id": int(e["iPriceListID"]),
                    "price_list": names.get(int(e["iPriceListID"]), ""), "stock_id": int(e["iStockID"]),
                    "stock_code": e["cStockCode"], "main_whse": code_of.get(int(e["iMainWhseID"]), ""),
                    "other_whse": code_of.get(int(e["iOtherWhseID"]), str(e["iOtherWhseID"])),
                    "main_incl": float(e["fMainIncl"]), "other_incl": float(e["fOtherIncl"]),
                    "now_main_incl": cur["mak_incl"] if cur else None,
                    "now_other_incl": cur["pol_incl"] if cur else None, "state": state})
    return out


def undo_intended(db: Session, username: str, exception_id: int) -> None:
    n = db.execute(text(
        f"""UPDATE {T_EXCEPTION} SET bActive = 0, cUndoneBy = :u, dtUndoneAt = SYSDATETIME()
            WHERE idException = :id AND bActive = 1"""), {"u": username[:50], "id": exception_id}).rowcount
    if not n:
        raise HTTPException(404, "Not found, or already undone.")
    db.commit()


def create_fix_batches(db: Session, username: str, pairs: List[dict], use: str) -> List[int]:
    """Draft price batches (effective today, at most 8 price lists each) that
    set the picked items to one price in both warehouses. The supervisor checks
    and schedules them like any batch (applied immediately: effective today)."""
    use = (use or "").upper()
    if use not in ("MAK", "POL", "HIGHER", "LOWER"):
        raise HTTPException(400, "Choose which price to use: MAK, POL, HIGHER or LOWER.")
    wanted = {(int(p["price_list_id"]), int(p["stock_id"])) for p in pairs}
    if not wanted:
        raise HTTPException(400, "Pick at least one item.")
    current = {(d["price_list_id"], d["stock_id"]): d for d in warehouse_differences(db)}
    rows = [current[k] for k in wanted if k in current]
    if not rows:
        raise HTTPException(409, "These prices are already the same in both warehouses. Refresh.")
    batch_ids = []
    for chunk in chunk_by_lists(rows):
        list_ids = []
        for r in chunk:
            if r["price_list_id"] not in list_ids:
                list_ids.append(r["price_list_id"])
        bid = pl.create_batch(db, username, "Warehouse price fix",
                              date.today(), list_ids)
        pl.save_batch(db, bid, username, "Warehouse price fix",
                      date.today(), list_ids, None,
                      [{"price_list_id": r["price_list_id"], "stock_id": r["stock_id"],
                        "entered_as": "U", "entered_price": fix_price(r["mak_incl"], r["pol_incl"], use),
                        "adjust_pct": None} for r in chunk])
        # Only the flagged prices can be changed in it (2026-12-14).
        pl.set_fix_scope(db, bid, [(r["price_list_id"], r["stock_id"]) for r in chunk])
        # The app's own correction: no customer Prop Doc (2026-12-10).
        proposals.set_no_proposal_reason(
            db, "PRICE", bid,
            f"Warehouse price fix: {' and '.join(pricing_whse.codes(db))} made the same ({use.lower()})")
        batch_ids.append(bid)
    return batch_ids
