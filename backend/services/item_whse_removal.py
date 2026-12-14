"""Remove a warehouse from a stock item, as Evolution's "remove warehouse"
does (2026-12-14, Price Alerts -> Warehouse Prices).

Some items are only sold out of one distribution warehouse, so the item
shouldn't be linked to the other one at all. Evolution's own removal was
checked with a before / after count of every item + warehouse table (on the
dev copy, 2026-12-14: items 427 and 428, 01.HOF_POL). For that item and
warehouse it deleted:

    _etblStockDetails     1 row    (the item's warehouse record)
    _etblStockQtys        1 row    (quantities, all 0; 428 had none)
    _etblStockCosts       1 row    (428 had none)
    _etblBarcodes         1 row    (428: the warehouse barcode)
    _etblPriceListPrices  37 rows  (the warehouse's price on every list)

and LEFT the WhseStk row (428: 1 before, 1 after) and StkItem (its
modified date didn't change). The Evolution SDK can't do this:
WarehouseContext.Delete() is "not implemented" and removing it from
InventoryItem.WarehouseContexts + Save() removes nothing (both tried on the
dev copy, rolled back). So the app deletes those rows.

Refused (nothing deleted) when:
  * any quantity in the warehouse isn't 0 (on hand, on order, reserved, to
    deliver, transfers, WIP);
  * the item is on an open document (unprocessed / partly processed) in it;
  * the item has bins or stock links in it: neither test item had any, so
    what Evolution does with them wasn't seen; those are removed in Evolution.
The history table is in sql/soassistant_setup.sql.
Only the pricing warehouses (services/pricing_whse) can be removed here,
and never one that holds the item's only price on any price list.

Every removal is kept in _tb_SOItemWhseRemoval with a JSON copy of every
deleted row (cSnapshot), so a mistake can be put back. PERFORMANCE: on a
supervisor's click only; keyed seeks on one item + warehouse.
"""
from __future__ import annotations

import logging
from typing import Dict, List

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

from services import pricing_whse

logger = logging.getLogger(__name__)

T_REMOVAL = "[SOAssistant].dbo._tb_SOItemWhseRemoval"

# What Evolution deletes: (table, stock column, warehouse column).
DELETED_TABLES = (
    ("_etblPriceListPrices", "iStockID", "iWarehouseID"),
    ("_etblBarcodes", "StockID", "WhseID"),
    ("_etblStockCosts", "StockID", "WhseID"),
    ("_etblStockQtys", "StockID", "WhseID"),
    ("_etblStockDetails", "StockID", "WhseID"),
)
# Evolution leaves the WhseStk row: so does the app (not deleted, not checked).
# Rows neither test item had: refuse rather than guess.
UNSEEN_TABLES = (
    ("_etblStockBinLocations", "StockID", "WhseID", "bins"),
    ("_rtblStockLinks", "iStockID", "iWhseID", "stock link"),
)
QTY_COLUMNS = {
    "QtyOnHand": "on hand", "QtyOnSO": "on sales orders", "QtyOnPO": "on purchase orders",
    "QtyReserved": "reserved", "QtyToDeliver": "to deliver", "QtyJCWIP": "in job costing",
    "QtyMFPWIP": "in manufacturing", "QtyIBTToIssue": "to issue on transfer",
    "QtyIBTToReceive": "to receive on transfer",
}
# Documents still open: unprocessed (1), partly processed (3) and DocState 2.
OPEN_DOC_STATES = (1, 2, 3)
QTY_EPS = 0.0000001


def only_price_text(lists: List[str]) -> str:
    """The lists that would lose their price: named when 3 or fewer."""
    if len(lists) <= 3:
        return "only price on " + ", ".join(sorted(lists))
    return f"only price on {len(lists)} lists"


