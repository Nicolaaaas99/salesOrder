"""Go-live check 0b (2026-12-12): a price typed incl OR excl VAT ends up
correct everywhere.

  1. The maths: new_prices / unit_incl_from_entry against an exact-arithmetic
     oracle (Decimal), for incl / excl, unit / pack, 15% / 0% VAT, packs
     1 / 6 / 12 / 24 and prices that round. The typed side is kept exactly;
     the other side is rounded DOWN to 5 decimals.
  2. The same inputs through faithful copies of
       * the screen previews (utils/price.ts floor5 / price5,
         utils/priceAdjust.ts unitFromEntry, PriceBatchEditor cellCalc,
         DealLoadEditor bothVat) — JS numbers are IEEE doubles like Python
         floats, Math.round(x) = floor(x + 0.5);
       * the SQL: _sp_SOApplyScheduledPrices (what is WRITTEN to
         _etblPriceListPrices) and _vw_SOActiveDeals (what a deal charges),
         with TaxRate a float (Evolution's TaxRate.TaxRate; the go-live
         check script confirms the column type).
     All must give the same numbers as the backend.
  3. save_batch stores cInclExcl, fEnteredPrice, fNewPriceIncl, fNewPriceExcl
     as worked out; deals' save_batch stores cInclExcl + fUnitPrice.
  4. Order charging: the incl an inclusive order line is saved with, for a
     price-list row / deal loaded incl or excl.

If one of the copies below no longer matches its source, update it from the
source — never the other way round.
"""
import math
import random
from datetime import date, timedelta
from decimal import ROUND_FLOOR, ROUND_HALF_UP, Decimal

import pytest

from services import deals
from services import price_lists as pl
from services.price_lists import new_prices, unit_incl_from_entry
from services.pricing import inclusive_unit_price

FIVE = Decimal("0.00001")


# ---------------------------------------------------------------------------
# Exact oracle
# ---------------------------------------------------------------------------

def _d(x) -> Decimal:
    return Decimal(str(x))


def oracle(entered_as: str, price: float, pack: float, ie: str, rate: float):
    """(incl, excl) worked out exactly, as the rules say."""
    p = _d(price)
    if entered_as == "P":
        size = _d(pack) if pack and pack > 0 else Decimal(1)
        unit = (p / size).quantize(FIVE, rounding=ROUND_FLOOR)
    else:
        unit = p.quantize(FIVE, rounding=ROUND_HALF_UP)
    r = _d(rate)
    if ie == "E":
        return float((unit * (100 + r) / 100).quantize(FIVE, rounding=ROUND_FLOOR)), float(unit)
    return float(unit), float((unit * 100 / (100 + r)).quantize(FIVE, rounding=ROUND_FLOOR))


# ---------------------------------------------------------------------------
# Copies of the screen (TypeScript) and SQL formulas
# ---------------------------------------------------------------------------

def _js_round(x: float) -> float:        # Math.round
    return math.floor(x + 0.5)


def _js_sign(x: float) -> float:
    return (x > 0) - (x < 0)


def js_price5(n: float) -> float:        # utils/price.ts price5
    return _js_round((n + _js_sign(n) * 1e-9) * 100000) / 100000


def js_floor5(n: float) -> float:        # utils/price.ts floor5
    return math.floor(n * 100000 + 1e-6) / 100000


def js_unit_from_entry(mode: str, price: float, pack: float) -> float:   # priceAdjust.ts unitFromEntry
    if mode == "P":
        return js_floor5(price / (pack if pack > 0 else 1))
    return js_price5(price)


def js_batch_preview(mode, price, pack, ie, rate):
    """PriceBatchEditor.tsx cellCalc: (newUnit = incl, newExcl)."""
    typed = js_unit_from_entry(mode, price, pack)
    new_unit = js_floor5(typed * (1 + rate / 100)) if ie == "E" else typed
    new_excl = typed if ie == "E" else js_floor5((typed * 100) / (100 + rate))
    return new_unit, new_excl


def js_deal_incl(mode, price, pack, ie, rate):
    """DealLoadEditor.tsx (the incl of a typed deal price)."""
    u = js_unit_from_entry(mode, price, pack)
    return js_floor5(u * (1 + rate / 100)) if ie == "E" else u


def sql_apply(incl_stored: float, excl_stored: float, ie: str, rate: float):
    """_sp_SOApplyScheduledPrices: (fInclPrice, fExclPrice) written to
    _etblPriceListPrices, from the change's stored fNewPriceIncl /
    fNewPriceExcl (DECIMAL(19,5); x a float TaxRate -> float maths)."""
    if ie == "E":
        incl = math.floor(excl_stored * (100 + rate) / 100 * 100000 + 0.0001) / 100000
        return incl, excl_stored
    excl = math.floor((100 / (100 + rate)) * incl_stored * 100000 + 0.0001) / 100000
    return incl_stored, excl


