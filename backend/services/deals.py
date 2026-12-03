"""Volume Discount Contracts — customer / group deals (Pricing tab).

Evolution keeps deals in three tables:
  _etblVDAR       the contract: one per customer (iARAPID = Client.DCLink) or
                  per customer group (iGroupID = CliClass.IdCliClass, iARAPID 0),
                  name, on hold, description.
  _etblVDLnAR     a line: item, effective + expiry date (both days included),
                  cEnterInclExcl 'I' / 'E', bUseStockPrc = 1 (a unit price).
  _etblVDLnLvlAR  the price: iLevel 1, fQuantity 1, fPriceDisc = the unit price.
                  (Quantity breaks exist in Evolution but aren't used: 2 lines
                  in 13,168, both one level — checked 2026-11-17.)

The app loads deals as DEAL LOADS (_tb_SODeal*, create_views.sql 5b): one or
more contracts x item lines, typed as unit or pack prices, incl or excl.
Same approval as price batches. APPROVING writes the load to Evolution at
once (Evolution honours the dates): a missing contract is created, and the
item's existing deals that overlap the new dates are ended / moved / split /
removed (plan_item), so exactly one deal per item applies on any day. A
price change is a NEW line from its date — old lines are never re-priced, so
the history stays in Evolution. Every row written is logged in
_tb_SODealWriteLog.

ROW NUMBERS (found 2026-11-17): Evolution numbers rows in per-BRANCH ranges
(101,000,000+ / 104,... / 111,...); head office uses numbers below them and
sets them itself — SQL's identity counter sits at the top of a branch range
(_etblVDAR 111,000,000, _etblVDLnLvlAR 109,000,004), so a plain INSERT would
land in a branch's range. next_id() does what Evolution does for head office:
the highest number below HO_ID_LIMIT + 1, inserted with IDENTITY_INSERT, under
an app lock, in one transaction.

"All customers" contracts (bARAPAll) aren't created: none exist and the
price lookup doesn't read them (create_views.sql section 1).

PERFORMANCE: everything here runs on a click; nothing polls Evolution's deal
tables (13k lines, 323 contracts) except the badge COUNTs on our own tables.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Dict, Iterable, List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from services import price_lists as pl
from services.pricing import floor5, price5

logger = logging.getLogger(__name__)

T_BATCH = "[SOAssistant].dbo._tb_SODealBatch"
T_TARGET = "[SOAssistant].dbo._tb_SODealBatchTarget"
T_CHANGE = "[SOAssistant].dbo._tb_SODealChange"
T_EVENT = "[SOAssistant].dbo._tb_SODealBatchEvent"
T_SUBMITTED = "[SOAssistant].dbo._tb_SODealBatchSubmitted"
T_LOG = "[SOAssistant].dbo._tb_SODealWriteLog"

HO_ID_LIMIT = 100_000_000      # head-office rows are numbered below the branch ranges
HO_BRANCH_ID = 1               # 01.HOF — what Evolution stamps on head-office deal rows
MAX_TARGETS = 60
MAX_LINES = 2000
NAME_LEN = 40                  # _etblVDAR.cContractName varchar(40)
TARGET_TYPES = ("CUSTOMER", "GROUP")
STATUSES = ("DRAFT", "SUBMITTED", "APPLIED", "CANCELLED")
ONE_DAY = timedelta(days=1)


# ---------------------------------------------------------------------------
# Price maths (pure — unit tested)
# ---------------------------------------------------------------------------

def unit_from_entry(entered_as: str, price: float, pack_size: float) -> float:
    """The unit price written to Evolution, in the line's own incl / excl
    terms: a pack price -> ROUNDDOWN(pack / pack size, 5) (as price batches);
    a unit price as typed (5 decimals)."""
    return pl.unit_incl_from_entry(entered_as, price, pack_size)


def incl_excl(unit: float, mode: str, tax_rate: float) -> Tuple[float, float]:
    """(incl, excl) of a deal unit price — exactly what the app's price
    lookup (_vw_SOActiveDeals) makes of it: the other side is derived and
    rounded DOWN to 5 decimals."""
    rate = tax_rate or 0
    if mode == "E":
        return floor5(unit * (100 + rate) / 100), price5(unit)
    return price5(unit), floor5(unit * 100 / (100 + rate))


# ---------------------------------------------------------------------------
# Overlap planning (pure — unit tested)
# ---------------------------------------------------------------------------

@dataclass
class DealLine:
    """One deal line of a contract for one item (existing or to be added)."""
    eff: date
    exp: date
    price: float
    mode: str                       # 'I' / 'E'
    line_id: Optional[int] = None   # _etblVDLnAR.IDVDLn; None = new
    change_id: Optional[int] = None # the load line that added it
    copy_of: Optional[int] = None   # new line continuing an existing one (split)
    deleted: bool = False
    orig: Optional[Tuple[date, date]] = None

    def __post_init__(self):
        if self.line_id is not None and self.orig is None:
            self.orig = (self.eff, self.exp)


@dataclass
class ItemChange:
    """A load line for one item: SET a price over eff..exp, or END the
    item's deals after `eff` (the last day a deal is valid)."""
    action: str                     # 'SET' / 'END'
    eff: date
    exp: Optional[date] = None
    price: Optional[float] = None
    mode: Optional[str] = None
    change_id: Optional[int] = None


@dataclass
class PlanResult:
    lines: List[DealLine] = field(default_factory=list)
    actions: List[dict] = field(default_factory=list)


def _same_price(a: DealLine, price: float, mode: str) -> bool:
    return a.mode == mode and abs(a.price - price) < 0.000005


def plan_item(existing: List[DealLine], changes: List[ItemChange]) -> PlanResult:
    """Apply a load's lines for ONE item to ONE contract's existing lines for
    that item. Changes are applied in date order; each SET makes its dates
    belong to the new price only:
        existing starts before and ends after  -> SPLIT (ends the day before;
                                                  a copy carries on after)
        existing starts before, ends inside    -> END   (the day before)
        existing starts and ends inside        -> DELETE (never applies)
        existing starts inside, ends after     -> MOVE  (starts the day after)
    A SET whose dates are already covered by ONE line at the same price
    changes nothing (KEEP). END on D: lines still running after D end on D,
    lines starting after D are removed.
    Returns the final lines + the actions (what is written to Evolution)."""
    lines = [DealLine(**{**l.__dict__}) for l in existing]
    notes: List[dict] = []
    for ch in sorted(changes, key=lambda c: (c.eff, c.action)):
        live = [l for l in lines if not l.deleted]
        if ch.action == "END":
            hit = False
            for l in live:
                if l.exp > ch.eff:
                    hit = True
                    if l.eff > ch.eff:
                        l.deleted = True
                    else:
                        l.exp = ch.eff
            if not hit:
                notes.append({"action": "NONE", "change_id": ch.change_id,
                              "note": "No deal after this date: nothing to end."})
            continue
        assert ch.exp is not None and ch.price is not None and ch.mode
        E, X = ch.eff, ch.exp
        over = [l for l in live if l.eff <= X and l.exp >= E]
        if len(over) == 1 and over[0].eff <= E and over[0].exp >= X and _same_price(over[0], ch.price, ch.mode):
            notes.append({"action": "KEEP", "change_id": ch.change_id, "line_id": over[0].line_id,
                          "note": "Already a deal at this price for these dates."})
            continue
        for l in over:
            if l.eff < E and l.exp > X:
                lines.append(DealLine(eff=X + ONE_DAY, exp=l.exp, price=l.price, mode=l.mode,
                                      copy_of=l.line_id if l.line_id is not None else l.copy_of,
                                      change_id=l.change_id if l.line_id is None else None))
                l.exp = E - ONE_DAY
            elif l.eff < E:
                l.exp = E - ONE_DAY
            elif l.exp <= X:
                l.deleted = True
            else:
                l.eff = X + ONE_DAY
        lines.append(DealLine(eff=E, exp=X, price=ch.price, mode=ch.mode, change_id=ch.change_id))

    actions: List[dict] = []
    for l in lines:
        if l.line_id is None:
            if l.deleted:
                continue
            actions.append({"action": "SPLIT" if l.copy_of is not None and l.change_id is None else "ADD",
                            "line_id": None, "copy_of": l.copy_of, "change_id": l.change_id,
                            "new_eff": l.eff, "new_exp": l.exp, "price": l.price, "mode": l.mode})
            continue
        old_eff, old_exp = l.orig
        base = {"line_id": l.line_id, "old_eff": old_eff, "old_exp": old_exp,
                "price": l.price, "mode": l.mode}
        if l.deleted:
            actions.append({**base, "action": "DELETE"})
        elif (l.eff, l.exp) != (old_eff, old_exp):
            kind = "END" if l.eff == old_eff else ("MOVE" if l.exp == old_exp else "SHORTEN")
            actions.append({**base, "action": kind, "new_eff": l.eff, "new_exp": l.exp})
    return PlanResult(lines=[l for l in lines if not l.deleted], actions=actions + notes)


