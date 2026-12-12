"""Phase 3 (2026-12-12): the pricing-warehouse setting and "difference is
intended" exceptions. With today's setting (01.HOF_MAK main + 01.HOF_POL)
everything must behave exactly as before. DB-free."""
import random
from datetime import datetime

import pytest
from fastapi import HTTPException

from services import price_alerts as pa
from services import price_enquiry as pe
from services import price_lists as pl
from services import pricing_whse as pw
from services.pricing_whse import Whse

MAK, POL, ROS = Whse(49, "01.HOF_MAK", True), Whse(48, "01.HOF_POL", False), Whse(92, "01.HOF_ROS", False)


# -- the setting -------------------------------------------------------------

class _Res:
    def __init__(self, rows=(), scalar=None):
        self.rows, self._scalar = list(rows), scalar

    def mappings(self):
        return self

    def all(self):
        return self.rows

    def scalar(self):
        return self._scalar


class _SettingDb:
    def __init__(self, exists=True, rows=(), fail=False):
        self.exists, self.rows, self.fail = exists, rows, fail

    def execute(self, stmt, params=None):
        if self.fail:
            raise RuntimeError("boom")
        if "OBJECT_ID" in str(stmt):
            return _Res(scalar=123 if self.exists else None)
        return _Res(self.rows)


def _r(wid, code, role):
    return {"iWhseID": wid, "code": code, "cRole": role}


def test_default_is_mak_main_and_pol():
    assert pw.DEFAULT == (MAK, POL) and pw.valid(pw.DEFAULT)
    assert [w.key for w in pw.DEFAULT] == ["MAK", "POL"]


@pytest.mark.parametrize("db", [
    _SettingDb(exists=False),                                              # not rolled out yet
    _SettingDb(rows=[]),                                                   # empty
    _SettingDb(rows=[_r(49, "01.HOF_MAK", "MAIN"), _r(48, "01.HOF_POL", "MAIN")]),   # two mains
    _SettingDb(rows=[_r(48, "01.HOF_POL", "PRICING")]),                    # no main
    _SettingDb(fail=True),                                                 # any error
])
def test_anything_wrong_falls_back_to_the_default(db):
    assert pw._load(db) == pw.DEFAULT


def test_the_table_is_read_main_first():
    db = _SettingDb(rows=[_r(49, "01.HOF_MAK", "MAIN"), _r(48, "01.HOF_POL", "PRICING"), _r(92, "01.HOF_ROS", "PRICING")])
    assert pw._load(db) == (MAK, POL, ROS)


def test_the_setting_is_cached(monkeypatch):
    monkeypatch.undo()                       # the real warehouses(), not conftest's default
    pw.clear_cache()
    calls = []
    db = _SettingDb(rows=[_r(49, "01.HOF_MAK", "MAIN"), _r(92, "01.HOF_ROS", "PRICING")])
    real = db.execute
    db.execute = lambda s, p=None: calls.append(1) or real(s, p)
    assert pw.warehouses(db) == (MAK, ROS)
    assert pw.warehouses(db) == (MAK, ROS)
    assert len(calls) == 2                   # existence + rows, once
    pw.clear_cache()


# -- load_catalog: identical with today's setting ----------------------------

def _old_fold(rows):
    """The load_catalog loop as it was before 2026-12-12 (the reference)."""
    items = {}
    for r in rows:
        it = items.setdefault(int(r["stock_id"]), {
            "stock_id": int(r["stock_id"]), "code": r["code"], "description": r["description"],
            "item_group": r["item_group"], "pack_size": float(r["pack_size"] or 1),
            "tax_rate": float(r["tax_rate"] or 0), "prices": {}, "cost_mak": None, "cost_pol": None})
        cost = float(r["avg_cost"]) if r["avg_cost"] and float(r["avg_cost"]) > 0 else None
        it["cost_mak" if int(r["whse_id"]) == 49 else "cost_pol"] = cost
        p = it["prices"].setdefault(str(int(r["price_list_id"])), {"has_row": True, "incl": None, "excl": None,
                                                                    "pol_incl": None})
        if int(r["whse_id"]) == 49:
            p["incl"], p["excl"] = float(r["incl"] or 0), float(r["excl"] or 0)
        else:
            p["pol_incl"] = float(r["incl"] or 0)
    for it in items.values():
        for p in it["prices"].values():
            if p["incl"] is None and p["pol_incl"] is not None:
                p["incl"] = p["pol_incl"]
    return sorted(items.values(), key=lambda i: i["code"])


