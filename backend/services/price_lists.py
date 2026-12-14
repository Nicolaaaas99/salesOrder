"""Pricing module — scheduled price-list changes (Pricing tab).

Replaces the Excel template (Sage BIC _uvPriceUpdateTemplate) ->
zzPriceUpdates -> 01:00 job flow. A BATCH holds one effective date and one
or more price lists side by side; each change is one item x price list,
typed as a unit or a pack price, incl or excl VAT (excl: 2026-12-07).
Tables + the apply procedure:
sql/soassistant_setup.sql section 5a.

Price rules (same as the Excel template + agreed 2026-11-15):
  * pack price -> unit price = ROUNDDOWN(pack / pack size, 5)
  * a unit price is used as typed (5 decimals)
  * typed incl: excl = incl less VAT, 5 decimals, rounded down
  * typed excl: the excl is written as typed; incl = excl plus VAT, 5
    decimals, rounded down (the same rule as deals)
  * from its effective date (= the order's DELIVERY date) the app charges a
    scheduled change even before Evolution has it (_fn_SOCustomerPriceAsOf);
    _sp_SOApplyScheduledPrices writes it to Evolution on the day.

PERFORMANCE: everything here runs on a supervisor's click (no timers). The
catalog reads the price lists of the batch for the two DCs only; the
open-orders check collects the open orders first, then joins their lines.
"""
from __future__ import annotations

import json
import logging
from datetime import date, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP, Decimal
from typing import Dict, Iterable, List, Optional

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from services import pricing_whse, proposals
from services.pricing import floor5, price5

logger = logging.getLogger(__name__)

T_BATCH = "[SOAssistant].dbo._tb_SOPriceBatch"
T_LIST = "[SOAssistant].dbo._tb_SOPriceBatchList"
T_CHANGE = "[SOAssistant].dbo._tb_SOPriceChange"
T_LOG = "[SOAssistant].dbo._tb_SOPriceApplyLog"
T_USE = "[SOAssistant].dbo._tb_SOPriceScheduledUse"
T_EVENT = "[SOAssistant].dbo._tb_SOPriceBatchEvent"
T_SUBMITTED = "[SOAssistant].dbo._tb_SOPriceBatchSubmitted"
APPLY_PROC = "[SOAssistant].dbo._sp_SOApplyScheduledPrices"

# The item groups / codes the Excel template (_uvPriceUpdateTemplate) offers.
ITEM_GROUPS = (
    "Amasi", "Blends", "Cheese", "Cream", "Juice", "Mageu",
    "Milk", "Mixes", "Nectar", "Water", "Yoghurt",
)
EXCLUDED_CODE_PREFIXES = ("SD", "SS", "GR", "MO", "97")

# "Current" price shown on the screen = the MAIN pricing warehouse's row (as
# the template: 01.HOF_MAK); the next pricing warehouse is shown alongside
# when it differs. The warehouses come from services/pricing_whse.py
# (2026-12-12); these two are its default and stay for old references.
WHSE_MAK = 49   # 01.HOF_MAK
WHSE_POL = 48   # 01.HOF_POL

# Approval (2026-11-17): DRAFT -> SUBMITTED (sent for approval by a user
# with "pricing.draft") -> SCHEDULED (approved by a user with
# "pricing.approve", who may change prices first, or schedule their own
# draft straight away) or back to DRAFT (sent back with a reason / taken
# back by the drafter).
STATUSES = ("DRAFT", "SUBMITTED", "SCHEDULED", "APPLIED", "CANCELLED")
MAX_LISTS_PER_BATCH = 8


# ---------------------------------------------------------------------------
# Price maths (pure — unit tested)
# ---------------------------------------------------------------------------

def unit_incl_from_entry(entered_as: str, price: float, pack_size: float) -> float:
    """The unit price incl written to Evolution. Pack price -> ROUNDDOWN(pack /
    pack size, 5) — the Excel template's formula; unit price -> as typed."""
    if price is None or price <= 0:
        raise ValueError("price must be above 0")
    if entered_as == "P":
        pack = pack_size if pack_size and pack_size > 0 else 1
        return floor5(price / pack)
    if entered_as == "U":
        return price5(price)
    raise ValueError(f"entered_as must be 'U' or 'P', not {entered_as!r}")


def excl_from_incl(incl: float, tax_rate: float) -> float:
    """Excl = incl less VAT, 5 decimals rounded down (the apply procedure's
    formula; never more than the incl implies)."""
    return floor5(incl * 100 / (100 + (tax_rate or 0)))


def new_prices(entered_as: str, price: float, pack_size: float, incl_excl: str,
               tax_rate: float) -> tuple:
    """(incl, excl) unit prices of a typed new price. The typed side is kept
    exactly; the other is worked out and rounded down (5 decimals)."""
    unit = unit_incl_from_entry(entered_as, price, pack_size)
    if incl_excl == "E":
        return floor5(unit * (100 + (tax_rate or 0)) / 100), unit
    if incl_excl != "I":
        raise ValueError(f"incl_excl must be 'I' or 'E', not {incl_excl!r}")
    return unit, excl_from_incl(unit, tax_rate)


ROUNDING_STEPS = {"none": None, "cent": Decimal("0.01"), "10c": Decimal("0.10"),
                  "50c": Decimal("0.50"), "rand": Decimal("1")}
ROUNDING_DIRECTIONS = {"nearest": ROUND_HALF_UP, "down": ROUND_FLOOR, "up": ROUND_CEILING}


def adjust_price(current: float, pct: float, step: str = "cent", direction: str = "nearest") -> float:
    """current x (1 + pct/100), rounded to `step` in `direction`. 'none' keeps
    5 decimals (rounded down). Mirrored in the frontend (utils/priceAdjust.ts)
    — the screen calculates, this is the reference + tests."""
    raw = Decimal(str(round(current * (1 + pct / 100), 8)))
    q = ROUNDING_STEPS.get(step, "missing")
    if q == "missing":
        raise ValueError(f"unknown rounding step {step!r}")
    if q is None:
        return floor5(float(raw))
    rounding = ROUNDING_DIRECTIONS[direction]
    return float((raw / q).quantize(Decimal("1"), rounding=rounding) * q)


def pct_change(old: Optional[float], new: Optional[float]) -> Optional[float]:
    if not old or new is None:
        return None
    return round((new - old) / old * 100, 2)


# ---------------------------------------------------------------------------
# Lookups
# ---------------------------------------------------------------------------

def list_price_lists(db: Session) -> List[dict]:
    rows = db.execute(text(
        """
        SELECT PN.IDPriceListName AS id, LTRIM(RTRIM(PN.cName)) AS name,
               LTRIM(RTRIM(ISNULL(PN.cDescription, ''))) AS description,
               (SELECT COUNT(*) FROM dbo.Client CL
                WHERE CL.iARPriceListNameID = PN.IDPriceListName
                  AND ISNULL(CL.On_Hold, 0) = 0) AS customers
        FROM dbo._etblPriceListName PN
        ORDER BY PN.cName
        """
    )).mappings().all()
    return [dict(r) for r in rows]