def validate_change_dates(action: str, eff: date, exp: Optional[date], today: date) -> Optional[str]:
    """None when fine, else the reason. A new deal can't start in the past
    (orders already delivered can't take it); an END can be yesterday (the
    deal stops from today)."""
    if action == "SET":
        if eff < today:
            return "can't start in the past"
        if exp is None or exp < eff:
            return "the expiry date is before the effective date"
    elif action == "END":
        if eff < today - ONE_DAY:
            return "can't end before yesterday"
    else:
        return f"unknown action {action!r}"
    return None


def overlapping_sets(changes: List[ItemChange]) -> bool:
    """True when two SET lines of one item overlap (ambiguous: which price?)."""
    sets = sorted((c for c in changes if c.action == "SET"), key=lambda c: c.eff)
    return any(b.eff <= a.exp for a, b in zip(sets, sets[1:]))


def contract_name(name: Optional[str]) -> str:
    return (name or "").strip()[:NAME_LEN]


# ---------------------------------------------------------------------------
# Evolution reads
# ---------------------------------------------------------------------------

def _iso(v):
    return v.isoformat() if v is not None else None


def _d(v) -> Optional[date]:
    if v is None:
        return None
    return v.date() if hasattr(v, "date") else v


def _status(eff: date, exp: date, today: date) -> str:
    if exp < today:
        return "EXPIRED"
    if eff > today:
        return "FUTURE"
    return "ACTIVE"


CONTRACTS_SQL = """
SELECT V.IDVD, V.iARAPID, V.iGroupID, V.cContractName, V.bOnHold,
       CAST(V.tDescription AS nvarchar(400)) AS tDescription,
       LTRIM(RTRIM(CL.Account)) AS Account, CL.Name AS CustomerName,
       LTRIM(RTRIM(G.Code)) AS GroupCode, G.Description AS GroupName,
       V._etblVDAR_dModifiedDate AS Modified,
       S.Lines, S.Active, S.Future
FROM dbo._etblVDAR V
LEFT JOIN dbo.Client CL ON CL.DCLink = V.iARAPID AND V.iARAPID > 0
LEFT JOIN dbo.CliClass G ON G.IdCliClass = V.iGroupID AND V.iGroupID > 0
OUTER APPLY (
    SELECT COUNT(*) AS Lines,
           SUM(CASE WHEN N.dEffDate <= :today AND N.dExpDate >= :today THEN 1 ELSE 0 END) AS Active,
           SUM(CASE WHEN N.dEffDate > :today THEN 1 ELSE 0 END) AS Future
    FROM dbo._etblVDLnAR N WHERE N.iVDID = V.IDVD
) S
WHERE (V.iARAPID > 0 OR V.iGroupID > 0)
  {where}
ORDER BY CASE WHEN V.iGroupID > 0 THEN 0 ELSE 1 END, ISNULL(G.Code, CL.Account), V.IDVD
"""


def _contract_out(r) -> dict:
    is_group = (r["iGroupID"] or 0) > 0 and not (r["iARAPID"] or 0) > 0
    return {
        "id": int(r["IDVD"]),
        "target_type": "GROUP" if is_group else "CUSTOMER",
        "target_id": int(r["iGroupID"] if is_group else r["iARAPID"]),
        "target_code": (r["GroupCode"] if is_group else r["Account"]) or "",
        "target_name": ((r["GroupName"] if is_group else r["CustomerName"]) or "").strip(),
        "name": (r["cContractName"] or "").strip(),
        "on_hold": bool(r["bOnHold"]),
        "description": (r["tDescription"] or "").strip(),
        "modified_at": _iso(r["Modified"]),
        "lines": int(r["Lines"] or 0), "active": int(r["Active"] or 0), "future": int(r["Future"] or 0),
    }


def list_contracts(db: Session, q: Optional[str] = None) -> List[dict]:
    where, params = "", {"today": date.today()}
    if q and q.strip():
        where = """AND (CL.Account LIKE :q OR CL.Name LIKE :q OR G.Code LIKE :q
                        OR G.Description LIKE :q OR V.cContractName LIKE :q)"""
        params["q"] = f"%{q.strip()}%"
    rows = db.execute(text(CONTRACTS_SQL.format(where=where)), params).mappings().all()
    return [_contract_out(r) for r in rows]


def _contract_row(db: Session, contract_id: int) -> dict:
    rows = db.execute(text(CONTRACTS_SQL.format(where="AND V.IDVD = :id")),
                      {"today": date.today(), "id": contract_id}).mappings().all()
    if not rows:
        raise HTTPException(404, f"Contract {contract_id} not found")
    return _contract_out(rows[0])


def find_contract(db: Session, target_type: str, target_id: int) -> Optional[int]:
    """The contract a target's deals go into: the customer's / group's
    contract (Evolution allows one per customer per branch; when there are
    more, the one with the most lines)."""
    if target_type == "CUSTOMER":
        where = "V.iARAPID = :t"
    elif target_type == "GROUP":
        where = "ISNULL(V.iARAPID, 0) = 0 AND V.iGroupID = :t"
    else:
        raise HTTPException(400, f"Unknown target type {target_type!r}")
    r = db.execute(text(f"""
        SELECT TOP 1 V.IDVD FROM dbo._etblVDAR V
        WHERE {where}
        ORDER BY (SELECT COUNT(*) FROM dbo._etblVDLnAR N WHERE N.iVDID = V.IDVD) DESC, V.IDVD
    """), {"t": target_id}).scalar()
    return int(r) if r is not None else None


def search_targets(db: Session, q: str) -> List[dict]:
    """Customers + groups matching `q`, each with its contract (if any)."""
    q = (q or "").strip()
    if len(q) < 1:
        return []
    like = f"%{q}%"
    groups = db.execute(text("""
        SELECT TOP 30 G.IdCliClass AS id, LTRIM(RTRIM(G.Code)) AS code, G.Description AS name,
               (SELECT COUNT(*) FROM dbo.Client C WHERE C.iClassID = G.IdCliClass) AS members,
               (SELECT TOP 1 V.IDVD FROM dbo._etblVDAR V
                WHERE ISNULL(V.iARAPID, 0) = 0 AND V.iGroupID = G.IdCliClass ORDER BY V.IDVD) AS contract_id
        FROM dbo.CliClass G
        WHERE G.Code LIKE :q OR G.Description LIKE :q
        ORDER BY G.Code
    """), {"q": like}).mappings().all()
    customers = db.execute(text("""
        SELECT TOP 30 CL.DCLink AS id, LTRIM(RTRIM(CL.Account)) AS code, CL.Name AS name,
               LTRIM(RTRIM(G.Code)) AS group_code,
               (SELECT TOP 1 V.IDVD FROM dbo._etblVDAR V WHERE V.iARAPID = CL.DCLink ORDER BY V.IDVD) AS contract_id
        FROM dbo.Client CL
        LEFT JOIN dbo.CliClass G ON G.IdCliClass = CL.iClassID
        WHERE CL.Account LIKE :q OR CL.Name LIKE :q
        ORDER BY CASE WHEN CL.Account LIKE :start THEN 0 ELSE 1 END, CL.Account
    """), {"q": like, "start": f"{q}%"}).mappings().all()
    out = [{"target_type": "GROUP", "target_id": int(r["id"]), "code": r["code"] or "",
            "name": (r["name"] or "").strip(), "members": int(r["members"] or 0),
            "contract_id": int(r["contract_id"]) if r["contract_id"] else None} for r in groups]
    out += [{"target_type": "CUSTOMER", "target_id": int(r["id"]), "code": r["code"] or "",
             "name": (r["name"] or "").strip(), "group_code": r["group_code"] or "",
             "contract_id": int(r["contract_id"]) if r["contract_id"] else None} for r in customers]
    return out