class _CatalogDb:
    def __init__(self, rows):
        self.rows, self.params = rows, None

    def execute(self, stmt, params=None):
        self.params = params
        return _Res(self.rows)


def _random_rows(rnd, whses=(49, 48)):
    rows = []
    for sid in range(1, rnd.randint(2, 8)):
        cost = {w: rnd.choice([None, 0, round(rnd.uniform(1, 20), 4)]) for w in whses}
        for lid in rnd.sample([1, 2, 3], rnd.randint(1, 3)):
            for w in rnd.sample(list(whses), rnd.randint(1, len(whses))):
                for _ in range(rnd.choice([1, 1, 1, 2])):          # duplicate rows sometimes
                    incl = rnd.choice([0, round(rnd.uniform(1, 50), 5)])
                    rows.append({"stock_id": sid, "code": f"{sid:03d}", "description": f"Item {sid}",
                                 "item_group": "Milk", "pack_size": 6, "tax_rate": 15, "price_list_id": lid,
                                 "whse_id": w, "incl": incl, "excl": round(incl / 1.15, 5), "avg_cost": cost[w]})
    rnd.shuffle(rows)
    return rows


def test_catalog_identical_to_before_with_todays_setting():
    rnd = random.Random(20261212)
    for _ in range(3000):
        rows = _random_rows(rnd)
        db = _CatalogDb(rows)
        assert pl.load_catalog(db, [1, 2, 3]) == _old_fold(rows)
        assert db.params["whse"] == [49, 48]


def test_catalog_with_a_third_warehouse(pricing_whses):
    pricing_whses((MAK, POL, ROS))
    base = {"code": "001", "description": "x", "item_group": "Milk", "pack_size": 6, "tax_rate": 15,
            "price_list_id": 1, "stock_id": 1}
    rows = [{**base, "whse_id": 92, "incl": 9.0, "excl": 7.8, "avg_cost": 3},
            {**base, "whse_id": 48, "incl": 8.0, "excl": 6.9, "avg_cost": 2}]
    db = _CatalogDb(rows)
    it = pl.load_catalog(db, [1])[0]
    assert db.params["whse"] == [49, 48, 92]
    # No main-warehouse row: the NEXT warehouse in the setting (POL), not ROS.
    assert it["prices"]["1"]["pol_incl"] == 8.0 and it["prices"]["1"]["incl"] == 8.0
    assert it["cost_pol"] == 2.0 and it["cost_mak"] is None


# -- Price Enquiry follows the setting ---------------------------------------

def test_enquiry_keys_follow_the_setting(pricing_whses):
    assert pe._whse_keys(None, "ALL") == ["MAK", "POL"]
    pricing_whses((MAK, POL, ROS))
    assert pe._whse_keys(None, "all") == ["MAK", "POL", "ROS"]
    assert pe._whse_keys(None, "ros") == ["ROS"]
    with pytest.raises(HTTPException):
        pe._whse_keys(None, "NEL")


# -- warehouse differences + "intended" ---------------------------------------

def _diff_row(**kw):
    r = {"price_list_id": 10, "price_list": "Shoprite", "stock_id": 1, "stock_code": "020",
         "description": "Nectar", "item_group": "Nectar", "pack_size": 6,
         "mak_incl": 26.39, "mak_lo": 26.39, "mak_hi": 26.39, "other_whse_id": 48,
         "pol_incl": 26.99, "pol_lo": 26.99, "pol_hi": 26.99, "PendingBatch": None}
    r.update(kw)
    return r


class _AlertDb:
    def __init__(self, diffs, exceptions=(), table=True):
        self.diffs, self.exceptions, self.table = list(diffs), list(exceptions), table
        self.sql, self.committed = [], False

    def execute(self, stmt, params=None):
        s = str(stmt)
        self.sql.append((s, params))
        if "OBJECT_ID" in s:
            return _Res(scalar=1 if self.table else None)
        if "FROM [SOAssistant].dbo._tb_SOPriceWhseException WHERE bActive" in s:
            return _Res(self.exceptions)
        if "_etblPriceListPrices" in s:
            return _Res(self.diffs)

        class _N(_Res):
            rowcount = 1
        return _N()

    def commit(self):
        self.committed = True