def blockers_from(qtys: Dict[str, float], open_docs: int, unseen: Dict[str, int],
                  only_priced_on: List[str]) -> List[str]:
    """Why the warehouse can't be removed (empty = it can), short: the screen
    shows them after "Can't:". `only_priced_on`: price lists where this
    warehouse has the item's only price (> 0) among the pricing warehouses:
    removing it would leave those customers without a price (2026-12-14:
    was one check for the whole item, so 420 lost its price on Spar
    Northrand and Wholesale while MAK was priced on three other lists).
    Pure (tested)."""
    out = []
    for col, label in QTY_COLUMNS.items():
        q = float(qtys.get(col) or 0)
        if abs(q) > QTY_EPS:
            out.append(f"{q:g} {label}")
    if open_docs:
        out.append(f"{open_docs} open document{'s' if open_docs != 1 else ''}")
    has = [label for label, n in unseen.items() if n]
    if has:
        out.append(f"has {' and '.join(has)}, use Evolution")
    if only_priced_on:
        out.append(only_price_text(only_priced_on))
    return out


def _table_ready(db: Session) -> bool:
    return db.execute(text(f"SELECT OBJECT_ID('{T_REMOVAL}', 'U')")).scalar() is not None


def check(db: Session, stock_id: int, whse_id: int) -> dict:
    """What removing `whse_id` from the item would delete, and why it can't
    (blockers). Read-only."""
    ws = {w.id: w for w in pricing_whse.warehouses(db)}
    if whse_id not in ws:
        raise HTTPException(400, "Only a pricing warehouse can be removed here.")
    item = db.execute(text("SELECT StockLink, LTRIM(RTRIM(Code)) AS code FROM dbo.StkItem WHERE StockLink = :s"),
                      {"s": stock_id}).mappings().first()
    if item is None:
        raise HTTPException(404, "Item not found.")
    p = {"s": stock_id, "w": whse_id}
    linked = db.execute(text("SELECT COUNT(*) FROM dbo._etblStockDetails WHERE StockID = :s AND WhseID = :w"), p).scalar()
    q = db.execute(text(
        "SELECT " + ", ".join(f"SUM(ISNULL({c}, 0)) AS {c}" for c in QTY_COLUMNS)
        + " FROM dbo._etblStockQtys WHERE StockID = :s AND WhseID = :w"), p).mappings().first()
    # The open documents first (a few thousand), then their lines by
    # idxInvoiceID: never a scan of _btblInvoiceLines (millions of rows).
    open_docs = db.execute(text(
        f"""SET NOCOUNT ON;
            DECLARE @open TABLE (AutoIndex INT PRIMARY KEY);
            INSERT INTO @open SELECT AutoIndex FROM dbo.InvNum
            WHERE DocState IN ({', '.join(str(x) for x in OPEN_DOC_STATES)});
            SELECT COUNT(*) FROM @open O
            WHERE EXISTS (SELECT 1 FROM dbo._btblInvoiceLines L
                          WHERE L.iInvoiceID = O.AutoIndex AND L.iStockCodeID = :s AND L.iWarehouseID = :w);"""),
        p).scalar()
    unseen = {label: db.execute(text(f"SELECT COUNT(*) FROM dbo.{t} WHERE {sc} = :s AND {wc} = :w"), p).scalar()
              for t, sc, wc, label in UNSEEN_TABLES}
    prices = db.execute(text(
        """SELECT COUNT(*) AS n, COUNT(DISTINCT iPriceListNameID) AS lists
           FROM dbo._etblPriceListPrices WHERE iStockID = :s AND iWarehouseID = :w"""), p).mappings().first()
    # Per price list: where this warehouse is priced and no other pricing
    # warehouse is, removing it leaves the list without a price.
    others = [w for w in ws if w != whse_id] or [-1]
    only_priced_on = [r[0] for r in db.execute(text(
        f"""SELECT DISTINCT N.cName
            FROM dbo._etblPriceListPrices P
            JOIN dbo._etblPriceListName N ON N.IDPriceListName = P.iPriceListNameID
            WHERE P.iStockID = :s AND P.iWarehouseID = :w AND P.fInclPrice > 0
              AND NOT EXISTS (SELECT 1 FROM dbo._etblPriceListPrices O
                              WHERE O.iStockID = :s AND O.iPriceListNameID = P.iPriceListNameID
                                AND O.iWarehouseID IN ({', '.join(str(int(w)) for w in others)})
                                AND O.fInclPrice > 0)"""), p).all()]
    blockers = blockers_from(dict(q or {}), int(open_docs or 0), {k: int(v or 0) for k, v in unseen.items()},
                             only_priced_on)
    if not linked:
        blockers = ["not in this warehouse"]
    return {"stock_id": stock_id, "stock_code": item["code"], "whse_id": whse_id, "whse": ws[whse_id].code,
            "price_rows": int(prices["n"] or 0), "price_lists": int(prices["lists"] or 0),
            "blockers": blockers}