def _target_info(db: Session, target_type: str, target_id: int) -> dict:
    if target_type == "CUSTOMER":
        r = db.execute(text("""
            SELECT LTRIM(RTRIM(Account)) AS code, Name AS name, iARPriceListNameID AS list_id
            FROM dbo.Client WHERE DCLink = :t"""), {"t": target_id}).mappings().first()
    elif target_type == "GROUP":
        r = db.execute(text("""
            SELECT LTRIM(RTRIM(G.Code)) AS code, G.Description AS name,
                   (SELECT TOP 1 C.iARPriceListNameID FROM dbo.Client C
                    WHERE C.iClassID = G.IdCliClass AND C.iARPriceListNameID > 0
                    GROUP BY C.iARPriceListNameID ORDER BY COUNT(*) DESC) AS list_id
            FROM dbo.CliClass G WHERE G.IdCliClass = :t"""), {"t": target_id}).mappings().first()
    else:
        raise HTTPException(400, f"Unknown target type {target_type!r}")
    if not r:
        raise HTTPException(400, f"{target_type.lower()} {target_id} not found")
    return {"target_type": target_type, "target_id": target_id, "code": r["code"] or "",
            "name": (r["name"] or "").strip(), "price_list_id": int(r["list_id"]) if r["list_id"] else None}


def _contract_lines(db: Session, contract_ids: Iterable[int], stock_ids: Optional[Iterable[int]] = None,
                    from_date: Optional[date] = None) -> List[dict]:
    ids = sorted({int(i) for i in contract_ids})
    if not ids:
        return []
    where, params = ["N.iVDID IN :ids"], {"ids": ids}
    binds = [bindparam("ids", expanding=True)]
    if stock_ids is not None:
        sids = sorted({int(s) for s in stock_ids})
        if not sids:
            return []
        where.append("N.iStockID IN :sids")
        params["sids"] = sids
        binds.append(bindparam("sids", expanding=True))
    if from_date is not None:
        where.append("N.dExpDate >= :from")
        params["from"] = from_date
    rows = db.execute(text(f"""
        SELECT N.IDVDLn, N.iVDID, N.iStockID, LTRIM(RTRIM(S.Code)) AS code,
               LTRIM(RTRIM(S.Description_1)) AS description,
               N.dEffDate, N.dExpDate, N.cEnterInclExcl, N.bUseStockPrc, N.bIncremental,
               L.fPriceDisc, L.Levels, N._etblVDLnAR_dModifiedDate AS Modified
        FROM dbo._etblVDLnAR N
        JOIN dbo.StkItem S ON S.StockLink = N.iStockID
        OUTER APPLY (SELECT MIN(CASE WHEN LV.iLevel = 1 THEN LV.fPriceDisc END) AS fPriceDisc,
                            COUNT(*) AS Levels
                     FROM dbo._etblVDLnLvlAR LV WHERE LV.iVDLnID = N.IDVDLn) L
        WHERE {' AND '.join(where)}
        ORDER BY S.Code, N.dEffDate, N.IDVDLn
    """).bindparams(*binds), params).mappings().all()
    return [dict(r) for r in rows]


def _line_out(r, today: date) -> dict:
    eff, exp = _d(r["dEffDate"]), _d(r["dExpDate"])
    mode = (r["cEnterInclExcl"] or "").strip().upper()
    warn = None
    if not r["Levels"]:
        warn = "No price in Evolution (no price level): Evolution and the app ignore this line."
    elif int(r["Levels"]) > 1:
        warn = "Has quantity breaks in Evolution: the app uses the first level only."
    elif not r["bUseStockPrc"]:
        warn = "Saved in Evolution without 'unit price' / incl-excl: the app treats it as an incl unit price."
    return {
        "line_id": int(r["IDVDLn"]), "contract_id": int(r["iVDID"]), "stock_id": int(r["iStockID"]),
        "stock_code": r["code"], "description": r["description"] or "",
        "eff": _iso(eff), "exp": _iso(exp), "status": _status(eff, exp, today),
        "price": float(r["fPriceDisc"]) if r["fPriceDisc"] is not None else None,
        "mode": "E" if mode == "E" else "I", "warning": warn,
    }


def _list_prices(db: Session, list_id: Optional[int], stock_ids: Optional[List[int]] = None) -> Dict[int, dict]:
    """Price list incl / excl in 01.HOF_MAK (POL when MAK has none) per item."""
    if not list_id:
        return {}
    extra, params, binds = "", {"l": list_id, "mak": pl.WHSE_MAK, "pol": pl.WHSE_POL}, []
    if stock_ids is not None:
        if not stock_ids:
            return {}
        extra = "AND P.iStockID IN :sids"
        params["sids"] = sorted(set(stock_ids))
        binds.append(bindparam("sids", expanding=True))
    rows = db.execute(text(f"""
        SELECT P.iStockID, P.iWarehouseID, P.fInclPrice, P.fExclPrice
        FROM dbo._etblPriceListPrices P
        WHERE P.iPriceListNameID = :l AND P.iWarehouseID IN (:mak, :pol) {extra}
    """).bindparams(*binds), params).mappings().all()
    out: Dict[int, dict] = {}
    for r in rows:
        sid = int(r["iStockID"])
        if int(r["iWarehouseID"]) == pl.WHSE_MAK or sid not in out:
            out[sid] = {"incl": float(r["fInclPrice"] or 0), "excl": float(r["fExclPrice"] or 0)}
    return out


def _price_list_name(db: Session, list_id: Optional[int]) -> Optional[str]:
    if not list_id:
        return None
    return db.execute(text("SELECT cName FROM dbo._etblPriceListName WHERE IDPriceListName = :l"),
                      {"l": list_id}).scalar()


def contract_detail(db: Session, contract_id: int) -> dict:
    today = date.today()
    c = _contract_row(db, contract_id)
    info = _target_info(db, c["target_type"], c["target_id"])
    lines = [_line_out(r, today) for r in _contract_lines(db, [contract_id])]
    prices = _list_prices(db, info["price_list_id"], [l["stock_id"] for l in lines])
    for l in lines:
        lp = prices.get(l["stock_id"])
        l["list_incl"] = lp["incl"] if lp else None
    pending = db.execute(text(f"""
        SELECT B.idBatch, B.cStatus, B.cDescription
        FROM {T_BATCH} B JOIN {T_TARGET} T ON T.idBatch = B.idBatch
        WHERE B.cStatus IN ('DRAFT', 'SUBMITTED') AND T.cTargetType = :tt AND T.iTargetID = :ti
        ORDER BY B.idBatch DESC
    """), {"tt": c["target_type"], "ti": c["target_id"]}).mappings().all()
    return {**c, "price_list_id": info["price_list_id"],
            "price_list": _price_list_name(db, info["price_list_id"]),
            "deal_lines": lines,
            "pending_loads": [{"id": int(p["idBatch"]), "status": p["cStatus"],
                               "description": p["cDescription"] or ""} for p in pending]}


# ---------------------------------------------------------------------------
# Catalog for the load editor
# ---------------------------------------------------------------------------