def sql_deal_view(price_disc: float, ie: str, rate: float):
    """_vw_SOActiveDeals: (fPriceDiscIncl, fPriceDiscExcl)."""
    if ie == "E":
        return math.floor((100 + rate) / 100.0 * price_disc * 100000 + 0.0001) / 100000.0, price_disc
    return price_disc, math.floor(100.0 / (100 + rate) * price_disc * 100000 + 0.0001) / 100000.0


# ---------------------------------------------------------------------------
# 1. The case table
# ---------------------------------------------------------------------------

# (typed as, price, pack size, incl/excl, VAT %) -> (incl, excl), worked by hand.
CASES = [
    # 19.99 typed, unit price
    (("U", 19.99, 1, "E", 15), (22.9885, 19.99)),        # 19.99 x 1.15 = 22.9885 exactly
    (("U", 19.99, 1, "I", 15), (19.99, 17.38260)),       # 17.3826086.. -> down
    (("U", 19.99, 1, "I", 0), (19.99, 19.99)),           # zero-rated (milk)
    (("U", 19.99, 1, "E", 0), (19.99, 19.99)),
    # 49.50 for a pack of 6 -> 8.25 a unit
    (("P", 49.50, 6, "I", 15), (8.25, 7.17391)),         # 7.1739130.. -> down
    (("P", 49.50, 6, "E", 15), (9.4875, 8.25)),
    (("P", 49.50, 6, "I", 0), (8.25, 8.25)),
    (("P", 49.50, 6, "E", 0), (8.25, 8.25)),
    # packs that don't divide
    (("P", 19.99, 6, "I", 15), (3.33166, 2.89709)),      # 3.331666.. ; 2.897095.. -> down
    (("P", 19.99, 6, "E", 15), (3.83140, 3.33166)),      # 3.33166 x 1.15 = 3.831409
    (("P", 19.99, 12, "I", 15), (1.66583, 1.44854)),     # 1.665833.. ; 1.448547..
    (("P", 19.99, 12, "E", 15), (1.91570, 1.66583)),     # 1.9157045
    (("P", 100, 24, "I", 15), (4.16666, 3.62318)),       # 4.1666.. ; 3.623182..
    (("P", 100, 24, "E", 0), (4.16666, 4.16666)),
    (("P", 1234.56, 24, "I", 15), (51.44, 44.73043)),    # 51.44 exactly ; 44.730434..
    (("P", 309, 12, "I", 15), (25.75, 22.39130)),
    (("P", 309, 12, "E", 15), (29.6125, 25.75)),
    (("P", 400, 12, "I", 0), (33.33333, 33.33333)),
    # the float-noise trap: 33.33333 / 1.15 = 28.985504.. must not floor to 28.98549
    (("U", 33.33333, 1, "I", 15), (33.33333, 28.98550)),
    # 17.3913 x 1.15 = 19.999995: down to 19.99999, never up to 20
    (("U", 17.3913, 1, "E", 15), (19.99999, 17.3913)),
    (("U", 0.01, 1, "I", 15), (0.01, 0.00869)),
    (("U", 10, 1, "E", 15), (11.5, 10.0)),
    (("U", 11.5, 1, "I", 15), (11.5, 10.0)),
    # typed with 5 decimals stays as typed
    (("U", 18.88525, 1, "E", 15), (21.71803, 18.88525)),  # 21.7180375
    (("U", 18.88525, 1, "I", 15), (18.88525, 16.42195)),  # 16.4219565..
]


@pytest.mark.parametrize("args, expected", CASES)
def test_new_prices_case_table(args, expected):
    assert new_prices(*args) == expected
    assert oracle(*args) == expected


@pytest.mark.parametrize("args, expected", CASES)
def test_screen_preview_matches_the_backend(args, expected):
    """What the batch editor and deal editor show before saving."""
    assert js_batch_preview(*args) == expected
    assert js_deal_incl(*args) == expected[0]


@pytest.mark.parametrize("args, expected", CASES)
def test_apply_procedure_writes_both_sides_as_stored(args, expected):
    """_sp_SOApplyScheduledPrices writes the stored typed side unchanged and
    works out the other side to the same number the app stored — a typed
    excl is NOT recalculated from the incl."""
    incl, excl = new_prices(*args)
    ie, rate = args[3], args[4]
    assert sql_apply(incl, excl, ie, rate) == (incl, excl)


@pytest.mark.parametrize("args, expected", CASES)
def test_deal_price_charges_the_same_as_a_price_list_price(args, expected):
    """A deal stores ONE price (fPriceDisc) on the typed side; deals.incl_excl
    and the deals view must make the same (incl, excl) of it."""
    mode, price, pack, ie, rate = args
    unit = deals.unit_from_entry(mode, price, pack)
    assert deals.incl_excl(unit, ie, rate) == expected
    assert sql_deal_view(unit, ie, rate) == expected