def _snapshot_sql() -> str:
    parts = ", ".join(
        f"{t} = JSON_QUERY((SELECT * FROM dbo.{t} WHERE {sc} = :s AND {wc} = :w FOR JSON PATH, INCLUDE_NULL_VALUES))"
        for t, sc, wc in DELETED_TABLES)
    return f"SELECT (SELECT {parts} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER)"


def remove(db: Session, username: str, items: List[dict], reason: str) -> List[dict]:
    """Remove each item's warehouse ({stock_id, whse_id}), all or nothing.
    Every item is checked again first; any blocker stops the lot."""
    reason = (reason or "").strip()
    if not reason:
        raise HTTPException(400, "Say why the warehouse is removed.")
    if not items:
        raise HTTPException(400, "Pick at least one item.")
    if not _table_ready(db):
        raise HTTPException(503, "Not set up yet: run sql/soassistant_setup.sql first.")
    pairs = list(dict.fromkeys((int(i["stock_id"]), int(i["whse_id"])) for i in items))
    if len({s for s, _ in pairs}) != len(pairs):
        raise HTTPException(400, "Pick one warehouse per item.")
    checks = [check(db, s, w) for s, w in pairs]
    bad = [c for c in checks if c["blockers"]]
    if bad:
        raise HTTPException(409, "Nothing removed. " + "; ".join(
            f"{c['stock_code']} ({c['whse']}): {', '.join(c['blockers'])}" for c in bad))
    try:
        for c in checks:
            p = {"s": c["stock_id"], "w": c["whse_id"]}
            snap = db.execute(text(_snapshot_sql()), p).scalar() or "{}"
            for t, sc, wc in DELETED_TABLES:
                db.execute(text(f"DELETE FROM dbo.{t} WHERE {sc} = :s AND {wc} = :w"), p)
            db.execute(text(
                f"""INSERT INTO {T_REMOVAL} (iStockID, cStockCode, iWhseID, cWhseCode, iPriceRows, iPriceLists,
                        cReason, cBy, cSnapshot)
                    VALUES (:s, :code, :w, :wc, :pr, :pl, :why, :u, :snap)"""),
                {**p, "code": c["stock_code"][:20], "wc": c["whse"][:20], "pr": c["price_rows"],
                 "pl": c["price_lists"], "why": reason[:400], "u": username[:50], "snap": snap})
            logger.info("Removed warehouse %s from item %s (%d price rows) by %s",
                        c["whse"], c["stock_code"], c["price_rows"], username)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return checks


def history(db: Session, limit: int = 200) -> List[dict]:
    if not _table_ready(db):
        return []
    rows = db.execute(text(
        f"""SELECT TOP (:n) idRemoval, iStockID, cStockCode, cWhseCode, iPriceRows, iPriceLists, cReason, cBy, dtAt
            FROM {T_REMOVAL} ORDER BY idRemoval DESC"""), {"n": limit}).mappings().all()
    return [{"id": int(r["idRemoval"]), "stock_id": int(r["iStockID"]), "stock_code": r["cStockCode"],
             "whse": r["cWhseCode"], "price_rows": int(r["iPriceRows"]), "price_lists": int(r["iPriceLists"]),
             "reason": r["cReason"], "by": r["cBy"], "at": r["dtAt"].isoformat() if r["dtAt"] else None}
            for r in rows]