CATALOG_SQL = """
SELECT STK.StockLink AS stock_id, LTRIM(RTRIM(STK.Code)) AS code,
       LTRIM(RTRIM(STK.Description_1)) AS description, GRP.StGroup AS item_group,
       CAST(ISNULL(NULLIF(STK.ulIIPerCrate, 0), 1) AS float) AS pack_size,
       CAST(ISNULL(TAX.TaxRate, 0) AS float) AS tax_rate,
       COALESCE(CM.AverageCost, CP.AverageCost) AS avg_cost
FROM dbo.StkItem STK
JOIN dbo._etblStockDetails DET ON DET.StockID = STK.StockLink AND DET.WhseID < 1
JOIN dbo.GrpTbl GRP ON GRP.idGrpTbl = DET.GroupID
LEFT JOIN dbo.TaxRate TAX ON TAX.idTaxRate = DET.TTInvID
LEFT JOIN dbo._etblStockCosts CM ON CM.StockID = STK.StockLink AND CM.WhseID = :mak AND CM.LotID = 0
                                AND CM.AverageCost > 0
LEFT JOIN dbo._etblStockCosts CP ON CP.StockID = STK.StockLink AND CP.WhseID = :pol AND CP.LotID = 0
                                AND CP.AverageCost > 0
WHERE ({scope})
ORDER BY STK.Code
"""


def _items(db: Session, stock_ids: Optional[Iterable[int]] = None) -> List[dict]:
    """Items deals can be loaded for: the price-batch item groups (every deal
    in Evolution is in them — checked 2026-11-17), plus any given items."""
    params = {"mak": pl.WHSE_MAK, "pol": pl.WHSE_POL, "groups": list(pl.ITEM_GROUPS),
              "excluded": list(pl.EXCLUDED_CODE_PREFIXES)}
    binds = [bindparam("groups", expanding=True), bindparam("excluded", expanding=True)]
    scope = "STK.ItemActive = 1 AND GRP.StGroup IN :groups AND LEFT(STK.Code, 2) NOT IN :excluded"
    extra = sorted({int(s) for s in (stock_ids or [])})
    if extra:
        scope = f"({scope}) OR STK.StockLink IN :sids"
        params["sids"] = extra
        binds.append(bindparam("sids", expanding=True))
    rows = db.execute(text(CATALOG_SQL.format(scope=scope)).bindparams(*binds), params).mappings().all()
    seen, out = set(), []
    for r in rows:
        sid = int(r["stock_id"])
        if sid in seen:
            continue
        seen.add(sid)
        out.append({"stock_id": sid, "code": r["code"], "description": r["description"] or "",
                    "item_group": r["item_group"], "pack_size": float(r["pack_size"] or 1),
                    "tax_rate": float(r["tax_rate"] or 0),
                    "cost": float(r["avg_cost"]) if r["avg_cost"] else None})
    return out


def catalog(db: Session, target_type: Optional[str], target_id: Optional[int],
            on_date: Optional[date] = None, stock_ids: Iterable[int] = ()) -> dict:
    """Items + the reference target's list price and deals (for comparison
    in the editor): `list_incl` / `list_excl` on the target's price list (a
    group: its customers' most common list), `deals` = the target's deal
    lines still running on/after `on_date`."""
    on_date = on_date or date.today()
    items = _items(db, stock_ids)
    ref = None
    if target_type and target_id is not None:
        ref = _target_info(db, target_type, target_id)
        prices = _list_prices(db, ref["price_list_id"])
        cid = find_contract(db, target_type, target_id)
        deals: Dict[int, List[dict]] = {}
        if cid:
            for r in _contract_lines(db, [cid], from_date=on_date):
                l = _line_out(r, date.today())
                deals.setdefault(l["stock_id"], []).append(l)
        for it in items:
            lp = prices.get(it["stock_id"])
            it["list_incl"] = lp["incl"] if lp else None
            it["list_excl"] = lp["excl"] if lp else None
            it["deals"] = deals.get(it["stock_id"], [])
        ref = {**ref, "contract_id": cid, "price_list": _price_list_name(db, ref["price_list_id"])}
    return {"reference": ref, "items": items}


# ---------------------------------------------------------------------------
# Deal loads
# ---------------------------------------------------------------------------

def _batch_row(db: Session, batch_id: int) -> dict:
    r = db.execute(text(f"SELECT * FROM {T_BATCH} WHERE idBatch = :id"), {"id": batch_id}).mappings().first()
    if not r:
        raise HTTPException(404, f"Deal load {batch_id} not found")
    return dict(r)


def batch_summaries(db: Session, status: Optional[str] = None, batch_id: Optional[int] = None) -> List[dict]:
    where, params = "", {}
    if batch_id is not None:
        where, params = "WHERE B.idBatch = :id", {"id": batch_id}
    elif status:
        where, params = "WHERE B.cStatus = :status", {"status": status}
    rows = db.execute(text(f"""
        SELECT B.*,
               Targets = STUFF((SELECT ', ' + ISNULL(T.cCode, '') FROM {T_TARGET} T
                                WHERE T.idBatch = B.idBatch ORDER BY T.iSortOrder
                                FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, ''),
               TargetCount = (SELECT COUNT(*) FROM {T_TARGET} T WHERE T.idBatch = B.idBatch),
               Lines = (SELECT COUNT(*) FROM {T_CHANGE} C WHERE C.idBatch = B.idBatch),
               LE.cEvent AS LastEvent, LE.cBy AS LastEventBy, LE.dtAt AS LastEventAt, LE.cNote AS LastEventNote,
               SE.cBy AS SubmittedBy, SE.dtAt AS SubmittedAt
        FROM {T_BATCH} B
        OUTER APPLY (SELECT TOP 1 E.cEvent, E.cBy, E.dtAt, E.cNote FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch ORDER BY E.idEvent DESC) LE
        OUTER APPLY (SELECT TOP 1 E.cBy, E.dtAt FROM {T_EVENT} E
                     WHERE E.idBatch = B.idBatch AND E.cEvent = 'SUBMITTED' ORDER BY E.idEvent DESC) SE
        {where}
        ORDER BY CASE B.cStatus WHEN 'SUBMITTED' THEN 0 WHEN 'DRAFT' THEN 1 ELSE 2 END, B.idBatch DESC
    """), params).mappings().all()
    return [{
        "id": int(r["idBatch"]), "description": r["cDescription"] or "", "status": r["cStatus"],
        "eff": _iso(r["dEffDate"]), "exp": _iso(r["dExpDate"]), "incl_excl": r["cInclExcl"],
        "adjust_note": r["cAdjustNote"] or "",
        "targets": r["Targets"] or "", "target_count": int(r["TargetCount"] or 0),
        "lines": int(r["Lines"] or 0),
        "created_by": r["cCreatedBy"], "created_at": _iso(r["dtCreatedAt"]),
        "updated_by": r["cUpdatedBy"], "updated_at": _iso(r["dtUpdatedAt"]),
        "applied_by": r["cAppliedBy"], "applied_at": _iso(r["dtAppliedAt"]),
        "cancelled_by": r["cCancelledBy"], "cancelled_at": _iso(r["dtCancelledAt"]),
        "submitted_by": r["SubmittedBy"], "submitted_at": _iso(r["SubmittedAt"]),
        "sent_back": r["cStatus"] == "DRAFT" and r["LastEvent"] == "RETURNED",
        "sent_back_by": r["LastEventBy"] if r["LastEvent"] == "RETURNED" else None,
        "sent_back_at": _iso(r["LastEventAt"]) if r["LastEvent"] == "RETURNED" else None,
        "sent_back_note": r["LastEventNote"] if r["LastEvent"] == "RETURNED" else None,
    } for r in rows]


def _targets_of(db: Session, batch_id: int) -> List[dict]:
    rows = db.execute(text(f"""
        SELECT cTargetType, iTargetID, cCode, cName FROM {T_TARGET} WHERE idBatch = :b ORDER BY iSortOrder
    """), {"b": batch_id}).mappings().all()
    return [{"target_type": r["cTargetType"], "target_id": int(r["iTargetID"]),
             "code": r["cCode"] or "", "name": r["cName"] or ""} for r in rows]