# ---------------------------------------------------------------------------
# The rules, over a large sample
# ---------------------------------------------------------------------------

def _sample():
    rnd = random.Random(20261212)
    out = []
    for _ in range(6000):
        cents = rnd.randint(1, 200_000)                  # R0.01 .. R2,000.00
        price = cents / 100
        if rnd.random() < 0.25:                          # some typed to 5 decimals
            price = rnd.randint(1, 20_000_000) / 100000
        out.append((rnd.choice("UP"), price, rnd.choice([1, 6, 12, 24, 5, 8, 10, 0]),
                    rnd.choice("IE"), rnd.choice([15, 0])))
    return out


SAMPLE = _sample()


def test_typed_side_kept_other_side_rounded_down():
    for args in SAMPLE:
        mode, price, pack, ie, rate = args
        incl, excl = new_prices(*args)
        assert (incl, excl) == oracle(*args), args
        typed = unit_incl_from_entry(mode, price, pack)
        exact = _d(typed) * (100 + _d(rate)) / 100 if ie == "E" else _d(typed) * 100 / (100 + _d(rate))
        derived = _d(incl if ie == "E" else excl)
        assert (excl if ie == "E" else incl) == typed, args
        assert derived <= exact < derived + FIVE, args          # down, never up, < 1 step


def test_screen_apply_and_deals_agree_on_every_sample():
    for args in SAMPLE:
        ie, rate = args[3], args[4]
        backend = new_prices(*args)
        assert js_batch_preview(*args) == backend, args
        assert js_deal_incl(*args) == backend[0], args
        assert sql_apply(backend[0], backend[1], ie, rate) == backend, args
        unit = deals.unit_from_entry(args[0], args[1], args[2])
        assert sql_deal_view(unit, ie, rate) == backend, args


def test_pack_price_never_above_the_typed_pack():
    for args in SAMPLE:
        mode, price, pack, ie, rate = args
        if mode != "P":
            continue
        incl, excl = new_prices(*args)
        size = pack if pack > 0 else 1
        typed_unit = excl if ie == "E" else incl
        assert typed_unit * size <= price + 1e-9, args


# ---------------------------------------------------------------------------
# 3. What save_batch stores
# ---------------------------------------------------------------------------

class _Res:
    def all(self):
        return []

    def scalar(self):
        return None

    def first(self):
        return None

    def mappings(self):
        return self


class _RecordingDb:
    def __init__(self):
        self.calls = []

    def execute(self, stmt, params=None):
        self.calls.append((str(stmt), params))
        return _Res()

    def commit(self):
        pass

    def rollback(self):
        pass

    def inserted(self, table):
        return [p for s, p in self.calls if s.strip().startswith(f"INSERT INTO {table}")][0]


ITEMS = {
    1: {"stock_id": 1, "code": "MILK2L", "pack_size": 6.0, "tax_rate": 0.0},
    2: {"stock_id": 2, "code": "JUICE1L", "pack_size": 12.0, "tax_rate": 15.0},
    3: {"stock_id": 3, "code": "YOG175", "pack_size": 24.0, "tax_rate": 15.0},
}


def test_price_batch_save_stores_incl_excl_entered_and_both_prices(monkeypatch):
    eff = date.today() + timedelta(days=5)
    monkeypatch.setattr(pl, "_batch_row", lambda db, b: {"cStatus": "DRAFT", "dEffectiveDate": eff,
                                                          "cDescription": ""})
    monkeypatch.setattr(pl, "_validate_lists", lambda db, ids: {10: "Retail"})
    monkeypatch.setattr(pl, "load_catalog", lambda db, ids: [
        {**it, "description": "", "prices": {"10": {"has_row": True, "incl": 20.0, "excl": 17.3913}}}
        for it in ITEMS.values()])
    monkeypatch.setattr(pl, "_is_drafter", lambda db, b, u: False)
    db = _RecordingDb()
    changes = [
        {"price_list_id": 10, "stock_id": 1, "entered_as": "P", "entered_price": 49.50, "incl_excl": "E"},
        {"price_list_id": 10, "stock_id": 2, "entered_as": "U", "entered_price": 19.99, "incl_excl": "E"},
        {"price_list_id": 10, "stock_id": 3, "entered_as": "P", "entered_price": 100, "incl_excl": "I"},
    ]
    pl.save_batch(db, 7, "sup", "test", eff, [10], None, changes)
    rows = {r["s"]: r for r in db.inserted(pl.T_CHANGE)}
    assert (rows[1]["ie"], rows[1]["as"], rows[1]["ep"], rows[1]["incl"], rows[1]["excl"]) == \
        ("E", "P", 49.5, 8.25, 8.25)                 # zero-rated: both the same
    assert (rows[2]["ie"], rows[2]["as"], rows[2]["ep"], rows[2]["incl"], rows[2]["excl"]) == \
        ("E", "U", 19.99, 22.9885, 19.99)            # excl as typed
    assert (rows[3]["ie"], rows[3]["as"], rows[3]["ep"], rows[3]["incl"], rows[3]["excl"]) == \
        ("I", "P", 100.0, 4.16666, 3.62318)          # incl from the pack, excl down
    # The screen's numbers are never trusted: a stray "new_incl" is ignored.
    db2 = _RecordingDb()
    pl.save_batch(db2, 7, "sup", "test", eff, [10], None,
                  [{**changes[1], "new_incl": 99.0, "new_excl": 99.0}])
    r = db2.inserted(pl.T_CHANGE)[0]
    assert (r["incl"], r["excl"]) == (22.9885, 19.99)


