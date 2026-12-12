"""Price Enquiry (2026-12-09) — inside Price Batches.

  * Price list view: one price list's items as Evolution has them per
    warehouse (01.HOF_MAK / 01.HOF_POL, incl / excl), scheduled changes
    (approved but not in Evolution yet, or waiting in a draft / for approval),
    the last batch that changed each item, and problems (incl / excl don't
    match, MAK <> POL).
  * Change prices: ticked items -> a DRAFT batch for that list with the
    current prices filled in (the user types over them; approval as usual).
  * Customer price check: for a customer, a delivery date, one / some / all
    items on their price list and one or both warehouses — one row per thing
    that could set the price (customer deal, group deal, price list per
    warehouse, scheduled batch) and which one is charged.

PERFORMANCE: on a click only (no timers). The view reads one price list;
the check reads one customer's price list (at most a few hundred items) and
runs the price resolver once per warehouse asked for.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Dict, List, Optional

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from services import price_lists as pl
from services import pricing_whse, proposals
from services.pricing import price_list_row_broken, resolve_customer_prices

PRICE_EPS = 0.000005


def _wh(db: Session) -> Dict[str, tuple]:
    """{key: (warehouse id, code)} of the pricing warehouses, the main one
    first (services/pricing_whse.py; default MAK 49, POL 48)."""
    return {w.key: (w.id, w.code) for w in pricing_whse.warehouses(db)}


def _iso(v):
    return v.isoformat() if v is not None else None


def _day(v) -> Optional[str]:
    return str(v)[:10] if v is not None else None


def _whse_keys(db: Session, whse: str) -> List[str]:
    wh = _wh(db)
    w = (whse or "ALL").upper()
    if w == "ALL":
        return list(wh)
    if w not in wh:
        raise HTTPException(400, f"Warehouse must be ALL or one of {', '.join(wh)}.")
    return [w]


def _list_row(db: Session, list_id: int) -> dict:
    r = db.execute(text(
        """
        SELECT PN.IDPriceListName AS id, LTRIM(RTRIM(PN.cName)) AS name,
               LTRIM(RTRIM(ISNULL(PN.cDescription, ''))) AS description,
               (SELECT COUNT(*) FROM dbo.Client CL WHERE CL.iARPriceListNameID = PN.IDPriceListName
                  AND ISNULL(CL.On_Hold, 0) = 0) AS customers
        FROM dbo._etblPriceListName PN WHERE PN.IDPriceListName = :l
        """), {"l": list_id}).mappings().first()
    if not r:
        raise HTTPException(404, f"Price list {list_id} not found")
    return dict(r)


def _list_prices(db: Session, list_id: int) -> Dict[int, Dict[str, dict]]:
    """{stock_id: {"MAK": {incl, excl}, "POL": {...}}} for one price list
    (keyed by the pricing warehouses' keys)."""
    key_of = {wid: k for k, (wid, _code) in _wh(db).items()}
    out: Dict[int, Dict[str, dict]] = {}
    for r in db.execute(text(
        """
        SELECT P.iStockID, P.iWarehouseID, P.fInclPrice, P.fExclPrice FROM dbo._etblPriceListPrices P
        WHERE P.iPriceListNameID = :l AND P.iWarehouseID IN :whse
        """).bindparams(bindparam("whse", expanding=True)), {"l": list_id, "whse": list(key_of)}).mappings().all():
        w = key_of[int(r["iWarehouseID"])]
        out.setdefault(int(r["iStockID"]), {})[w] = {"incl": float(r["fInclPrice"] or 0),
                                                     "excl": float(r["fExclPrice"] or 0)}
    return out


def _last_applied(db: Session, list_id: int) -> Dict[int, dict]:
    rows = db.execute(text(
        f"""
        SELECT X.iStockID, X.idBatch, X.dEffectiveDate, X.dtAppliedAt, X.fNewPriceIncl
        FROM (
            SELECT C.iStockID, C.idBatch, B.dEffectiveDate, C.dtAppliedAt, C.fNewPriceIncl,
                   ROW_NUMBER() OVER (PARTITION BY C.iStockID
                                      ORDER BY B.dEffectiveDate DESC, C.dtAppliedAt DESC, C.idChange DESC) AS rn
            FROM {pl.T_CHANGE} C JOIN {pl.T_BATCH} B ON B.idBatch = C.idBatch
            WHERE C.iPriceListID = :l AND C.dtAppliedAt IS NOT NULL
        ) X WHERE X.rn = 1
        """), {"l": list_id}).mappings().all()
    return {int(r["iStockID"]): {"batch_id": int(r["idBatch"]), "effective_date": _day(r["dEffectiveDate"]),
                                 "applied_at": _iso(r["dtAppliedAt"]), "incl": float(r["fNewPriceIncl"])}
            for r in rows}


def _open_batches(db: Session, list_id: int) -> Dict[int, List[dict]]:
    out: Dict[int, List[dict]] = {}
    for o in pl.other_open_prices(db, 0, [list_id]):
        out.setdefault(o["stock_id"], []).append(o)
    return out


# ---------------------------------------------------------------------------
# Price list view
# ---------------------------------------------------------------------------

def price_list_view(db: Session, list_id: int) -> dict:
    head = _list_row(db, list_id)
    items = pl.load_catalog(db, [list_id])
    prices = _list_prices(db, list_id)
    opens = _open_batches(db, list_id)
    last = _last_applied(db, list_id)
    docs = proposals.for_list_prices(db, list_id)
    wh = _wh(db)
    keys = list(wh)
    out = []
    for it in items:
        p = prices.get(it["stock_id"], {})
        # "mak" / "pol" = the main pricing warehouse and the next one (the
        # names from when there were only those two).
        mak = p.get(keys[0])
        pol = p.get(keys[1]) if len(keys) > 1 else None
        problems = []
        for w in keys:
            row = p.get(w)
            if row and price_list_row_broken("Price List", row["excl"], row["incl"], it["tax_rate"]):
                problems.append({"kind": "BROKEN", "whse": wh[w][1]})
        if mak and any(p.get(w) and abs(mak["incl"] - p[w]["incl"]) > PRICE_EPS for w in keys[1:]):
            problems.append({"kind": "WHSE_DIFF"})
        out.append({
            "stock_id": it["stock_id"], "code": it["code"], "description": it["description"],
            "item_group": it["item_group"], "pack_size": it["pack_size"], "tax_rate": it["tax_rate"],
            "mak": mak, "pol": pol, "problems": problems,
            # Every pricing warehouse's price, main first (2026-12-10).
            "whse_prices": [{"whse": wh[w][1], "key": w, **p[w]} for w in keys if p.get(w)],
            "scheduled": opens.get(it["stock_id"], []),
            "last_change": last.get(it["stock_id"]),
            "prop_docs": docs.get(it["stock_id"], []),
        })
    return {**head, "items": out}


def create_change_draft(db: Session, username: str, list_id: int, stock_ids: List[int],
                        effective_date: date) -> int:
    """A draft batch for one price list with the ticked items at their
    current price (MAK, else POL; incl, unit), for the user to type over."""
    head = _list_row(db, list_id)
    want = {int(s) for s in stock_ids}
    if not want:
        raise HTTPException(400, "Tick at least one item.")
    items = [i for i in pl.load_catalog(db, [list_id]) if i["stock_id"] in want]
    changes = []
    for it in items:
        p = it["prices"].get(str(list_id)) or {}
        if p.get("incl"):
            changes.append({"price_list_id": list_id, "stock_id": it["stock_id"], "entered_as": "U",
                            "entered_price": p["incl"], "incl_excl": "I"})
    if not changes:
        raise HTTPException(400, "None of the ticked items has a price on this list to change.")
    desc = f"{head['name']}: {len(changes)} item{'s' if len(changes) != 1 else ''}"
    bid = pl.create_batch(db, username, desc, effective_date, [list_id])
    pl.save_batch(db, bid, username, desc, effective_date, [list_id], None, changes)
    return bid


# ---------------------------------------------------------------------------
# Customer price check
# ---------------------------------------------------------------------------

def _customer(db: Session, account: str) -> dict:
    cl = db.execute(text(
        """
        SELECT CL.DCLink, LTRIM(RTRIM(CL.Account)) AS account, CL.Name, CL.iARPriceListNameID AS list_id,
               LTRIM(RTRIM(PN.cName)) AS list_name, LTRIM(RTRIM(GRP.Code)) AS grp
        FROM dbo.Client CL
        LEFT JOIN dbo._etblPriceListName PN ON PN.IDPriceListName = CL.iARPriceListNameID
        LEFT JOIN dbo.Cliclass GRP ON GRP.IdCliClass = CL.iClassID
        WHERE CL.Account = :a
        """), {"a": (account or "").strip()}).mappings().first()
    if not cl:
        raise HTTPException(404, f"Customer {account} not found")
    return dict(cl)


def _head(cl: dict) -> dict:
    return {"account": cl["account"], "customer": cl["Name"] or "", "group": cl["grp"],
            "price_list_id": int(cl["list_id"]) if cl["list_id"] else None, "price_list": cl["list_name"]}


def customer_items(db: Session, account: str) -> dict:
    """The items on a customer's price list (the enquiry's item picker)."""
    cl = _customer(db, account)
    items = pl.load_catalog(db, [int(cl["list_id"])]) if cl["list_id"] else []
    return {**_head(cl), "items": [{"stock_id": i["stock_id"], "code": i["code"], "description": i["description"],
                                    "item_group": i["item_group"]} for i in items]}


def price_check(db: Session, account: str, stock_codes: Optional[List[str]], on_date: date,
                whse: str = "ALL") -> dict:
    """One row per thing that could set each item's price, and which is charged.

    status: CHARGED (what an order for that delivery date gets), NOT_USED
    (a higher-priority price wins), LATER (a scheduled price from a later
    date), WAITING (in a draft / waiting for approval), NO_PRICE (no row in
    that warehouse: the order needs a price typed in)."""
    cl = _customer(db, account)
    keys = _whse_keys(db, whse)
    WHSE = _wh(db)
    list_id = int(cl["list_id"]) if cl["list_id"] else None
    catalog = pl.load_catalog(db, [list_id]) if list_id else []
    codes = {c.strip() for c in (stock_codes or []) if c and c.strip()}
    items = [i for i in catalog if not codes or i["code"] in codes]
    missing = codes - {i["code"] for i in items}
    if missing:   # asked for an item that isn't in the batch catalog
        rows = db.execute(text(
            "SELECT StockLink FROM dbo.StkItem WHERE LTRIM(RTRIM(Code)) IN :c"
        ).bindparams(bindparam("c", expanding=True)), {"c": sorted(missing)}).all()
        items += pl._items_by_id(db, [int(r[0]) for r in rows])
    if not items:
        return {**_head(cl), "date": on_date.isoformat(), "items": []}
    sids = [i["stock_id"] for i in items]

    winners = {w: resolve_customer_prices(db, cl["account"], [i["code"] for i in items], on_date, WHSE[w][1])
               for w in keys}
    deals: Dict[int, List[dict]] = {}
    for d in db.execute(text(
        """
        SELECT AD.iStockID, AD.DealType, AD.iVDID, AD.iVDLnID, AD.dEffDate, AD.dExpDate,
               AD.fPriceDiscIncl, AD.fPriceDiscExcl
        FROM [SOAssistant].dbo._vw_SOActiveDeals AD
        WHERE AD.DCLink = :dc AND AD.iStockID IN :sids AND AD.dEffDate <= :d AND AD.dExpDate >= :d
        ORDER BY CASE AD.DealType WHEN 'Customer Deal' THEN 1 ELSE 2 END, AD.dEffDate DESC, AD.iVDLnID DESC
        """).bindparams(bindparam("sids", expanding=True)),
            {"dc": cl["DCLink"], "sids": sids, "d": on_date}).mappings().all():
        deals.setdefault(int(d["iStockID"]), []).append(d)
    prices = _list_prices(db, list_id) if list_id else {}
    opens = _open_batches(db, list_id) if list_id else {}
    sched_excl: Dict[tuple, float] = {}
    if opens:
        ids = sorted({o["batch_id"] for lst in opens.values() for o in lst})
        for r in db.execute(text(
            f"SELECT idBatch, iStockID, fNewPriceExcl FROM {pl.T_CHANGE} WHERE iPriceListID = :l AND idBatch IN :b"
        ).bindparams(bindparam("b", expanding=True)), {"l": list_id, "b": ids}).all():
            sched_excl[(int(r[0]), int(r[1]))] = float(r[2])

    out = []
    day = on_date.isoformat()
    for it in items:
        sid, code = it["stock_id"], it["code"]
        won = {w: winners[w].get(code) for w in keys}
        rows: List[dict] = []
        item_deals = deals.get(sid, [])
        top_deal = item_deals[0] if item_deals else None
        deal_won_in = [w for w in keys if won[w] and won[w].source in ("Customer Deal", "Group Deal")]
        for d in item_deals:
            charged = d is top_deal and bool(deal_won_in)
            rows.append({
                "kind": "CUSTOMER_DEAL" if d["DealType"] == "Customer Deal" else "GROUP_DEAL",
                "whse": None, "incl": float(d["fPriceDiscIncl"]), "excl": float(d["fPriceDiscExcl"]),
                "from": _day(d["dEffDate"]), "to": _day(d["dExpDate"]),
                "status": "CHARGED" if charged else "NOT_USED",
                "note": None if charged else (
                    "Another deal wins" if top_deal is not d else "No list row in warehouse"),
                "contract_id": int(d["iVDID"]), "line_id": int(d["iVDLnID"]), "batch_id": None,
            })
        p = prices.get(sid, {})
        for w in keys:
            row = p.get(w)
            wn = won[w]
            if not row:
                rows.append({"kind": "PRICE_LIST", "whse": WHSE[w][1], "incl": None, "excl": None,
                             "from": None, "to": None, "status": "NO_PRICE",
                             "note": "Not on the price list",
                             "contract_id": None, "line_id": None, "batch_id": None})
                continue
            # Say exactly why (2026-12-10: a 0.00 row was shown as "A deal wins"
            # with no deal — the resolver returns nothing for a 0 price).
            if wn and wn.source in ("Customer Deal", "Group Deal"):
                status, note = "NOT_USED", "A deal wins"
            elif wn and wn.scheduled_change_id:
                status, note = "NOT_USED", "A scheduled price wins"
            elif wn and wn.source == "Price List":
                status, note = "CHARGED", None
            elif row["incl"] <= 0:
                status, note = "NO_PRICE", "0,00 on the list"
            else:
                status, note = "NO_PRICE", "Not priced here"
            broken = row["incl"] > 0 and price_list_row_broken("Price List", row["excl"], row["incl"], it["tax_rate"])
            incl, excl, batch = row["incl"], row["excl"], None
            if status == "CHARGED" and wn.evo_ahead_batch_id:
                # Evolution already has a later batch's price (written on its
                # "Update Evolution on" day): this delivery gets the one before.
                incl, excl, batch = wn.incl_price, wn.excl_price, int(wn.evo_ahead_batch_id)
                note = f"Old price: Evolution has the new one from {wn.evo_ahead_from:%d %b}"
                broken = False
            rows.append({"kind": "PRICE_LIST", "whse": WHSE[w][1], "incl": incl, "excl": excl,
                         "from": None, "to": _day(wn.evo_ahead_from - timedelta(days=1)) if batch else None,
                         "status": status,
                         "note": "Incl / excl don't match" if broken and not note else note,
                         "broken": broken, "contract_id": None, "line_id": None, "batch_id": batch})
        for o in opens.get(sid, []):
            sched_won = any(won[w] and won[w].scheduled_change_id and o["status"] == "SCHEDULED"
                            and o["effective_date"] <= day for w in keys)
            if o["status"] != "SCHEDULED":
                status = "WAITING"
            elif o["effective_date"] > day:
                status = "LATER"
            else:
                status = "CHARGED" if sched_won and not deal_won_in else "NOT_USED"
            rows.append({
                "kind": "SCHEDULED", "whse": None, "incl": o["new_incl"],
                "excl": sched_excl.get((o["batch_id"], sid)), "from": o["effective_date"], "to": None,
                "status": status, "batch_status": o["status"],
                "note": {"WAITING": "Draft" if o["status"] == "DRAFT" else "Waiting for approval",
                         "LATER": "Starts after delivery",
                         "NOT_USED": "A deal wins",
                         "CHARGED": "Not in Evolution yet"}[status],
                "contract_id": None, "line_id": None, "batch_id": o["batch_id"],
            })
        # Charged first, then deals, price list, scheduled.
        order = {"CHARGED": 0, "NOT_USED": 1, "LATER": 2, "WAITING": 3, "NO_PRICE": 4}
        rows.sort(key=lambda r: order[r["status"]])
        out.append({"stock_id": sid, "code": code, "description": it["description"],
                    "item_group": it.get("item_group") or "",
                    "pack_size": it["pack_size"], "tax_rate": it["tax_rate"], "rows": rows})
    return {**_head(cl), "date": day, "items": out}


# ---------------------------------------------------------------------------
# Item prices: one item (or a category) on every price list (2026-12-12, 2e)
# ---------------------------------------------------------------------------

MAX_ITEM_PRICES = 150     # the biggest category (Yoghurt) is ~70 items


def pricing_items(db: Session) -> List[dict]:
    """Every item the module prices (the By Item picker)."""
    from services import deals as dl
    return [{"stock_id": i["stock_id"], "code": i["code"], "description": i["description"],
             "item_group": i["item_group"]} for i in dl._items(db)]


def item_prices(db: Session, codes: Optional[List[str]], group: Optional[str], on_date: date) -> dict:
    """For each item (picked by code, or every item of a category): its price
    on every price list in 01.HOF_MAK / 01.HOF_POL with the list's customer
    count, the lists it isn't priced on, prices waiting to reach Evolution,
    and the deals running on `on_date` (with how many customers each covers).
    Read-only; on a click."""
    from services import deals as dl
    want = {c.strip() for c in (codes or []) if c and c.strip()}
    grp = (group or "").strip()
    if not want and not grp:
        raise HTTPException(400, "Pick an item or a category.")
    items = [i for i in dl._items(db) if i["code"] in want or (grp and i["item_group"] == grp)]
    if len(items) > MAX_ITEM_PRICES:
        raise HTTPException(400, f"{len(items)} items: pick at most {MAX_ITEM_PRICES} (one category or a few items).")
    day = on_date.isoformat()
    if not items:
        return {"date": day, "items": []}
    sids = [i["stock_id"] for i in items]
    lists = {int(l["id"]): l for l in pl.list_price_lists(db)}

    # Price rows (a list can hold duplicate rows: the first priced one counts).
    WHSE = _wh(db)
    key_of = {wid: k for k, (wid, _code) in WHSE.items()}
    prices: Dict[int, Dict[int, Dict[str, dict]]] = {}
    for r in db.execute(text(
        """
        SELECT P.iStockID, P.iPriceListNameID, P.iWarehouseID, P.fInclPrice, P.fExclPrice
        FROM dbo._etblPriceListPrices P
        WHERE P.iStockID IN :sids AND P.iWarehouseID IN :whse
        """).bindparams(bindparam("sids", expanding=True), bindparam("whse", expanding=True)),
            {"sids": sids, "whse": list(key_of)}).mappings().all():
        w = key_of.get(int(r["iWarehouseID"]))
        if w is None:
            continue
        slot = prices.setdefault(int(r["iStockID"]), {}).setdefault(int(r["iPriceListNameID"]), {})
        incl, excl = float(r["fInclPrice"] or 0), float(r["fExclPrice"] or 0)
        if w not in slot or (slot[w]["incl"] <= 0 < incl):
            slot[w] = {"whse": WHSE[w][1], "key": w, "incl": incl, "excl": excl}

    sched: Dict[int, Dict[int, List[dict]]] = {}
    for r in db.execute(text(
        f"""
        SELECT C.iStockID, C.iPriceListID, C.fNewPriceIncl, C.fNewPriceExcl, B.idBatch, B.cStatus, B.dEffectiveDate
        FROM {pl.T_CHANGE} C JOIN {pl.T_BATCH} B ON B.idBatch = C.idBatch
        WHERE C.iStockID IN :sids AND C.dtAppliedAt IS NULL AND B.cStatus IN ('DRAFT', 'SUBMITTED', 'SCHEDULED')
        ORDER BY B.dEffectiveDate, B.idBatch
        """).bindparams(bindparam("sids", expanding=True)), {"sids": sids}).mappings().all():
        sched.setdefault(int(r["iStockID"]), {}).setdefault(int(r["iPriceListID"]), []).append({
            "batch_id": int(r["idBatch"]), "status": r["cStatus"], "effective_date": _day(r["dEffectiveDate"]),
            "new_incl": float(r["fNewPriceIncl"]), "new_excl": float(r["fNewPriceExcl"])})

    deals: Dict[int, List[dict]] = {}
    for d in db.execute(text(
        """
        SELECT AD.iStockID, AD.DealType, AD.iVDID, AD.iVDLnID, AD.dEffDate, AD.dExpDate,
               AD.fPriceDiscIncl, AD.fPriceDiscExcl,
               MIN(AD.Account) AS Account, MIN(AD.CustGroup) AS CustGroup, COUNT(DISTINCT AD.DCLink) AS Customers
        FROM [SOAssistant].dbo._vw_SOActiveDeals AD
        WHERE AD.iStockID IN :sids AND AD.dEffDate <= :d AND AD.dExpDate >= :d
        GROUP BY AD.iStockID, AD.DealType, AD.iVDID, AD.iVDLnID, AD.dEffDate, AD.dExpDate,
                 AD.fPriceDiscIncl, AD.fPriceDiscExcl
        ORDER BY AD.iStockID, AD.DealType, AD.dEffDate DESC
        """).bindparams(bindparam("sids", expanding=True)), {"sids": sids, "d": on_date}).mappings().all():
        group_deal = d["DealType"] != "Customer Deal"
        deals.setdefault(int(d["iStockID"]), []).append({
            "kind": "GROUP_DEAL" if group_deal else "CUSTOMER_DEAL",
            "contract_id": int(d["iVDID"]), "line_id": int(d["iVDLnID"]),
            "target": (d["CustGroup"] if group_deal else d["Account"]) or "",
            "customers": int(d["Customers"] or 0),
            "from": _day(d["dEffDate"]), "to": _day(d["dExpDate"]),
            "incl": float(d["fPriceDiscIncl"]), "excl": float(d["fPriceDiscExcl"])})

    out = []
    for it in sorted(items, key=lambda i: (i["item_group"] or "", i["code"])):
        sid = it["stock_id"]
        mine, waiting = prices.get(sid, {}), sched.get(sid, {})
        on_lists, not_priced = [], []
        for lid, l in sorted(lists.items(), key=lambda kv: kv[1]["name"].lower()):
            wp = [p for p in (mine.get(lid, {}).get(k) for k in WHSE) if p and p["incl"] > 0]
            if wp or waiting.get(lid):
                on_lists.append({"list_id": lid, "name": l["name"], "customers": int(l["customers"] or 0),
                                 "whse_prices": wp, "scheduled": waiting.get(lid, [])})
            elif l["customers"]:
                not_priced.append({"list_id": lid, "name": l["name"], "customers": int(l["customers"])})
        out.append({"stock_id": sid, "code": it["code"], "description": it["description"],
                    "item_group": it["item_group"], "pack_size": it["pack_size"], "tax_rate": it["tax_rate"],
                    "lists": on_lists, "not_priced": not_priced, "deals": deals.get(sid, [])})
    return {"date": day, "items": out}