def _changes_of(db: Session, batch_id: int) -> List[dict]:
    rows = db.execute(text(f"""
        SELECT idChange, iStockID, cStockCode, cAction, dEffDate, dExpDate, cEnteredAs, cInclExcl,
               fEnteredPrice, fPackSize, fUnitPrice, fTaxRate, fAdjustPct
        FROM {T_CHANGE} WHERE idBatch = :b ORDER BY cStockCode, dEffDate
    """), {"b": batch_id}).mappings().all()
    out = []
    for r in rows:
        unit = float(r["fUnitPrice"]) if r["fUnitPrice"] is not None else None
        rate = float(r["fTaxRate"] or 0)
        incl = excl = None
        if unit is not None:
            incl, excl = incl_excl(unit, r["cInclExcl"] or "I", rate)
        out.append({
            "id": int(r["idChange"]), "stock_id": int(r["iStockID"]), "stock_code": r["cStockCode"],
            "action": r["cAction"], "eff": _iso(r["dEffDate"]), "exp": _iso(r["dExpDate"]),
            "entered_as": r["cEnteredAs"], "incl_excl": r["cInclExcl"],
            "entered_price": float(r["fEnteredPrice"]) if r["fEnteredPrice"] is not None else None,
            "pack_size": float(r["fPackSize"]) if r["fPackSize"] is not None else None,
            "unit_price": unit, "unit_incl": incl, "unit_excl": excl, "tax_rate": rate,
            "adjust_pct": float(r["fAdjustPct"]) if r["fAdjustPct"] is not None else None,
        })
    return out


def _mark_approval_changes(db: Session, batch_id: int, status: str, changes: List[dict]) -> List[dict]:
    for c in changes:
        c["submitted_price"], c["submitted_exp"], c["changed_at_approval"] = None, None, False
    if status == "DRAFT":
        return []
    sent = db.execute(text(f"""
        SELECT iStockID, dEffDate, cStockCode, cAction, dExpDate, fUnitPrice, cInclExcl
        FROM {T_SUBMITTED} WHERE idBatch = :b"""), {"b": batch_id}).mappings().all()
    if not sent:
        return []
    by_key = {(int(r["iStockID"]), _iso(r["dEffDate"])): r for r in sent}
    seen = set()
    for c in changes:
        k = (c["stock_id"], c["eff"])
        seen.add(k)
        r = by_key.get(k)
        if r is None:
            c["changed_at_approval"] = True
            continue
        sp = float(r["fUnitPrice"]) if r["fUnitPrice"] is not None else None
        c["submitted_price"], c["submitted_exp"] = sp, _iso(r["dExpDate"])
        c["changed_at_approval"] = (
            r["cAction"] != c["action"] or _iso(r["dExpDate"]) != c["exp"]
            or (r["cInclExcl"] or None) != (c["incl_excl"] or None)
            or (sp is None) != (c["unit_price"] is None)
            or (sp is not None and abs(sp - c["unit_price"]) >= 0.000005))
    return [{"stock_id": k[0], "eff": k[1], "stock_code": r["cStockCode"], "action": r["cAction"],
             "unit_price": float(r["fUnitPrice"]) if r["fUnitPrice"] is not None else None}
            for k, r in by_key.items() if k not in seen]


def batch_detail(db: Session, batch_id: int) -> dict:
    found = batch_summaries(db, batch_id=batch_id)
    if not found:
        raise HTTPException(404, f"Deal load {batch_id} not found")
    s = found[0]
    changes = _changes_of(db, batch_id)
    removed = _mark_approval_changes(db, batch_id, s["status"], changes)
    history = db.execute(text(
        f"SELECT cEvent, cBy, dtAt, cNote FROM {T_EVENT} WHERE idBatch = :id ORDER BY idEvent"
    ), {"id": batch_id}).mappings().all()
    targets = _targets_of(db, batch_id)
    for t in targets:
        t["contract_id"] = find_contract(db, t["target_type"], t["target_id"])
    log = []
    if s["status"] == "APPLIED":
        log = write_log(db, batch_id=batch_id)
    return {**s, "target_list": targets, "changes": changes, "removed_at_approval": removed,
            "history": [{"event": h["cEvent"], "by": h["cBy"], "at": _iso(h["dtAt"]), "note": h["cNote"]}
                        for h in history],
            "write_log": log}


def _validate_targets(db: Session, targets: List[dict]) -> List[dict]:
    if not targets:
        raise HTTPException(400, "Pick at least one customer or group.")
    if len(targets) > MAX_TARGETS:
        raise HTTPException(400, f"At most {MAX_TARGETS} customers / groups in one load.")
    seen, out = set(), []
    for t in targets:
        tt, ti = (t.get("target_type") or "").upper(), int(t.get("target_id"))
        if tt not in TARGET_TYPES:
            raise HTTPException(400, f"Unknown target type {tt!r}.")
        if (tt, ti) in seen:
            raise HTTPException(400, "A customer / group is in the load twice.")
        seen.add((tt, ti))
        out.append(_target_info(db, tt, ti))
    return out


def _write_targets(db: Session, batch_id: int, targets: List[dict]) -> None:
    db.execute(text(f"DELETE FROM {T_TARGET} WHERE idBatch = :b"), {"b": batch_id})
    for i, t in enumerate(targets):
        db.execute(text(f"""
            INSERT INTO {T_TARGET} (idBatch, cTargetType, iTargetID, cCode, cName, iSortOrder)
            VALUES (:b, :tt, :ti, :c, :n, :o)"""),
            {"b": batch_id, "tt": t["target_type"], "ti": t["target_id"], "c": t["code"][:50],
             "n": t["name"][:100], "o": i})


def create_batch(db: Session, username: str, description: Optional[str], eff: date, exp: date,
                 incl_excl_mode: str, targets: List[dict]) -> int:
    err = validate_change_dates("SET", eff, exp, date.today())
    if err:
        raise HTTPException(400, f"Default dates: {err}.")
    infos = _validate_targets(db, targets)
    bid = db.execute(text(f"""
        INSERT INTO {T_BATCH} (cDescription, dEffDate, dExpDate, cInclExcl, cStatus, cCreatedBy)
        OUTPUT inserted.idBatch VALUES (:d, :e, :x, :ie, 'DRAFT', :u)
    """), {"d": (description or "").strip()[:200] or None, "e": eff, "x": exp,
           "ie": "E" if incl_excl_mode == "E" else "I", "u": username}).scalar()
    _write_targets(db, int(bid), infos)
    db.commit()
    return int(bid)