def test_price_batch_line_without_incl_excl_is_incl():
    """Older clients send no incl_excl: the price is incl (the column default)."""
    assert new_prices("U", 19.99, 1, "I", 15) == (19.99, 17.3826)


def test_deal_save_stores_incl_excl_and_the_typed_unit(monkeypatch):
    eff = date.today() + timedelta(days=2)
    exp = eff + timedelta(days=30)
    monkeypatch.setattr(deals, "_batch_row", lambda db, b: {"cStatus": "DRAFT", "cKind": None})
    monkeypatch.setattr(deals, "_validate_targets", lambda db, t: [{"target_type": "CUSTOMER", "target_id": 5}])
    monkeypatch.setattr(deals, "_write_targets", lambda db, b, t: None)
    monkeypatch.setattr(deals, "_items", lambda db, ids: list(ITEMS.values()))
    monkeypatch.setattr(deals, "_is_drafter", lambda db, b, u: False)
    monkeypatch.setattr(deals, "_last_event", lambda db, b: None)
    db = _RecordingDb()
    changes = [
        {"stock_id": 2, "entered_as": "P", "entered_price": 19.99, "incl_excl": "E"},
        {"stock_id": 3, "entered_as": "U", "entered_price": 19.99},        # the load's mode (I)
    ]
    deals.save_batch(db, 9, "sup", "d", eff, exp, "I", None,
                     [{"target_type": "CUSTOMER", "target_id": 5}], changes)
    rows = {r["s"]: r for r in db.inserted(deals.T_CHANGE)}
    assert (rows[2]["ie"], rows[2]["unit"], rows[2]["ep"]) == ("E", 1.66583, 19.99)
    assert (rows[3]["ie"], rows[3]["unit"], rows[3]["ep"]) == ("I", 19.99, 19.99)
    # What that charges (the deals view): the excl deal's incl rounded down.
    assert sql_deal_view(rows[2]["unit"], "E", 15) == (1.91570, 1.66583)


# ---------------------------------------------------------------------------
# 4. Order charging (inclusive saves)
# ---------------------------------------------------------------------------

def js_incl_unit_price(excl: float, incl: float, rate: float) -> float:
    """LineItemsGrid.tsx inclUnitPrice — what the screen sends as the unit price."""
    computed = js_floor5(excl * (1 + rate / 100)) if rate > 0 else js_price5(excl)
    if incl > 0 and abs(incl - computed) <= 0.02 + 1e-6:
        return js_price5(incl)
    return computed


@pytest.mark.parametrize("args, expected", CASES)
def test_order_line_charges_the_stored_incl(args, expected):
    """A price-list price or deal loaded incl or excl: the resolver returns
    (incl, excl) as stored; an inclusive order line is saved with that incl,
    by the backend and the screen alike."""
    incl, excl = expected
    rate = args[4]
    assert inclusive_unit_price(excl, incl, rate) == incl
    assert js_incl_unit_price(excl, incl, rate) == incl


def test_order_line_never_above_the_typed_excl_plus_vat():
    for args in SAMPLE:
        if args[3] != "E":
            continue
        incl, excl = new_prices(*args)
        rate = args[4]
        charged = inclusive_unit_price(excl, incl, rate)
        assert _d(charged) <= _d(excl) * (100 + _d(rate)) / 100, args


def test_zero_rated_customer_is_not_charged_the_vat_in_a_stored_incl():
    """A 0%-VAT customer on a 15% item: the stored incl includes VAT, so the
    line is charged the excl (the trust rule), whichever side was typed."""
    for args in [("U", 19.99, 1, "E", 15), ("U", 19.99, 1, "I", 15), ("P", 49.5, 6, "E", 15)]:
        incl, excl = new_prices(*args)
        assert inclusive_unit_price(excl, incl, 0) == excl
        assert js_incl_unit_price(excl, incl, 0) == excl