def _price_list_names(db: Session, ids: Iterable[int]) -> Dict[int, str]:
    ids = sorted({int(i) for i in ids})
    if not ids:
        return {}
    rows = db.execute(
        text("SELECT IDPriceListName, LTRIM(RTRIM(cName)) FROM dbo._etblPriceListName "
             "WHERE IDPriceListName IN :ids").bindparams(bindparam("ids", expanding=True)),
        {"ids": ids},
    ).all()
    return {int(r[0]): r[1] for r in rows}


def branch_price_decimals(db: Session) -> List[dict]:
    """Evolution's selling-price decimals per branch (Inventory Defaults,
    StDfTbl.Decimals). The SDK rounds an order line's unit price to the
    BRANCH setting the order is saved in, so a branch below 5 rounds the
    app's 5-decimal prices (found 2026-11-15: Global 5, 01.HOF still 2)."""
    rows = db.execute(text(
        """
        SELECT ISNULL(B.cBranchCode, 'Global') AS branch, S.Decimals AS decimals
        FROM dbo.StDfTbl S
        LEFT JOIN dbo._etblBranch B ON B.idBranch = S.StDfTbl_iBranchID
        ORDER BY S.StDfTbl_iBranchID
        """
    )).mappings().all()
    return [{"branch": r["branch"], "decimals": int(r["decimals"] or 0)} for r in rows]


CATALOG_SQL = """
SELECT STK.StockLink AS stock_id, LTRIM(RTRIM(STK.Code)) AS code,
       LTRIM(RTRIM(STK.Description_1)) AS description,
       GRP.StGroup AS item_group,
       CAST(ISNULL(NULLIF(STK.ulIIPerCrate, 0), 1) AS float) AS pack_size,
       CAST(ISNULL(TAX.TaxRate, 0) AS float) AS tax_rate,
       PRIC.iPriceListNameID AS price_list_id, PRIC.iWarehouseID AS whse_id,
       PRIC.fInclPrice AS incl, PRIC.fExclPrice AS excl,
       -- Average cost per unit, excl VAT, in that warehouse (costs are kept
       -- per warehouse): the batch grid's GP column.
       COST.AverageCost AS avg_cost
FROM dbo.StkItem STK
JOIN dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
JOIN dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
LEFT JOIN dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
JOIN dbo._etblPriceListPrices PRIC
     ON PRIC.iStockID = STK.StockLink
    AND PRIC.iWarehouseID IN :whse
    AND PRIC.iPriceListNameID IN :lists
LEFT JOIN dbo._etblStockCosts COST
     ON COST.StockID = PRIC.iStockID AND COST.WhseID = PRIC.iWarehouseID AND COST.LotID = 0
WHERE STK.ItemActive = 1
  AND GRP.StGroup IN :groups
  AND LEFT(STK.Code, 2) NOT IN :excluded
ORDER BY STK.Code
"""


def load_catalog(db: Session, price_list_ids: List[int],
                 extra_stock_ids: Iterable[int] = ()) -> List[dict]:
    """Items the batch can price: the template's item groups, with the
    current price on each list: the MAIN pricing warehouse's ("incl" /
    "excl", 01.HOF_MAK) and the next one's ("pol_incl", 01.HOF_POL) — the
    field names are kept from when there were only those two. `has_row`
    False on a list = Evolution has no row for it in any pricing warehouse,
    so the change couldn't apply."""
    if not price_list_ids:
        return []
    ws = pricing_whse.warehouses(db)
    main_id = ws[0].id
    rank = {w.id: i for i, w in enumerate(ws)}
    rows = db.execute(
        text(CATALOG_SQL).bindparams(
            bindparam("lists", expanding=True),
            bindparam("groups", expanding=True),
            bindparam("excluded", expanding=True),
            bindparam("whse", expanding=True),
        ),
        {"lists": list(price_list_ids), "groups": list(ITEM_GROUPS),
         "excluded": list(EXCLUDED_CODE_PREFIXES), "whse": [w.id for w in ws]},
    ).mappings().all()
    items: Dict[int, dict] = {}
    seen: Dict[int, Dict[int, Optional[float]]] = {}          # item -> warehouse -> cost
    row_of: Dict[tuple, Dict[int, tuple]] = {}                # (item, list) -> warehouse -> (incl, excl)
    for r in rows:
        sid, wid = int(r["stock_id"]), int(r["whse_id"])
        items.setdefault(sid, {
            "stock_id": sid, "code": r["code"], "description": r["description"],
            "item_group": r["item_group"], "pack_size": float(r["pack_size"] or 1),
            "tax_rate": float(r["tax_rate"] or 0), "prices": {},
            "cost_mak": None, "cost_pol": None,
        })
        seen.setdefault(sid, {})[wid] = float(r["avg_cost"]) if r["avg_cost"] and float(r["avg_cost"]) > 0 else None
        # A duplicate row for the same warehouse: the last one read counts (as before).
        row_of.setdefault((sid, int(r["price_list_id"])), {})[wid] = (float(r["incl"] or 0), float(r["excl"] or 0))
    for sid, by_whse in seen.items():
        it = items[sid]
        it["cost_mak"] = by_whse.get(main_id)
        nxt = sorted((w for w in by_whse if w != main_id), key=lambda w: rank.get(w, 99))
        if nxt:
            it["cost_pol"] = by_whse[nxt[0]]
    for (sid, lid), by_whse in row_of.items():
        p = {"has_row": True, "incl": None, "excl": None, "pol_incl": None}
        if main_id in by_whse:
            p["incl"], p["excl"] = by_whse[main_id]
        nxt = sorted((w for w in by_whse if w != main_id), key=lambda w: rank.get(w, 99))
        if nxt:
            p["pol_incl"] = by_whse[nxt[0]][0]
        if p["incl"] is None and p["pol_incl"] is not None:
            p["incl"] = p["pol_incl"]   # no main-warehouse row: show the other as current
        items[sid]["prices"][str(lid)] = p
    return sorted(items.values(), key=lambda i: i["code"])


# ---------------------------------------------------------------------------
# Batches
# ---------------------------------------------------------------------------

def _batch_row(db: Session, batch_id: int) -> dict:
    r = db.execute(text(f"SELECT * FROM {T_BATCH} WHERE idBatch = :id"), {"id": batch_id}).mappings().first()
    if not r:
        raise HTTPException(404, f"Price batch {batch_id} not found")
    return dict(r)


def _iso(v):
    return v.isoformat() if v is not None else None