def save_batch(db: Session, batch_id: int, username: str, description: Optional[str], eff: date, exp: date,
               incl_excl_mode: str, adjust_note: Optional[str], targets: List[dict], changes: List[dict],
               can_approve: bool = False) -> None:
    """Replace a load's header, targets and lines (a draft; or one awaiting
    approval, by an approver — logged EDITED). Unit prices are recalculated
    here from what was typed + Evolution's pack size."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] == "SUBMITTED":
        if not can_approve:
            raise HTTPException(409, f"Deal load {batch_id} is waiting for approval. Take it back to draft "
                                     "to change it, or ask the approver.")
    elif b["cStatus"] != "DRAFT":
        raise HTTPException(409, f"Deal load {batch_id} is {b['cStatus'].lower()}: only drafts can be edited.")
    today = date.today()
    err = validate_change_dates("SET", eff, exp, today)
    if err:
        raise HTTPException(400, f"Default dates: {err}.")
    infos = _validate_targets(db, targets)
    if len(changes) > MAX_LINES:
        raise HTTPException(400, f"At most {MAX_LINES} lines in one load.")
    items = {i["stock_id"]: i for i in _items(db, [int(c["stock_id"]) for c in changes])}
    rows, per_item, seen = [], {}, set()
    for c in changes:
        sid = int(c["stock_id"])
        it = items.get(sid)
        if not it:
            raise HTTPException(400, f"Stock item {sid} not found.")
        action = (c.get("action") or "SET").upper()
        ce = c.get("eff") or eff
        cx = c.get("exp") if action == "SET" else None
        if action == "SET" and cx is None:
            cx = exp
        ce = date.fromisoformat(ce) if isinstance(ce, str) else ce
        cx = date.fromisoformat(cx) if isinstance(cx, str) else cx
        err = validate_change_dates(action, ce, cx, today)
        if err:
            raise HTTPException(400, f"{it['code']}: {err}.")
        if (sid, ce) in seen:
            raise HTTPException(400, f"{it['code']} is in the load twice from {ce:%d/%m/%Y}.")
        seen.add((sid, ce))
        row = {"b": batch_id, "s": sid, "code": it["code"][:20], "a": action, "e": ce, "x": cx,
               "as": None, "ie": None, "ep": None, "pack": None, "unit": None,
               "rate": it["tax_rate"], "pct": c.get("adjust_pct")}
        if action == "SET":
            mode = (c.get("incl_excl") or incl_excl_mode or "I").upper()
            try:
                unit = unit_from_entry(c.get("entered_as") or "U", float(c.get("entered_price") or 0),
                                       it["pack_size"])
            except ValueError as e:
                raise HTTPException(400, f"{it['code']}: {e}")
            row.update({"as": c.get("entered_as") or "U", "ie": "E" if mode == "E" else "I",
                        "ep": price5(float(c["entered_price"])), "pack": it["pack_size"], "unit": unit})
        rows.append(row)
        per_item.setdefault(sid, []).append(ItemChange(action, ce, cx))
    for sid, chs in per_item.items():
        if overlapping_sets(chs):
            raise HTTPException(400, f"{items[sid]['code']}: two prices in the load overlap in dates.")

    db.execute(text(f"""
        UPDATE {T_BATCH} SET cDescription = :d, dEffDate = :e, dExpDate = :x, cInclExcl = :ie,
               cAdjustNote = :an, cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idBatch = :b"""),
        {"d": (description or "").strip()[:200] or None, "e": eff, "x": exp,
         "ie": "E" if incl_excl_mode == "E" else "I", "an": (adjust_note or "").strip()[:400] or None,
         "u": username, "b": batch_id})
    _write_targets(db, batch_id, infos)
    db.execute(text(f"DELETE FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id})
    if rows:
        db.execute(text(f"""
            INSERT INTO {T_CHANGE} (idBatch, iStockID, cStockCode, cAction, dEffDate, dExpDate, cEnteredAs,
                cInclExcl, fEnteredPrice, fPackSize, fUnitPrice, fTaxRate, fAdjustPct)
            VALUES (:b, :s, :code, :a, :e, :x, :as, :ie, :ep, :pack, :unit, :rate, :pct)"""), rows)
    if b["cStatus"] == "SUBMITTED":
        _event(db, batch_id, "EDITED", username)
    db.commit()


def _event(db: Session, batch_id: int, event: str, username: str, note: Optional[str] = None) -> None:
    db.execute(text(f"INSERT INTO {T_EVENT} (idBatch, cEvent, cBy, cNote) VALUES (:b, :e, :u, :n)"),
               {"b": batch_id, "e": event, "u": (username or "")[:50], "n": note or None})


def _require_lines(db: Session, batch_id: int) -> None:
    n = db.execute(text(f"SELECT COUNT(*) FROM {T_CHANGE} WHERE idBatch = :b"), {"b": batch_id}).scalar()
    if not n:
        raise HTTPException(400, "The load has no lines yet.")


def _require_dates_ok(db: Session, batch_id: int) -> None:
    today = date.today()
    for c in _changes_of(db, batch_id):
        err = validate_change_dates(c["action"], date.fromisoformat(c["eff"]),
                                    date.fromisoformat(c["exp"]) if c["exp"] else None, today)
        if err:
            raise HTTPException(400, f"{c['stock_code']}: {err}. Change the dates first.")


def submit_batch(db: Session, batch_id: int, username: str) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "DRAFT":
        raise HTTPException(409, f"Deal load {batch_id} is {b['cStatus'].lower()}, not a draft.")
    _require_lines(db, batch_id)
    _require_dates_ok(db, batch_id)
    db.execute(text(f"UPDATE {T_BATCH} SET cStatus = 'SUBMITTED' WHERE idBatch = :b AND cStatus = 'DRAFT'"),
               {"b": batch_id})
    db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b"), {"b": batch_id})
    db.execute(text(f"""
        INSERT INTO {T_SUBMITTED} (idBatch, iStockID, dEffDate, cStockCode, cAction, dExpDate, fUnitPrice, cInclExcl)
        SELECT idBatch, iStockID, dEffDate, cStockCode, cAction, dExpDate, fUnitPrice, cInclExcl
        FROM {T_CHANGE} WHERE idBatch = :b"""), {"b": batch_id})
    _event(db, batch_id, "SUBMITTED", username)
    db.commit()


def _back_to_draft(db: Session, batch_id: int, event: str, username: str, note: Optional[str]) -> None:
    db.execute(text(f"""
        UPDATE {T_BATCH} SET cStatus = 'DRAFT', cUpdatedBy = :u, dtUpdatedAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus = 'SUBMITTED'"""), {"u": username, "b": batch_id})
    db.execute(text(f"DELETE FROM {T_SUBMITTED} WHERE idBatch = :b"), {"b": batch_id})
    _event(db, batch_id, event, username, note)
    db.commit()


def withdraw_batch(db: Session, batch_id: int, username: str) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "SUBMITTED":
        raise HTTPException(409, f"Deal load {batch_id} isn't waiting for approval.")
    last = db.execute(text(f"SELECT TOP 1 cEvent FROM {T_EVENT} WHERE idBatch = :b ORDER BY idEvent DESC"),
                      {"b": batch_id}).scalar()
    if last == "EDITED":
        raise HTTPException(409, "The approver has already changed this load. Ask them to send it back.")
    _back_to_draft(db, batch_id, "WITHDRAWN", username, None)


def return_batch(db: Session, batch_id: int, username: str, note: str) -> None:
    note = (note or "").strip()
    if not note:
        raise HTTPException(400, "Say why the load is sent back.")
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "SUBMITTED":
        raise HTTPException(409, f"Deal load {batch_id} isn't waiting for approval.")
    _back_to_draft(db, batch_id, "RETURNED", username, note[:400])


def cancel_batch(db: Session, batch_id: int, username: str) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] not in ("DRAFT", "SUBMITTED"):
        raise HTTPException(409, f"Deal load {batch_id} is {b['cStatus'].lower()} and can't be cancelled.")
    db.execute(text(f"""
        UPDATE {T_BATCH} SET cStatus = 'CANCELLED', cCancelledBy = :u, dtCancelledAt = SYSDATETIME()
        WHERE idBatch = :b AND cStatus IN ('DRAFT', 'SUBMITTED')"""), {"u": username, "b": batch_id})
    _event(db, batch_id, "CANCELLED", username)
    db.commit()


def delete_draft(db: Session, batch_id: int) -> None:
    b = _batch_row(db, batch_id)
    if b["cStatus"] != "DRAFT":
        raise HTTPException(409, "Only a draft can be deleted (cancel it instead).")
    db.execute(text(f"DELETE FROM {T_BATCH} WHERE idBatch = :b AND cStatus = 'DRAFT'"), {"b": batch_id})
    db.commit()


def count_awaiting_approval(db: Session) -> int:
    return int(db.execute(text(f"SELECT COUNT(*) FROM {T_BATCH} WHERE cStatus = 'SUBMITTED'")).scalar() or 0)


def count_sent_back(db: Session, username: str) -> int:
    return int(db.execute(text(f"""
        SELECT COUNT(*) FROM {T_BATCH} B
        CROSS APPLY (SELECT TOP 1 E.cEvent FROM {T_EVENT} E WHERE E.idBatch = B.idBatch ORDER BY E.idEvent DESC) LE
        CROSS APPLY (SELECT TOP 1 E.cBy FROM {T_EVENT} E WHERE E.idBatch = B.idBatch AND E.cEvent = 'SUBMITTED'
                     ORDER BY E.idEvent DESC) SE
        WHERE B.cStatus = 'DRAFT' AND LE.cEvent = 'RETURNED' AND LOWER(SE.cBy) = LOWER(:u)
    """), {"u": (username or "").strip()}).scalar() or 0)


# ---------------------------------------------------------------------------
# Preview + write to Evolution
# ---------------------------------------------------------------------------

def _plan(db: Session, batch_id: int) -> List[dict]:
    """Per target: its contract (or None = created on approval) and, per
    item, the actions plan_item works out against Evolution as it is now."""
    today = date.today()
    targets = _targets_of(db, batch_id)
    changes = _changes_of(db, batch_id)
    by_item: Dict[int, List[dict]] = {}
    for c in changes:
        by_item.setdefault(c["stock_id"], []).append(c)
    stock_ids = list(by_item)
    cids = {(t["target_type"], t["target_id"]): find_contract(db, t["target_type"], t["target_id"])
            for t in targets}
    existing_rows = _contract_lines(db, [c for c in cids.values() if c], stock_ids,
                                    from_date=today - ONE_DAY)
    existing: Dict[Tuple[int, int], List[DealLine]] = {}
    for r in existing_rows:
        if r["fPriceDisc"] is None:
            continue                       # no price level: ignored by Evolution and the app
        existing.setdefault((int(r["iVDID"]), int(r["iStockID"])), []).append(DealLine(
            eff=_d(r["dEffDate"]), exp=_d(r["dExpDate"]), price=float(r["fPriceDisc"]),
            mode="E" if (r["cEnterInclExcl"] or "").upper() == "E" else "I", line_id=int(r["IDVDLn"])))
    out = []
    for t in targets:
        cid = cids[(t["target_type"], t["target_id"])]
        items = []
        for sid, chs in by_item.items():
            plan = plan_item(existing.get((cid, sid), []) if cid else [], [
                ItemChange(c["action"], date.fromisoformat(c["eff"]),
                           date.fromisoformat(c["exp"]) if c["exp"] else None,
                           c["unit_price"], c["incl_excl"], c["id"]) for c in chs])
            items.append({"stock_id": sid, "stock_code": chs[0]["stock_code"], "actions": plan.actions})
        on_hold = bool(db.execute(text("SELECT bOnHold FROM dbo._etblVDAR WHERE IDVD = :c"),
                                  {"c": cid}).scalar()) if cid else False
        out.append({**t, "contract_id": cid, "on_hold": on_hold, "items": items})
    return out


def _jsonable_actions(actions: List[dict]) -> List[dict]:
    return [{k: (_iso(v) if isinstance(v, date) else v) for k, v in a.items()} for a in actions]


def preview(db: Session, batch_id: int) -> dict:
    """What approving the load will write to Evolution, per contract."""
    plan = _plan(db, batch_id)
    counts: Dict[str, int] = {}
    for t in plan:
        if t["contract_id"] is None:
            counts["CONTRACT_NEW"] = counts.get("CONTRACT_NEW", 0) + 1
        for it in t["items"]:
            it["actions"] = _jsonable_actions(it["actions"])
            for a in it["actions"]:
                counts[a["action"]] = counts.get(a["action"], 0) + 1
    return {"targets": plan, "counts": counts}


def next_id(db: Session, table: str, column: str) -> int:
    """The next head-office row number, as Evolution allocates it: the
    highest number below the branch ranges + 1 (see module docstring)."""
    return int(db.execute(text(
        f"SELECT ISNULL(MAX({column}), 0) + 1 FROM dbo.{table} WITH (UPDLOCK, HOLDLOCK) WHERE {column} < :lim"
    ), {"lim": HO_ID_LIMIT}).scalar())


def _agent_id(db: Session, username: str) -> Optional[int]:
    r = db.execute(text("SELECT TOP 1 idAgents FROM dbo._rtblAgents WHERE cAgentName = :n ORDER BY bAgentActive DESC"),
                   {"n": (username or "").strip()}).scalar()
    return int(r) if r is not None else None


def _log(db: Session, username: str, batch_id: Optional[int], target: dict, contract_id: int, action: str,
         **kw) -> None:
    db.execute(text(f"""
        INSERT INTO {T_LOG} (idBatch, idChange, cTargetType, iTargetID, cTargetCode, iContractID, cAction,
            iVDLnID, cStockCode, dOldEff, dOldExp, dNewEff, dNewExp, fOldPrice, fNewPrice, cInclExcl, cNote, cBy)
        VALUES (:b, :ch, :tt, :ti, :tc, :c, :a, :ln, :sc, :oe, :ox, :ne, :nx, :op, :np, :ie, :note, :u)"""),
        {"b": batch_id, "ch": kw.get("change_id"), "tt": target["target_type"], "ti": target["target_id"],
         "tc": (target.get("code") or "")[:50], "c": contract_id, "a": action, "ln": kw.get("line_id"),
         "sc": kw.get("stock_code"), "oe": kw.get("old_eff"), "ox": kw.get("old_exp"),
         "ne": kw.get("new_eff"), "nx": kw.get("new_exp"), "op": kw.get("old_price"),
         "np": kw.get("new_price"), "ie": kw.get("mode"), "note": kw.get("note"), "u": (username or "")[:50]})


def _audit_cols(prefix: str) -> str:
    return (f"{prefix}_iBranchID, {prefix}_dCreatedDate, {prefix}_dModifiedDate, {prefix}_iCreatedBranchID, "
            f"{prefix}_iModifiedBranchID, {prefix}_iCreatedAgentID, {prefix}_iModifiedAgentID")


_AUDIT_VALUES = ":br, SYSUTCDATETIME(), SYSUTCDATETIME(), 0, 0, :ag, :ag"


def _insert_contract(db: Session, target: dict, name: str, on_hold: bool, description: Optional[str],
                     agent: Optional[int]) -> int:
    cid = next_id(db, "_etblVDAR", "IDVD")
    db.execute(text(f"""
        SET IDENTITY_INSERT dbo._etblVDAR ON;
        INSERT INTO dbo._etblVDAR (IDVD, iARAPID, iGroupID, iCurrencyID, cContractName, bOnHold, tDescription,
            bARAPAll, bIsTemplate, {_audit_cols('_etblVDAR')})
        VALUES (:id, :ar, :grp, 0, :name, :hold, :descr, 0, 0, {_AUDIT_VALUES});
        SET IDENTITY_INSERT dbo._etblVDAR OFF;"""),
        {"id": cid, "ar": target["target_id"] if target["target_type"] == "CUSTOMER" else 0,
         "grp": target["target_id"] if target["target_type"] == "GROUP" else 0,
         "name": contract_name(name), "hold": 1 if on_hold else 0, "descr": (description or "").strip(),
         "br": HO_BRANCH_ID, "ag": agent})
    return cid


def _insert_line(db: Session, contract_id: int, stock_id: int, eff: date, exp: date, price: float, mode: str,
                 agent: Optional[int]) -> int:
    lid = next_id(db, "_etblVDLnAR", "IDVDLn")
    db.execute(text(f"""
        SET IDENTITY_INSERT dbo._etblVDLnAR ON;
        INSERT INTO dbo._etblVDLnAR (IDVDLn, iVDID, iStockID, iStGroupID, iCurrencyID, dEffDate, dExpDate,
            bUseStockPrc, cEnterInclExcl, bIncremental, bStockAll, {_audit_cols('_etblVDLnAR')})
        VALUES (:id, :vd, :s, 0, 0, :e, :x, 1, :m, 0, 0, {_AUDIT_VALUES});
        SET IDENTITY_INSERT dbo._etblVDLnAR OFF;"""),
        {"id": lid, "vd": contract_id, "s": stock_id, "e": eff, "x": exp, "m": mode,
         "br": HO_BRANCH_ID, "ag": agent})
    lvl = next_id(db, "_etblVDLnLvlAR", "IDVDLnLvl")
    db.execute(text("""
        SET IDENTITY_INSERT dbo._etblVDLnLvlAR ON;
        INSERT INTO dbo._etblVDLnLvlAR (IDVDLnLvl, iVDLnID, iLevel, fQuantity, fPriceDisc, iVDUOMID,
            _etblVDLnLvlAR_dCreatedDate, _etblVDLnLvlAR_dModifiedDate, _etblVDLnLvlAR_iCreatedBranchID,
            _etblVDLnLvlAR_iModifiedBranchID, _etblVDLnLvlAR_iCreatedAgentID, _etblVDLnLvlAR_iModifiedAgentID)
        VALUES (:id, :ln, 1, 1, :p, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), 0, 0, :ag, :ag);
        SET IDENTITY_INSERT dbo._etblVDLnLvlAR OFF;"""),
        {"id": lvl, "ln": lid, "p": float(price), "ag": agent})
    return lid


def _update_line_dates(db: Session, line_id: int, eff: date, exp: date, agent: Optional[int]) -> None:
    db.execute(text("""
        UPDATE dbo._etblVDLnAR
        SET dEffDate = :e, dExpDate = :x, _etblVDLnAR_dModifiedDate = SYSUTCDATETIME(),
            _etblVDLnAR_iModifiedBranchID = 0, _etblVDLnAR_iModifiedAgentID = :ag
        WHERE IDVDLn = :id"""), {"e": eff, "x": exp, "ag": agent, "id": line_id})


def _delete_line(db: Session, line_id: int) -> None:
    db.execute(text("DELETE FROM dbo._etblVDLnLvlAR WHERE iVDLnID = :id"), {"id": line_id})
    db.execute(text("DELETE FROM dbo._etblVDLnAR WHERE IDVDLn = :id"), {"id": line_id})


def approve_batch(db: Session, batch_id: int, username: str) -> dict:
    """Approve a DRAFT / SUBMITTED load: write it to Evolution now, in ONE
    transaction (all or nothing), under an app lock, then mark it APPLIED."""
    b = _batch_row(db, batch_id)
    if b["cStatus"] not in ("DRAFT", "SUBMITTED"):
        raise HTTPException(409, f"Deal load {batch_id} is {b['cStatus'].lower()}.")
    _require_lines(db, batch_id)
    _require_dates_ok(db, batch_id)
    agent = _agent_id(db, username)
    counts: Dict[str, int] = {}

    def bump(k):
        counts[k] = counts.get(k, 0) + 1

    try:
        lock = db.execute(text("""
            SET NOCOUNT ON; DECLARE @r INT;
            EXEC @r = sp_getapplock @Resource = 'SOWriteDeals', @LockMode = 'Exclusive',
                                    @LockOwner = 'Transaction', @LockTimeout = 30000;
            SELECT @r;""")).scalar()
        if lock is None or int(lock) < 0:
            raise HTTPException(409, "Another deal load is being written. Try again in a minute.")
        plan = _plan(db, batch_id)        # re-planned inside the lock: Evolution as it is now
        codes = {c["id"]: c for c in _changes_of(db, batch_id)}
        for t in plan:
            cid = t["contract_id"]
            if cid is None:
                cid = _insert_contract(db, t, t["name"] or t["code"], False, None, agent)
                _log(db, username, batch_id, t, cid, "CONTRACT_NEW", note=contract_name(t["name"] or t["code"]))
                bump("CONTRACT_NEW")
            # New lines first, removals last: a load never re-uses a line
            # number it has just freed (next_id = highest + 1).
            order = {"ADD": 0, "SPLIT": 0, "END": 1, "MOVE": 1, "SHORTEN": 1, "DELETE": 2}
            steps = sorted(((it, a) for it in t["items"] for a in it["actions"]),
                           key=lambda x: order.get(x[1]["action"], 3))
            for it, a in steps:
                kind = a["action"]
                common = {"stock_code": it["stock_code"], "mode": a.get("mode"),
                          "change_id": a.get("change_id")}
                if kind in ("ADD", "SPLIT"):
                    lid = _insert_line(db, cid, it["stock_id"], a["new_eff"], a["new_exp"], a["price"],
                                       a["mode"], agent)
                    _log(db, username, batch_id, t, cid, kind, line_id=lid, new_eff=a["new_eff"],
                         new_exp=a["new_exp"], new_price=a["price"],
                         note=f"continues line {a['copy_of']}" if kind == "SPLIT" else None, **common)
                elif kind in ("END", "MOVE", "SHORTEN"):
                    _update_line_dates(db, a["line_id"], a["new_eff"], a["new_exp"], agent)
                    _log(db, username, batch_id, t, cid, kind, line_id=a["line_id"], old_eff=a["old_eff"],
                         old_exp=a["old_exp"], new_eff=a["new_eff"], new_exp=a["new_exp"],
                         old_price=a["price"], **common)
                elif kind == "DELETE":
                    _delete_line(db, a["line_id"])
                    _log(db, username, batch_id, t, cid, kind, line_id=a["line_id"], old_eff=a["old_eff"],
                         old_exp=a["old_exp"], old_price=a["price"], **common)
                else:
                    continue          # KEEP / NONE: nothing written
                bump(kind)
        db.execute(text(f"""
            UPDATE {T_BATCH} SET cStatus = 'APPLIED', cAppliedBy = :u, dtAppliedAt = SYSDATETIME()
            WHERE idBatch = :b AND cStatus IN ('DRAFT', 'SUBMITTED')"""), {"u": username, "b": batch_id})
        _event(db, batch_id, "APPROVED", username)
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("deal load %s: write to Evolution failed, rolled back", batch_id)
        raise
    return {"written": counts}


# ---------------------------------------------------------------------------
# Contract header (approvers; written straight away, logged)
# ---------------------------------------------------------------------------

def create_contract(db: Session, username: str, target_type: str, target_id: int, name: Optional[str],
                    on_hold: bool, description: Optional[str]) -> int:
    info = _target_info(db, target_type, target_id)
    if find_contract(db, target_type, target_id):
        raise HTTPException(409, f"{info['code']} already has a contract: add deals to it instead.")
    agent = _agent_id(db, username)
    try:
        db.execute(text("""
            SET NOCOUNT ON; DECLARE @r INT;
            EXEC @r = sp_getapplock @Resource = 'SOWriteDeals', @LockMode = 'Exclusive',
                                    @LockOwner = 'Transaction', @LockTimeout = 30000;"""))
        cid = _insert_contract(db, info, name or info["name"], on_hold, description, agent)
        _log(db, username, None, info, cid, "CONTRACT_NEW", note=contract_name(name or info["name"]))
        db.commit()
    except Exception:
        db.rollback()
        raise
    return cid


def update_contract(db: Session, username: str, contract_id: int, name: Optional[str], on_hold: bool,
                    description: Optional[str]) -> None:
    c = _contract_row(db, contract_id)
    agent = _agent_id(db, username)
    changes = []
    if contract_name(name) != c["name"]:
        changes.append(f"name '{c['name']}' -> '{contract_name(name)}'")
    if bool(on_hold) != c["on_hold"]:
        changes.append("put ON HOLD" if on_hold else "taken off hold")
    if (description or "").strip() != c["description"]:
        changes.append("description changed")
    if not changes:
        return
    db.execute(text("""
        UPDATE dbo._etblVDAR SET cContractName = :n, bOnHold = :h, tDescription = :d,
               _etblVDAR_dModifiedDate = SYSUTCDATETIME(), _etblVDAR_iModifiedBranchID = 0,
               _etblVDAR_iModifiedAgentID = :ag
        WHERE IDVD = :id"""), {"n": contract_name(name), "h": 1 if on_hold else 0,
                               "d": (description or "").strip(), "ag": agent, "id": contract_id})
    _log(db, username, None, {"target_type": c["target_type"], "target_id": c["target_id"],
                              "code": c["target_code"]}, contract_id, "CONTRACT_EDIT", note="; ".join(changes)[:400])
    db.commit()


def write_log(db: Session, batch_id: Optional[int] = None, contract_id: Optional[int] = None,
              limit: int = 500) -> List[dict]:
    where, params = [], {"n": limit}
    if batch_id is not None:
        where.append("idBatch = :b")
        params["b"] = batch_id
    if contract_id is not None:
        where.append("iContractID = :c")
        params["c"] = contract_id
    rows = db.execute(text(f"""
        SELECT TOP (:n) * FROM {T_LOG} {('WHERE ' + ' AND '.join(where)) if where else ''} ORDER BY idLog DESC
    """), params).mappings().all()
    return [{"id": int(r["idLog"]), "batch_id": r["idBatch"], "contract_id": int(r["iContractID"]),
             "target_code": r["cTargetCode"], "action": r["cAction"], "line_id": r["iVDLnID"],
             "stock_code": r["cStockCode"], "old_eff": _iso(r["dOldEff"]), "old_exp": _iso(r["dOldExp"]),
             "new_eff": _iso(r["dNewEff"]), "new_exp": _iso(r["dNewExp"]),
             "old_price": r["fOldPrice"], "new_price": r["fNewPrice"], "mode": r["cInclExcl"],
             "note": r["cNote"], "by": r["cBy"], "at": _iso(r["dtAt"])} for r in rows]
