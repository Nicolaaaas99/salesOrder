"""Price Alerts — pure rules (services/price_alerts.py)."""
import pytest

from services import price_alerts as pa


def test_line_difference_sign_and_cents():
    # Overcharged: charged 14.19 instead of 14.09 on 50 -> +5.00 (credit note)
    assert pa.line_difference(50, 14.19, 14.09) == 5.0
    # Undercharged
    assert pa.line_difference(100, 14.99, 15.50) == -51.0
    # 5-decimal unit prices still give cents
    assert pa.line_difference(5, 65.0, 68.57253) == -17.86


@pytest.mark.parametrize("use,expected", [("MAK", 140.9), ("POL", 140.5), ("HIGHER", 140.9), ("LOWER", 140.5)])
def test_fix_price_choices(use, expected):
    assert pa.fix_price(140.9, 140.5, use) == expected


def test_fix_price_zero_mak_uses_higher():
    # Agent item 420 on dev: MAK 0, POL 49.50 -> "higher" fixes the missing price
    assert pa.fix_price(0.0, 49.5, "HIGHER") == 49.5


def test_fix_price_unknown():
    with pytest.raises(ValueError):
        pa.fix_price(1, 2, "AVERAGE")


def test_chunk_by_lists_max_eight_lists_and_lists_stay_together():
    rows = [{"price_list_id": lid, "price_list": f"L{lid:02d}", "stock_id": s}
            for lid in range(1, 11) for s in (1, 2)]
    chunks = pa.chunk_by_lists(rows)
    assert [len({r["price_list_id"] for r in c}) for c in chunks] == [8, 2]
    assert sum(len(c) for c in chunks) == 20
    for c in chunks:
        for lid in {r["price_list_id"] for r in c}:
            assert sum(1 for r in c if r["price_list_id"] == lid) == 2


def test_invoiced_skips_split_copies_and_uses_processed_qty():
    # Split copies reach DocState 4 without an invoice number and repeat the
    # original's processed qty: only rows WITH an invoice number count.
    assert "InvNumber > ''" in pa._STATE["invoiced"]
    assert pa._QTY["invoiced"] == "L.fQtyProcessed"
    assert pa._STATE["open"] == "N.DocState = 1"


@pytest.mark.parametrize("use", ["MAK", "POL", "HIGHER", "LOWER"])
def test_fix_price_zero_is_missing_not_a_choice(use):
    # MAK 0 / POL priced: every choice gives the POL price (and vice versa).
    assert pa.fix_price(0.0, 49.5, use) == 49.5
    assert pa.fix_price(37.25, 0.0, use) == 37.25