def batch_summaries(db: Session, status: Optional[str] = None,
                    batch_id: Optional[int] = None) -> List[dict]:
    where, params = "", {}
    if batch_id is not None:
        where, params = "WHERE B.idBatch = :id", {"id": batch_id}
    elif status:
        where, params = "WHERE B.cStatus = :status", {"status": status}
    rows = db.execute(text(
        f"""
        SELECT B.idBatch, B.cDescription, B.dEffectiveDate, B.dEvoDate, B.cStatus, B.cCreatedBy,
               B.dtCreatedAt, B.cUpdatedBy, B.dtUpdatedAt, B.cScheduledBy, B.dtScheduledAt,
               B.cAppliedBy, B.dtAppliedAt, B.cCancelledBy, B.dtCancelledAt, B.cAdjustNote, B.cNoProposalReason,
               Lists = STUFF((SELECT ', ' + L.cPriceListName FROM {T_LIST} L
                              WHERE L.idBatch = B.idBatch ORDER BY L.iSortOrder
                              FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, ''),
               Changes  = (SELECT COUNT(*) FROM {T_CHANGE} C WHERE C.idBatch = B.idBatch),
               NoRows   = (SELECT COUNT(*) FROM {T_CHANGE} C WHERE C.idBatch = B.idBatch
                           AND C.cApplyResult = 'NO_ROWS'),
               Pending  = (SELECT COUNT(*) FROM {T_CHANGE} C WHERE C.idBatch = B.idBatch
                           AND C.dtAppliedAt IS NULL),
               LE.cEvent AS LastEvent, LE.cBy AS LastEventBy, LE.dtAt AS LastEventAt,
               LE.cNote AS LastEventNote,
               SE.cBy AS SubmittedBy, SE.dtAt AS SubmittedAt,
               RE.cBy AS ReturnedBy, RE.dtAt AS ReturnedAt, RE.cNote AS ReturnedNote
        FROM {T_BATCH} B
        OUTER APPLY (SELECT TOP 1 E.cEvent, E.cBy, E.dtAt, E.cNote FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch ORDER BY E.idEvent DESC) LE
        OUTER APPLY (SELECT TOP 1 E.cBy, E.dtAt FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch AND E.cEvent = 'SUBMITTED'
                     ORDER BY E.idEvent DESC) SE
        OUTER APPLY (SELECT TOP 1 E.cBy, E.dtAt, E.cNote FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch AND E.cEvent = 'RETURNED'
                     ORDER BY E.idEvent DESC) RE
        {where}
        ORDER BY CASE B.cStatus WHEN 'SUBMITTED' THEN 0 WHEN 'DRAFT' THEN 1
                                WHEN 'SCHEDULED' THEN 2 ELSE 3 END,
                 B.dEffectiveDate DESC, B.idBatch DESC
        """
    ), params).mappings().all()
    today = date.today()
    nums = proposals.numbers_for_batches(db, "PRICE", [int(r["idBatch"]) for r in rows])
    return [{**_summary(r, today), "prop_docs": nums.get(int(r["idBatch"]), "")} for r in rows]


def _summary(r, today: date) -> dict:
    eff = r["dEffectiveDate"]
    evo = r["dEvoDate"] or eff     # older batches: on the effective date
    return {
        "id": int(r["idBatch"]), "description": r["cDescription"] or "",
        "effective_date": _iso(eff), "status": r["cStatus"],
        # "Update Evolution on" (2026-12-10).
        "evo_date": _iso(evo),
        "lists": r["Lists"] or "", "changes": int(r["Changes"] or 0),
        "no_rows": int(r["NoRows"] or 0),
        # Scheduled, due and still not in Evolution: the job / start-up
        # run hasn't happened (or failed) -> the overdue warning.
        "overdue": r["cStatus"] == "SCHEDULED" and evo is not None and evo <= today
                   and int(r["Pending"] or 0) > 0,
        "adjust_note": r["cAdjustNote"] or "",
        # Made by the app itself (warehouse / PO fix): no Prop Doc needed.
        "no_proposal_reason": r["cNoProposalReason"],
        "created_by": r["cCreatedBy"], "created_at": _iso(r["dtCreatedAt"]),
        "updated_by": r["cUpdatedBy"], "updated_at": _iso(r["dtUpdatedAt"]),
        "scheduled_by": r["cScheduledBy"], "scheduled_at": _iso(r["dtScheduledAt"]),
        "applied_by": r["cAppliedBy"], "applied_at": _iso(r["dtAppliedAt"]),
        "cancelled_by": r["cCancelledBy"], "cancelled_at": _iso(r["dtCancelledAt"]),
        # Approval: who sent it (latest), and the reason when it was sent
        # back (a draft whose last step was RETURNED).
        "submitted_by": r["SubmittedBy"], "submitted_at": _iso(r["SubmittedAt"]),
        # Sent back = a draft whose last step is RETURNED, or REVISED after
        # it (2026-12-03: the reason stays shown while the drafter works).
        "sent_back": r["cStatus"] == "DRAFT" and r["LastEvent"] in ("RETURNED", "REVISED"),
        "sent_back_by": r["ReturnedBy"] if r["LastEvent"] in ("RETURNED", "REVISED") else None,
        "sent_back_at": _iso(r["ReturnedAt"]) if r["LastEvent"] in ("RETURNED", "REVISED") else None,
        "sent_back_note": r["ReturnedNote"] if r["LastEvent"] in ("RETURNED", "REVISED") else None,
        # Something changed since it was sent back: it may be sent again.
        "revised": r["cStatus"] == "DRAFT" and r["LastEvent"] == "REVISED",
    }


def other_open_prices(db: Session, batch_id: int, price_list_ids: List[int]) -> List[dict]:
    """New prices for these price lists in OTHER batches that aren't in
    Evolution yet (draft, waiting for approval or scheduled), so the editor
    can warn: "batch #12 already sets 19.50 from 4 Dec". On the same
    effective date the batch approved LAST wins (the apply proc supersedes
    the other), so a second price is usually a mistake (2026-12-03)."""
    ids = sorted({int(i) for i in price_list_ids})
    if not ids:
        return []
    rows = db.execute(text(
        f"""
        SELECT C.iPriceListID, C.iStockID, C.cStockCode, C.fNewPriceIncl,
               B.idBatch, B.cDescription, B.cStatus, B.dEffectiveDate, B.cCreatedBy
        FROM {T_CHANGE} C
        JOIN {T_BATCH} B ON B.idBatch = C.idBatch
        WHERE C.iPriceListID IN :ids
          AND B.idBatch <> :b
          AND B.cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
          AND C.dtAppliedAt IS NULL
        ORDER BY B.dEffectiveDate, B.idBatch
        """
    ).bindparams(bindparam("ids", expanding=True)), {"ids": ids, "b": batch_id}).mappings().all()
    return [{
        "price_list_id": int(r["iPriceListID"]), "stock_id": int(r["iStockID"]),
        "stock_code": r["cStockCode"], "new_incl": float(r["fNewPriceIncl"]),
        "batch_id": int(r["idBatch"]), "description": r["cDescription"] or "",
        "status": r["cStatus"], "effective_date": _iso(r["dEffectiveDate"]),
        "created_by": r["cCreatedBy"],
    } for r in rows]