def _ex(**kw):
    e = {"idException": 5, "iPriceListID": 10, "iStockID": 1, "cStockCode": "020", "iMainWhseID": 49,
         "iOtherWhseID": 48, "fMainIncl": 26.39, "fOtherIncl": 26.99, "fMainAlso": None, "fOtherAlso": None,
         "cReason": "POL delivery cost", "cBy": "Albert", "dtAt": datetime(2026, 12, 12, 9, 0), "bActive": 1}
    e.update(kw)
    return e


def test_differences_as_before_with_the_warehouse_codes():
    db = _AlertDb([_diff_row()], table=False)
    [r] = pa.warehouse_differences(db)
    assert (r["mak_incl"], r["pol_incl"], r["difference"]) == (26.39, 26.99, 0.6)
    assert (r["main_whse"], r["other_whse"], r["other_whse_id"]) == ("01.HOF_MAK", "01.HOF_POL", 48)
    params = [p for s, p in db.sql if "_etblPriceListPrices" in s][0]
    assert params["mak"] == 49 and params["others"] == [48] and params["whse"] == [49, 48]


def test_intended_difference_is_quiet_while_the_prices_are_the_same():
    db = _AlertDb([_diff_row()], [_ex()])
    assert pa.warehouse_differences(db) == []
    [r] = pa.warehouse_differences(db, include_intended=True)
    assert r["intended"]["reason"] == "POL delivery cost" and r["intended"]["by"] == "Albert"


def test_the_alert_comes_back_when_either_price_changes():
    for changed in (_diff_row(pol_incl=27.49, pol_lo=27.49, pol_hi=27.49),
                    _diff_row(mak_incl=25.99, mak_lo=25.99, mak_hi=25.99),
                    _diff_row(pol_lo=26.50)):                                # a duplicate row appeared
        [r] = pa.warehouse_differences(_AlertDb([changed], [_ex()]))
        assert r["intended"] is None


def test_an_exception_for_another_warehouse_doesnt_hide_this_one():
    assert len(pa.warehouse_differences(_AlertDb([_diff_row()], [_ex(iOtherWhseID=92)]))) == 1


def test_mark_intended_needs_a_reason_and_saves_the_prices():
    with pytest.raises(HTTPException):
        pa.mark_intended(_AlertDb([_diff_row()]), "Albert", [{"price_list_id": 10, "stock_id": 1}], "  ")
    db = _AlertDb([_diff_row()])
    assert pa.mark_intended(db, "Albert", [{"price_list_id": 10, "stock_id": 1}], "POL costs more") == 1
    ins = [p for s, p in db.sql if s.strip().startswith("INSERT INTO [SOAssistant].dbo._tb_SOPriceWhseException")][0]
    assert (ins["l"], ins["s"], ins["m"], ins["o"], ins["mi"], ins["oi"], ins["why"]) == \
        (10, 1, 49, 48, 26.39, 26.99, "POL costs more")
    closes = [s for s, _ in db.sql if "SET bActive = 0" in s]
    assert closes and db.committed                     # an older one for the row is closed first


def test_mark_intended_refuses_rows_that_no_longer_differ():
    with pytest.raises(HTTPException):
        pa.mark_intended(_AlertDb([]), "Albert", [{"price_list_id": 10, "stock_id": 1}], "why")


def test_list_intended_says_quiet_or_changed(monkeypatch):
    monkeypatch.setattr(pl, "_price_list_names", lambda db, ids: {10: "Shoprite"})
    [quiet] = pa.list_intended(_AlertDb([_diff_row()], [_ex()]))
    assert quiet["state"] == "QUIET" and quiet["other_whse"] == "01.HOF_POL"
    [changed] = pa.list_intended(_AlertDb([_diff_row(pol_incl=30, pol_lo=30, pol_hi=30)], [_ex()]))
    assert changed["state"] == "CHANGED" and changed["now_other_incl"] == 30
    [same] = pa.list_intended(_AlertDb([], [_ex()]))
    assert same["state"] == "SAME_NOW"


def test_fix_batch_text_unchanged_with_todays_setting():
    assert " and ".join(pw.codes(None)) == "01.HOF_MAK and 01.HOF_POL"
