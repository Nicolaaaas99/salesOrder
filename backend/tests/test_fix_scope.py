"""Warehouse fix batches only change their flagged prices (2026-12-14,
services/price_lists.check_fix_scope). DB-free."""
import pytest
from fastapi import HTTPException

from services import price_lists as pl

# Item 131 flagged on Fruit & Veg (10) and Wholesale (12), not on Gauteng Farm Fresh (11).
SCOPE = {(10, 131), (12, 131)}
LISTS = [10, 11, 12]


def _c(l, s):
    return {"price_list_id": l, "stock_id": s}


def test_normal_batch_is_not_restricted():
    pl.check_fix_scope(None, [1], [1, 2, 3], [_c(2, 99)])


def test_flagged_prices_save():
    pl.check_fix_scope(SCOPE, LISTS, LISTS, [_c(10, 131), _c(12, 131)])
    pl.check_fix_scope(SCOPE, LISTS, [12, 10, 11], [_c(10, 131)])     # order, or a price cleared: fine


def test_price_on_an_unflagged_list_is_refused():
    with pytest.raises(HTTPException) as e:
        pl.check_fix_scope(SCOPE, LISTS, LISTS, [_c(10, 131), _c(11, 131)])   # Gauteng Farm Fresh
    assert e.value.status_code == 400 and "only changes the prices it was made for" in e.value.detail


def test_other_item_is_refused():
    with pytest.raises(HTTPException):
        pl.check_fix_scope(SCOPE, LISTS, LISTS, [_c(10, 158)])


@pytest.mark.parametrize("new_lists", [[10, 11], [10, 11, 12, 13]])
def test_lists_cant_be_added_or_removed(new_lists):
    with pytest.raises(HTTPException) as e:
        pl.check_fix_scope(SCOPE, LISTS, new_lists, [_c(10, 131)])
    assert "keeps its price lists" in e.value.detail


def test_scope_read_from_the_batch_row():
    assert pl.fix_scope({"cFixScope": "[[10, 131], [12, 131]]"}) == SCOPE
    assert pl.fix_scope({"cFixScope": None}) is None
    assert pl.fix_scope({}) is None                                      # column not rolled out yet