def batch_detail(db: Session, batch_id: int) -> dict:
    found = batch_summaries(db, batch_id=batch_id)
    if not found:
        raise HTTPException(404, f"Price batch {batch_id} not found")
    summary = found[0]
    lists = db.execute(text(
        f"SELECT iPriceListID, cPriceListName FROM {T_LIST} WHERE idBatch = :id ORDER BY iSortOrder"
    ), {"id": batch_id}).mappings().all()
    changes = db.execute(text(
        f"""
        SELECT idChange, iPriceListID, iStockID, cStockCode, cEnteredAs, fEnteredPrice,
               fPackSize, fNewPriceIncl, fNewPriceExcl, fTaxRate, fOldPriceIncl, fOldPriceExcl,
               fAdjustPct, dtAppliedAt, cApplyResult, iRowsUpdated, cApplyNote, cInclExcl
        FROM {T_CHANGE} WHERE idBatch = :id
        """
    ), {"id": batch_id}).mappings().all()
    list_ids = [int(l["iPriceListID"]) for l in lists]
    catalog = load_catalog(db, list_ids)
    known = {i["stock_id"] for i in catalog}
    missing = sorted({int(c["iStockID"]) for c in changes} - known)
    if missing:
        catalog += _items_by_id(db, missing)   # items no longer in the template's groups
    out_changes = [_change_out(c) for c in changes]
    removed = _mark_approval_changes(db, batch_id, summary["status"], out_changes)
    scope = fix_scope(_batch_row(db, batch_id))
    history = db.execute(text(
        f"SELECT cEvent, cBy, dtAt, cNote FROM {T_EVENT} WHERE idBatch = :id ORDER BY idEvent"
    ), {"id": batch_id}).mappings().all()
    return {
        **summary,
        "price_lists": [{"id": int(l["iPriceListID"]), "name": l["cPriceListName"]} for l in lists],
        "changes": out_changes,
        "removed_at_approval": removed,
        "history": [{"event": h["cEvent"], "by": h["cBy"], "at": _iso(h["dtAt"]), "note": h["cNote"]}
                    for h in history],
        "items": catalog,
        "proposals": proposals.for_batch(db, "PRICE", batch_id),
        "fix_scope": sorted([l, s] for l, s in scope) if scope is not None else None,
    }


# -- Warehouse fix batches (2026-12-14) ------------------------------------------
# A batch made by Price Alerts -> Warehouse Prices -> "Fix in Batch" may only
# change the price list + item prices that were flagged: no lists added or
# removed, no other items or lists priced. Kept in _tb_SOPriceBatch.cFixScope
# (JSON [[list, stock], ...]); NULL / no column = a normal batch.

def fix_scope(batch_row: dict) -> Optional[set]:
    raw = batch_row.get("cFixScope")
    if not raw:
        return None
    return {(int(l), int(s)) for l, s in json.loads(raw)}


def set_fix_scope(db: Session, batch_id: int, pairs) -> None:
    if db.execute(text(f"SELECT COL_LENGTH('{T_BATCH}', 'cFixScope')")).scalar() is None:
        logger.warning("cFixScope missing: run sql/soassistant_setup.sql; batch %s not restricted", batch_id)
        return
    db.execute(text(f"UPDATE {T_BATCH} SET cFixScope = :j WHERE idBatch = :b"),
               {"j": json.dumps(sorted([int(l), int(s)] for l, s in pairs)), "b": batch_id})
    db.commit()


def check_fix_scope(scope: Optional[set], old_lists: List[int], new_lists: List[int],
                    changes: List[dict]) -> None:
    """A fix batch (Warehouse Prices / PO vs Our Prices) keeps its price
    lists and only its flagged prices. Pure (tested)."""
    if scope is None:
        return
    if sorted(int(x) for x in old_lists) != sorted(int(x) for x in new_lists):
        raise HTTPException(400, "A fix batch keeps its price lists: none can be added or removed.")
    extra = [c for c in changes if (int(c["price_list_id"]), int(c["stock_id"])) not in scope]
    if extra:
        raise HTTPException(400, f"A fix batch only changes the prices it was made for "
                                 f"({len(extra)} other price{'s' if len(extra) != 1 else ''} in this save).")


def _mark_approval_changes(db: Session, batch_id: int, status: str, changes: List[dict]) -> List[dict]:
    """Once a batch has been sent for approval, compare it with the prices
    as SENT (_tb_SOPriceBatchSubmitted): each change gets `submitted_incl`
    (the drafter's price; None = added at approval) and `changed_at_approval`.
    Returns the lines the approver removed. A draft SENT BACK keeps the
    snapshot, so the drafter sees what the approver changed (2026-12-03);
    lines the drafter changes again drop out of it (save_batch)."""
    for c in changes:
        c["submitted_incl"], c["changed_at_approval"] = None, False
    sent = db.execute(text(
        f"SELECT iPriceListID, iStockID, cStockCode, fNewPriceIncl FROM {T_SUBMITTED} WHERE idBatch = :b"
    ), {"b": batch_id}).mappings().all()
    if not sent:
        return []
    by_key = {(int(r["iPriceListID"]), int(r["iStockID"])): r for r in sent}
    seen = set()
    for c in changes:
        k = (c["price_list_id"], c["stock_id"])
        seen.add(k)
        r = by_key.get(k)
        if r is None:
            c["changed_at_approval"] = True          # added by the approver
        else:
            c["submitted_incl"] = float(r["fNewPriceIncl"])
            c["changed_at_approval"] = abs(c["submitted_incl"] - c["new_incl"]) >= 0.000005
    return [{"price_list_id": k[0], "stock_id": k[1], "stock_code": r["cStockCode"],
             "submitted_incl": float(r["fNewPriceIncl"])}
            for k, r in by_key.items() if k not in seen]


def _items_by_id(db: Session, stock_ids: List[int]) -> List[dict]:
    rows = db.execute(text(
        """
        SELECT STK.StockLink AS stock_id, LTRIM(RTRIM(STK.Code)) AS code,
               LTRIM(RTRIM(STK.Description_1)) AS description, GRP.StGroup AS item_group,
               CAST(ISNULL(NULLIF(STK.ulIIPerCrate, 0), 1) AS float) AS pack_size,
               CAST(ISNULL(TAX.TaxRate, 0) AS float) AS tax_rate
        FROM dbo.StkItem STK
        LEFT JOIN dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
        LEFT JOIN dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
        LEFT JOIN dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
        WHERE STK.StockLink IN :ids
        """
    ).bindparams(bindparam("ids", expanding=True)), {"ids": stock_ids}).mappings().all()
    seen, out = set(), []
    for r in rows:
        if int(r["stock_id"]) in seen:
            continue
        seen.add(int(r["stock_id"]))
        out.append({**dict(r), "stock_id": int(r["stock_id"]), "prices": {},
                    "cost_mak": None, "cost_pol": None})
    return out


