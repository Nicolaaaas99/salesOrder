"""Pricing module (services/price_lists.py): price maths + permissions.

DB-free. The SQL side (apply procedure, scheduled-price lookup) was checked
against the dev database when it was built (2026-11-15).
"""
from datetime import date

import pytest
from fastapi import HTTPException

from services.price_lists import (
    adjust_price,
    default_evo_date,
    excl_from_incl,
    pct_change,
    resolve_evo_date,
    unit_incl_from_entry,
)


# -- "Update Evolution on" (2026-12-10) ------------------------------------------

@pytest.mark.parametrize("eff, expected", [
    (date(2026, 12, 11), date(2026, 12, 10)),   # Fri 11 -> Thu 10
    (date(2026, 12, 12), date(2026, 12, 11)),   # Sat 12 -> Fri 11
    (date(2026, 12, 13), date(2026, 12, 11)),   # Sun 13 -> Fri 11
    (date(2026, 12, 14), date(2026, 12, 11)),   # Mon 14 -> Fri 11 (Friday's orders for Monday)
    (date(2026, 12, 15), date(2026, 12, 14)),   # Tue 15 -> Mon 14
])
def test_evo_date_is_the_last_working_day_before(eff, expected):
    assert default_evo_date(eff, today=date(2026, 12, 9)) == expected


def test_evo_date_never_before_today():
    # Effective tomorrow (Fri) seen on Thu: Thu. Effective today: today.
    assert default_evo_date(date(2026, 12, 11), today=date(2026, 12, 10)) == date(2026, 12, 10)
    assert default_evo_date(date(2026, 12, 10), today=date(2026, 12, 10)) == date(2026, 12, 10)
    # Monday 14's prices set up on Saturday 12: Friday has passed -> as soon as approved.
    assert default_evo_date(date(2026, 12, 14), today=date(2026, 12, 12)) == date(2026, 12, 12)


def test_evo_date_given_is_kept_but_not_after_the_effective_date():
    t = date(2026, 12, 10)
    assert resolve_evo_date(date(2026, 12, 12), date(2026, 12, 15), t) == date(2026, 12, 12)
    assert resolve_evo_date(date(2026, 12, 1), date(2026, 12, 15), t) == t      # past -> today
    with pytest.raises(HTTPException):
        resolve_evo_date(date(2026, 12, 16), date(2026, 12, 15), t)


# -- pack / unit -> unit price incl (the Excel template's formula) ------------

@pytest.mark.parametrize("entered_as, price, pack, expected", [
    ("P", 309, 5, 61.8),           # Milk 4L: R309 a pack of 5
    ("P", 396, 12, 33.0),
    ("P", 400, 12, 33.33333),      # rounded DOWN at 5 dp, never up
    ("P", 226.62, 12, 18.885),
    ("P", 142.84, 12, 11.90333),
    ("P", 100, 3, 33.33333),
    ("U", 18.88525, 10, 18.88525), # a unit price is used as typed
    ("U", 61.8, 5, 61.8),
    ("P", 50, 0, 50.0),            # no pack size in Evolution: pack of 1
])
def test_unit_incl_from_entry(entered_as, price, pack, expected):
    assert unit_incl_from_entry(entered_as, price, pack) == expected


def test_pack_price_never_charges_more_than_the_pack():
    for pack_price, size in [(400, 12), (188.85, 10), (279.2, 8), (142.84, 12), (99.99, 7)]:
        unit = unit_incl_from_entry("P", pack_price, size)
        assert unit * size <= pack_price + 1e-9           # never above the pack
        assert pack_price - unit * size < 0.00001 * size  # under by < 0.00001 a unit


@pytest.mark.parametrize("bad", [0, -1, None])
def test_unit_incl_needs_a_price(bad):
    with pytest.raises(ValueError):
        unit_incl_from_entry("U", bad, 1)


def test_unit_incl_rejects_unknown_entry_type():
    with pytest.raises(ValueError):
        unit_incl_from_entry("X", 10, 1)


# -- excl ----------------------------------------------------------------------

def test_excl_is_incl_less_vat_rounded_down_5dp():
    assert excl_from_incl(33.33333, 15) == 28.98550   # not 28.98549 (float noise)
    assert excl_from_incl(11.5, 15) == 10.0
    assert excl_from_incl(18.88525, 0) == 18.88525    # zero-rated
    assert excl_from_incl(65, 0) == 65.0


# -- % change ------------------------------------------------------------------

def test_adjust_price_rounding():
    assert adjust_price(309, 6.5, "cent", "nearest") == 329.09    # 329.085 -> 329.09
    assert adjust_price(309, 6.5, "cent", "down") == 329.08
    assert adjust_price(309, 6.5, "10c", "up") == 329.1
    assert adjust_price(309, 6.5, "rand", "nearest") == 329.0
    assert adjust_price(309, 6.5, "50c", "up") == 329.5
    assert adjust_price(18.88525, 5, "none") == 19.82951       # 19.8295125 -> 5 dp, down
    assert adjust_price(100, -10, "cent") == 90.0               # decreases too


def test_adjust_price_unknown_step():
    with pytest.raises(ValueError):
        adjust_price(10, 5, "5c")


def test_pct_change():
    assert pct_change(25, 24.25) == -3.0
    assert pct_change(0, 5) is None
    assert pct_change(None, 5) is None


# -- typed excl (2026-12-07) ----------------------------------------------------

def test_new_prices_incl_as_typed():
    from services.price_lists import new_prices
    assert new_prices("U", 11.5, 1, "I", 15) == (11.5, 10.0)


def test_new_prices_excl_as_typed_incl_rounded_down():
    from services.price_lists import new_prices
    assert new_prices("U", 10, 1, "E", 15) == (11.5, 10.0)
    # 28.33333 excl x 1.15 = 32.5833295 -> 32.58332 (down, never up)
    assert new_prices("P", 170, 6, "E", 15) == (32.58332, 28.33333)
    assert new_prices("U", 18.88525, 1, "E", 0) == (18.88525, 18.88525)


def test_new_prices_rejects_other_modes():
    from services.price_lists import new_prices
    with pytest.raises(ValueError):
        new_prices("U", 10, 1, "X", 15)