def _change_out(c) -> dict:
    return {
        "id": int(c["idChange"]), "price_list_id": int(c["iPriceListID"]),
        "stock_id": int(c["iStockID"]), "stock_code": c["cStockCode"],
        "entered_as": c["cEnteredAs"], "entered_price": float(c["fEnteredPrice"]),
        "incl_excl": c["cInclExcl"] or "I",
        "pack_size": float(c["fPackSize"]), "new_incl": float(c["fNewPriceIncl"]),
        "new_excl": float(c["fNewPriceExcl"]), "tax_rate": float(c["fTaxRate"]),
        "old_incl": float(c["fOldPriceIncl"]) if c["fOldPriceIncl"] is not None else None,
        "old_excl": float(c["fOldPriceExcl"]) if c["fOldPriceExcl"] is not None else None,
        "adjust_pct": float(c["fAdjustPct"]) if c["fAdjustPct"] is not None else None,
        "applied_at": _iso(c["dtAppliedAt"]), "apply_result": c["cApplyResult"],
        "rows_updated": c["iRowsUpdated"], "apply_note": c["cApplyNote"],
    }


def default_evo_date(eff: date, today: Optional[date] = None) -> date:
    """"Update Evolution on" (2026-12-10): the last working day (Mon-Fri)
    before the effective date, so orders keyed in Evolution the day before
    (Friday for Saturday and Monday) are already on the new price. Never
    before today: already past = as soon as it's approved."""
    today = today or date.today()
    d = eff - timedelta(days=1)
    while d.weekday() >= 5:      # Sat / Sun -> back to Friday
        d -= timedelta(days=1)
    return max(d, min(today, eff))


def resolve_evo_date(evo: Optional[date], eff: date, today: Optional[date] = None) -> date:
    """The date to store: the one given (not after the effective date, not
    before today), else the default."""
    today = today or date.today()
    if evo is None:
        return default_evo_date(eff, today)
    if evo > eff:
        raise HTTPException(400, "Update Evolution on can't be after the effective date: orders keyed in "
                                 "Evolution from the effective date would still get the old price.")
    return max(evo, min(today, eff))


def _check_effective(eff: date) -> None:
    if eff < date.today():
        raise HTTPException(
            400, "The effective date can't be in the past: orders already delivered "
                 "can't take the new price. Use today or a later date.")


def create_batch(db: Session, username: str, description: Optional[str],
                 effective_date: date, price_list_ids: List[int], evo_date: Optional[date] = None) -> int:
    _check_effective(effective_date)
    names = _validate_lists(db, price_list_ids)
    bid = db.execute(text(
        f"""
        INSERT INTO {T_BATCH} (cDescription, dEffectiveDate, dEvoDate, cStatus, cCreatedBy)
        OUTPUT inserted.idBatch
        VALUES (:d, :eff, :evo, 'DRAFT', :u)
        """
    ), {"d": (description or "").strip()[:200] or None, "eff": effective_date,
        "evo": resolve_evo_date(evo_date, effective_date), "u": username}).scalar()
    _write_lists(db, int(bid), price_list_ids, names)
    db.commit()
    return int(bid)


def _validate_lists(db: Session, price_list_ids: List[int]) -> Dict[int, str]:
    if not price_list_ids:
        raise HTTPException(400, "Pick at least one price list.")
    if len(set(price_list_ids)) != len(price_list_ids):
        raise HTTPException(400, "A price list is in the batch twice.")
    if len(price_list_ids) > MAX_LISTS_PER_BATCH:
        raise HTTPException(400, f"At most {MAX_LISTS_PER_BATCH} price lists in one batch.")
    names = _price_list_names(db, price_list_ids)
    unknown = [i for i in price_list_ids if i not in names]
    if unknown:
        raise HTTPException(400, f"Unknown price list id(s): {unknown}")
    return names


def _write_lists(db: Session, batch_id: int, ids: List[int], names: Dict[int, str]) -> None:
    db.execute(text(f"DELETE FROM {T_LIST} WHERE idBatch = :b"), {"b": batch_id})
    for i, lid in enumerate(ids):
        db.execute(text(
            f"INSERT INTO {T_LIST} (idBatch, iPriceListID, cPriceListName, iSortOrder) "
            "VALUES (:b, :l, :n, :o)"
        ), {"b": batch_id, "l": lid, "n": names[lid][:50], "o": i})


def save_batch(db: Session, batch_id: int, username: str, description: Optional[str],
               effective_date: date, price_list_ids: List[int],
               adjust_note: Optional[str], changes: List[dict], can_approve: bool = False,
               evo_date: Optional[date] = None) -> None:
    """Replace a batch's header, lists and changes: a DRAFT, or one awaiting
    approval when the user may approve (the approver's changes are marked
    against the prices as sent). Every price is recalculated here from what
    was typed + Evolution's pack size / VAT (the screen's numbers are a
    preview only)."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] == "SUBMITTED":
        if not can_approve:
            raise HTTPException(409, f"Batch {batch_id} is waiting for approval. Take it back to "
                                     "draft to change it, or ask the approver.")
    elif b["cStatus"] != "DRAFT":
        raise HTTPException(409, f"Batch {batch_id} is {b['cStatus'].lower()}: only drafts can be edited. "
                                 "Take it back to draft first (if nothing is applied yet).")
    _check_effective(effective_date)
    names = _validate_lists(db, price_list_ids)
    scope = fix_scope(b)
    if scope is not None:
        current_lists = [int(r[0]) for r in db.execute(text(
            f"SELECT iPriceListID FROM {T_LIST} WHERE idBatch = :b"), {"b": batch_id}).all()]
        check_fix_scope(scope, current_lists, price_list_ids, changes)

    stock_ids = sorted({int(c["stock_id"]) for c in changes})
    info = {i["stock_id"]: i for i in load_catalog(db, price_list_ids)}
    missing = [s for s in stock_ids if s not in info]
    if missing:
        for it in _items_by_id(db, missing):
            info[it["stock_id"]] = it
    seen = set()
    rows = []
    for c in changes:
        lid, sid = int(c["price_list_id"]), int(c["stock_id"])
        if lid not in names:
            raise HTTPException(400, f"A change is for price list {lid}, which isn't in the batch.")
        if (lid, sid) in seen:
            raise HTTPException(400, f"Item {sid} is in the batch twice for {names[lid]}.")
        seen.add((lid, sid))
        it = info.get(sid)
        if not it:
            raise HTTPException(400, f"Stock item {sid} not found.")
        cur = it["prices"].get(str(lid))
        if not cur or not cur.get("has_row"):
            raise HTTPException(
                400, f"{it['code']} has no price on {names[lid]} in {' / '.join(pricing_whse.codes(db))}. "
                     "Create the price-list row in Evolution first.")
        ie = c.get("incl_excl") or "I"
        try:
            incl, excl = new_prices(c["entered_as"], float(c["entered_price"]), it["pack_size"], ie,
                                    it["tax_rate"])
        except ValueError as e:
            raise HTTPException(400, f"{it['code']} on {names[lid]}: {e}")
        rows.append({
            "b": batch_id, "l": lid, "s": sid, "code": it["code"][:20],
            "as": c["entered_as"], "ep": price5(float(c["entered_price"])),
            "pack": it["pack_size"], "incl": incl, "excl": excl, "ie": ie, "rate": it["tax_rate"],
            "oi": cur.get("incl"), "oe": cur.get("excl"),
            "pct": c.get("adjust_pct"),
        })

    # The price lists before this save (a sent-back draft that changes is "revised").
    old_lists = [int(r[0]) for r in db.execute(text(
        f"SELECT iPriceListID FROM {T_LIST} WHERE idBatch = :b ORDER BY iSortOrder"), {"b": batch_id}).all()]
    db.execute(text(
        f"""
        UPDATE {T_BATCH}
        SET cDescription = :d, dEffectiveDate = :eff, dEvoDate = :evo, cAdjustNote = :an,
            cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idBatch = :b
        """
    ), {"d": (description or "").strip()[:200] or None, "eff": effective_date,
        "evo": resolve_evo_date(evo_date, effective_date),
        "an": (adjust_note or "").strip()[:400] or None, "u": username, "b": batch_id})
    _write_lists(db, batch_id, price_list_ids, names)
    last_event = db.execute(text(
        f"SELECT TOP 1 cEvent FROM {T_EVENT} WHERE idBatch = :b ORDER BY idEvent DESC"
    ), {"b": batch_id}).scalar()
    revised = False
    if b["cStatus"] == "DRAFT" and last_event == "RETURNED":
        old_changes = {(int(r[0]), int(r[1])): round(float(r[2]), 5) for r in db.execute(text(
            f"SELECT iPriceListID, iStockID, fNewPriceIncl FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id}).all()}
        new_changes = {(r["l"], r["s"]): round(float(r["incl"]), 5) for r in rows}
        revised = (
            old_changes != new_changes
            or sorted(old_lists) != sorted(int(x) for x in price_list_ids)
            or b["dEffectiveDate"] != effective_date
            or (b["cDescription"] or "").strip() != (description or "").strip()
        )
    if b["cStatus"] == "DRAFT" and _is_drafter(db, batch_id, username):
        # A draft that was sent back keeps the prices as sent (to show the
        # approver's changes). When the DRAFTER changes / adds a line, the
        # snapshot takes their new price (so it isn't shown as the
        # approver's); a line they remove leaves it. An APPROVER editing the
        # sent-back draft leaves the snapshot alone: their edits show as
        # approver changes for the drafter (2026-12-03).
        before = {(int(r[0]), int(r[1])): float(r[2]) for r in db.execute(text(
            f"SELECT iPriceListID, iStockID, fNewPriceIncl FROM {T_CHANGE} WHERE idBatch = :b"
        ), {"b": batch_id}).all()}
        after = {(r["l"], r["s"]): r for r in rows}
        has_snapshot = db.execute(text(f"SELECT COUNT(*) FROM {T_SUBMITTED} WHERE idBatch = :b"),
                                  {"b": batch_id}).scalar()
        for k in (set(before) | set(after)) if has_snapshot else ():
            if k in before and k in after and abs(before[k] - float(after[k]["incl"])) < 0.000005:
                continue
            db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b AND iPriceListID = :l "
                            "AND iStockID = :s"), {"b": batch_id, "l": k[0], "s": k[1]})
            if k in after:
                r = after[k]
                db.execute(text(
                    f"INSERT INTO {T_SUBMITTED} (idBatch, iPriceListID, iStockID, cStockCode, fNewPriceIncl) "
                    "VALUES (:b, :l, :s, :c, :p)"),
                    {"b": batch_id, "l": k[0], "s": k[1], "c": r["code"], "p": r["incl"]})
    db.execute(text(f"DELETE FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id})
    if rows:
        db.execute(text(
            f"""
            INSERT INTO {T_CHANGE} (idBatch, iPriceListID, iStockID, cStockCode, cEnteredAs,
                fEnteredPrice, fPackSize, fNewPriceIncl, fNewPriceExcl, fTaxRate,
                fOldPriceIncl, fOldPriceExcl, fAdjustPct, cInclExcl)
            VALUES (:b, :l, :s, :code, :as, :ep, :pack, :incl, :excl, :rate, :oi, :oe, :pct, :ie)
            """
        ), rows)
    if b["cStatus"] == "SUBMITTED":
        _event(db, batch_id, "EDITED", username)
    elif revised:
        _event(db, batch_id, "REVISED", username)
    db.commit()


def _is_drafter(db: Session, batch_id: int, username: str) -> bool:
    """The user who last sent the batch for approval (or, never sent, its
    creator)."""
    who = db.execute(text(
        f"""
        SELECT COALESCE(
            (SELECT TOP 1 E.cBy FROM {T_EVENT} E WHERE E.idBatch = :b AND E.cEvent = 'SUBMITTED'
             ORDER BY E.idEvent DESC),
            (SELECT cCreatedBy FROM {T_BATCH} WHERE idBatch = :b))
        """
    ), {"b": batch_id}).scalar()
    return (who or "").strip().lower() == (username or "").strip().lower()


def schedule_batch(db: Session, batch_id: int, username: str) -> dict:
    """Approve: DRAFT / SUBMITTED -> SCHEDULED (the "pricing.approve" right;
    an approver may schedule their own draft). From now on the app charges
    these prices for deliveries on/after the effective date. Effective
    today: written to Evolution straight away (the 00:05 run has already
    happened)."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] not in ("DRAFT", "SUBMITTED"):
        raise HTTPException(409, f"Batch {batch_id} is {b['cStatus'].lower()}, not a draft.")
    _check_effective(b["dEffectiveDate"])
    n = db.execute(text(f"SELECT COUNT(*) FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id}).scalar()
    if not n:
        raise HTTPException(400, "The batch has no prices yet.")
    proposals.require_proposal(db, "PRICE", batch_id)    # Prop Doc (2026-12-10)
    db.execute(text(
        f"""
        UPDATE {T_BATCH} SET cStatus = 'SCHEDULED', cScheduledBy = :u, dtScheduledAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus IN ('DRAFT', 'SUBMITTED')
        """
    ), {"u": username, "b": batch_id})
    _event(db, batch_id, "APPROVED", username)
    db.commit()
    result = None
    # Its "Update Evolution on" day has come (or the effective date, older batches).
    if (b.get("dEvoDate") or b["dEffectiveDate"]) <= date.today():
        result = apply_due(db, username)
    return {"applied_now": result}


def unschedule_batch(db: Session, batch_id: int, username: str) -> None:
    """SCHEDULED -> DRAFT, only while nothing of it is in Evolution."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "SCHEDULED":
        raise HTTPException(409, f"Batch {batch_id} is {b['cStatus'].lower()}, not scheduled.")
    _require_nothing_applied(db, batch_id)
    db.execute(text(
        f"""
        UPDATE {T_BATCH} SET cStatus = 'DRAFT', cScheduledBy = NULL, dtScheduledAt = NULL,
               cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus = 'SCHEDULED'
        """
    ), {"u": username, "b": batch_id})
    db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b"), {"b": batch_id})
    _event(db, batch_id, "UNSCHEDULED", username)
    db.commit()


def cancel_batch(db: Session, batch_id: int, username: str) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] not in ("DRAFT", "SUBMITTED", "SCHEDULED"):
        raise HTTPException(409, f"Batch {batch_id} is {b['cStatus'].lower()} and can't be cancelled.")
    _require_nothing_applied(db, batch_id)
    db.execute(text(
        f"""
        UPDATE {T_BATCH} SET cStatus = 'CANCELLED', cCancelledBy = :u, dtCancelledAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
        """
    ), {"u": username, "b": batch_id})
    _event(db, batch_id, "CANCELLED", username)
    db.commit()


def delete_draft(db: Session, batch_id: int) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "DRAFT":
        raise HTTPException(409, "Only a draft can be deleted (cancel a scheduled batch instead).")
    db.execute(text(f"DELETE FROM {T_BATCH} WHERE idBatch = :b AND cStatus = 'DRAFT'"), {"b": batch_id})
    db.commit()


def _event(db: Session, batch_id: int, event: str, username: str, note: Optional[str] = None) -> None:
    db.execute(text(f"INSERT INTO {T_EVENT} (idBatch, cEvent, cBy, cNote) VALUES (:b, :e, :u, :n)"),
               {"b": batch_id, "e": event, "u": (username or "")[:50], "n": (note or None)})


def submit_batch(db: Session, batch_id: int, username: str) -> None:
    """DRAFT -> SUBMITTED (send for approval). The prices as sent are kept
    so the approver's changes show as "changed at approval, was X"."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "DRAFT":
        raise HTTPException(409, f"Batch {batch_id} is {b['cStatus'].lower()}, not a draft.")
    _check_effective(b["dEffectiveDate"])
    n = db.execute(text(f"SELECT COUNT(*) FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id}).scalar()
    if not n:
        raise HTTPException(400, "The batch has no prices yet.")
    last = db.execute(text(
        f"SELECT TOP 1 cEvent FROM {T_EVENT} WHERE idBatch = :b ORDER BY idEvent DESC"
    ), {"b": batch_id}).scalar()
    if last == "RETURNED":
        raise HTTPException(409, "Nothing has changed since it was sent back. Change something first.")
    proposals.require_proposal(db, "PRICE", batch_id)    # Prop Doc (2026-12-10)
    db.execute(text(
        f"UPDATE {T_BATCH} SET cStatus = 'SUBMITTED' WHERE idBatch = :b AND cStatus = 'DRAFT'"
    ), {"b": batch_id})
    db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b"), {"b": batch_id})
    db.execute(text(
        f"""
        INSERT INTO {T_SUBMITTED} (idBatch, iPriceListID, iStockID, cStockCode, fNewPriceIncl)
        SELECT idBatch, iPriceListID, iStockID, cStockCode, fNewPriceIncl
        FROM {T_CHANGE} WHERE idBatch = :b
        """
    ), {"b": batch_id})
    _event(db, batch_id, "SUBMITTED", username)
    db.commit()


def _back_to_draft(db: Session, batch_id: int, event: str, username: str, note: Optional[str]) -> None:
    db.execute(text(
        f"""
        UPDATE {T_BATCH} SET cStatus = 'DRAFT', cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus = 'SUBMITTED'
        """
    ), {"u": username, "b": batch_id})
    if event != "RETURNED":
        db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b"), {"b": batch_id})
    _event(db, batch_id, event, username, note)
    db.commit()


def withdraw_batch(db: Session, batch_id: int, username: str) -> None:
    """SUBMITTED -> DRAFT by the drafter, while the approver hasn't changed it."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "SUBMITTED":
        raise HTTPException(409, f"Batch {batch_id} isn't waiting for approval.")
    last = db.execute(text(
        f"SELECT TOP 1 cEvent FROM {T_EVENT} WHERE idBatch = :b ORDER BY idEvent DESC"
    ), {"b": batch_id}).scalar()
    if last == "EDITED":
        raise HTTPException(409, "The approver has already changed this batch. Ask them to send it back.")
    _back_to_draft(db, batch_id, "WITHDRAWN", username, None)


def return_batch(db: Session, batch_id: int, username: str, note: str) -> None:
    """SUBMITTED -> DRAFT by an approver, with the reason for the drafter."""
    note = (note or "").strip()
    if not note:
        raise HTTPException(400, "Say why the batch is sent back.")
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "SUBMITTED":
        raise HTTPException(409, f"Batch {batch_id} isn't waiting for approval.")
    _back_to_draft(db, batch_id, "RETURNED", username, note[:400])


def count_awaiting_approval(db: Session) -> int:
    return int(db.execute(text(
        f"SELECT COUNT(*) FROM {T_BATCH} WHERE cStatus = 'SUBMITTED'"
    )).scalar() or 0)


def count_sent_back(db: Session, username: str) -> int:
    """Drafts sent back (last step RETURNED) that this user had sent."""
    return int(db.execute(text(
        f"""
        SELECT COUNT(*)
        FROM {T_BATCH} B
        CROSS APPLY (SELECT TOP 1 E.cEvent FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch ORDER BY E.idEvent DESC) LE
        CROSS APPLY (SELECT TOP 1 E.cBy FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch AND E.cEvent = 'SUBMITTED'
                     ORDER BY E.idEvent DESC) SE
        WHERE B.cStatus = 'DRAFT' AND LE.cEvent IN ('RETURNED', 'REVISED')
          AND LOWER(SE.cBy) = LOWER(:u)
        """
    ), {"u": (username or "").strip()}).scalar() or 0)


def _require_nothing_applied(db: Session, batch_id: int) -> None:
    n = db.execute(text(
        f"SELECT COUNT(*) FROM {T_CHANGE} WHERE idBatch = :b AND dtAppliedAt IS NOT NULL"
    ), {"b": batch_id}).scalar()
    if n:
        raise HTTPException(409, "Some of these prices are already in Evolution. "
                                 "Capture a new batch to change them.")


# ---------------------------------------------------------------------------
# Apply (runs the stored procedure)
# ---------------------------------------------------------------------------

def apply_due(db: Session, applied_by: str) -> dict:
    """Write every due scheduled change to Evolution
    (_sp_SOApplyScheduledPrices). Safe to call any time."""
    row = db.execute(
        text(f"EXEC {APPLY_PROC} @AppliedBy = :by"), {"by": (applied_by or "app")[:50]}
    ).mappings().first()
    db.commit()
    out = {k: int(v or 0) for k, v in dict(row or {}).items()}
    return {
        "changes_applied": out.get("ChangesApplied", 0),
        "changes_no_rows": out.get("ChangesNoRows", 0),
        "changes_superseded": out.get("ChangesSuperseded", 0),
        "rows_updated": out.get("RowsUpdated", 0),
    }


def apply_due_on_startup() -> None:
    """Catch up a missed night when the backend starts. Never raises."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        res = apply_due(db, "app start-up")
        if any(res.values()):
            logger.warning("Pricing: start-up applied due price changes: %s", res)
    except Exception as e:  # noqa: BLE001 — tables not deployed yet, DB down, ...
        db.rollback()
        logger.warning("Pricing: start-up apply skipped: %s", e)
    finally:
        db.close()


def status(db: Session) -> dict:
    overdue = db.execute(text(
        f"""
        SELECT COUNT(DISTINCT B.idBatch) AS batches, COUNT(*) AS changes
        FROM {T_BATCH} B JOIN {T_CHANGE} C ON C.idBatch = B.idBatch
        WHERE B.cStatus = 'SCHEDULED' AND COALESCE(B.dEvoDate, B.dEffectiveDate) <= :today
          AND C.dtAppliedAt IS NULL
        """
    ), {"today": date.today()}).mappings().first()
    decimals = branch_price_decimals(db)
    return {
        "overdue_batches": int(overdue["batches"] or 0),
        "overdue_changes": int(overdue["changes"] or 0),
        "branch_decimals": decimals,
        "branches_below_5_decimals": [d["branch"] for d in decimals if d["decimals"] < 5],
    }


# ---------------------------------------------------------------------------
# Orders affected by a batch
# ---------------------------------------------------------------------------

# Open / invoiced orders on the wrong price: services/price_alerts.py.


def scheduled_use(db: Session, batch_id: int) -> List[dict]:
    rows = db.execute(text(
        f"""
        SELECT U.cOrderNum, U.cCustomerAccount, U.cStockCode, U.fQuantity, U.fPriceIncl,
               U.dDeliveryDate, U.cUsername, U.dtAt,
               -- the order warehouse's price (older rows: the batch's 01.HOF_MAK price)
               COALESCE(U.fOldPriceIncl, C.fOldPriceIncl) AS fOldPriceIncl,
               PL.cPriceListName, CL.Name AS cCustomer, LTRIM(RTRIM(STK.Description_1)) AS cDescription
        FROM {T_USE} U
        JOIN {T_CHANGE} C ON C.idChange = U.idChange
        JOIN {T_LIST} PL ON PL.idBatch = C.idBatch AND PL.iPriceListID = C.iPriceListID
        LEFT JOIN dbo.StkItem STK ON STK.StockLink = C.iStockID
        LEFT JOIN dbo.Client CL ON CL.Account = U.cCustomerAccount COLLATE DATABASE_DEFAULT
        WHERE U.idBatch = :b
        ORDER BY U.dDeliveryDate, U.cOrderNum, U.cStockCode
        """
    ), {"b": batch_id}).mappings().all()
    out = []
    for r in rows:
        qty, charged = float(r["fQuantity"] or 0), float(r["fPriceIncl"] or 0)
        old = float(r["fOldPriceIncl"]) if r["fOldPriceIncl"] is not None else None
        out.append({
            "order_num": r["cOrderNum"], "delivery_date": _iso(r["dDeliveryDate"]),
            "account": r["cCustomerAccount"], "customer": r["cCustomer"] or "",
            "price_list": r["cPriceListName"], "stock_code": r["cStockCode"],
            "description": r["cDescription"] or "", "qty": qty,
            "charged": round(charged, 5), "old_price": round(old, 5) if old is not None else None,
            # > 0: charged more than Evolution's price at the time.
            "line_difference": round(qty * (charged - old), 2) if old is not None else None,
            "username": r["cUsername"], "at": _iso(r["dtAt"]),
        })
    return out


def record_scheduled_price_use(db: Session, order_no: str, customer_account: str,
                               delivery_date: Optional[date], username: str,
                               lines: Iterable, replace: bool = False) -> None:
    """After an order saves (created or edited): one row per line that
    charged a scheduled price not yet in Evolution, replacing the order's
    earlier rows (an edit re-saves every line). Best-effort — never fails
    the order."""
    rows = [l for l in lines if getattr(l, "scheduled_change_id", None)]
    if not rows and not replace:
        return                      # a new order with no scheduled prices: no DB work
    try:
        if replace:
            db.execute(text(f"DELETE FROM {T_USE} WHERE cOrderNum = :o"), {"o": order_no})
        for l in rows:
            # Old price = Evolution's price for the line's OWN warehouse
            # (01.HOF_POL can differ from 01.HOF_MAK until the batch applies);
            # the batch's saved price (01.HOF_MAK) if that row is missing.
            db.execute(text(
                f"""
                INSERT INTO {T_USE} (idChange, idBatch, cOrderNum, cCustomerAccount, cStockCode,
                                     fQuantity, fPriceIncl, dDeliveryDate, cUsername,
                                     cWhseCode, fOldPriceIncl)
                SELECT C.idChange, C.idBatch, :o, :a, :s, :q, :p, :d, :u, :w,
                       COALESCE((SELECT TOP 1 P.fInclPrice
                                 FROM dbo._etblPriceListPrices P
                                 JOIN dbo.WhseMst W ON W.WhseLink = P.iWarehouseID
                                 WHERE P.iPriceListNameID = C.iPriceListID
                                   AND P.iStockID = C.iStockID AND W.Code = :w),
                                C.fOldPriceIncl)
                FROM {T_CHANGE} C WHERE C.idChange = :c
                """
            ), {"o": order_no, "a": customer_account, "s": (l.stock_code or "")[:20],
                "q": float(l.quantity), "p": price5(float(l.unit_price)), "d": delivery_date,
                "u": username, "c": int(l.scheduled_change_id),
                "w": (getattr(l, "warehouse_code", None) or "")[:20] or None})
        db.commit()
    except Exception as e:  # noqa: BLE001
        db.rollback()
        logger.warning("Pricing: could not record scheduled-price use on %s: %s", order_no, e)
