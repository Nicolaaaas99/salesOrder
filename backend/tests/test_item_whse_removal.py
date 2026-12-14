"""Remove a warehouse from an item (2026-12-14, services/item_whse_removal.py). DB-free."""
import pytest
from fastapi import HTTPException

from services import item_whse_removal as iwr


def test_nothing_in_the_warehouse_can_be_removed():
    assert iwr.blockers_from({}, 0, {}, []) == []
    assert iwr.blockers_from({c: 0 for c in iwr.QTY_COLUMNS}, 0, {"bin locations": 0}, []) == []


@pytest.mark.parametrize("col", list(iwr.QTY_COLUMNS))
def test_any_quantity_blocks(col):
    out = iwr.blockers_from({col: 2}, 0, {}, [])
    assert out == [f"2 {iwr.QTY_COLUMNS[col]}"]


def test_negative_stock_blocks_too():
    assert iwr.blockers_from({"QtyOnHand": -3}, 0, {}, []) == ["-3 on hand"]


def test_open_documents_block():
    assert iwr.blockers_from({}, 1, {}, []) == ["1 open document"]
    assert iwr.blockers_from({}, 5, {}, []) == ["5 open documents"]


def test_rows_evolution_was_not_seen_removing_block_in_one_short_message():
    assert iwr.blockers_from({}, 0, {"bins": 1}, []) == ["has bins, use Evolution"]
    out = iwr.blockers_from({}, 0, {"bins": 2, "stock link": 1}, [])
    assert out == ["has bins and stock link, use Evolution"]


def test_blocks_when_any_list_would_lose_its_only_price():
    # 2026-12-14, item 420: MAK priced on Agent / Delivered / Woolworths, POL
    # the only price on Spar Northrand and Wholesale. Removing POL must stop.
    out = iwr.blockers_from({}, 0, {}, ["Wholesale", "Spar Northrand"])
    assert out == ["only price on Spar Northrand, Wholesale"]
    assert iwr.blockers_from({}, 0, {}, ["A", "B", "C", "D", "E"]) == ["only price on 5 lists"]


def test_deletes_exactly_what_evolution_deleted():
    # Seen 2026-12-14 (items 427 and 428, 01.HOF_POL): these five; StkItem
    # and the WhseStk row are left as they are.
    assert {t for t, _, _ in iwr.DELETED_TABLES} == {
        "_etblStockDetails", "_etblStockQtys", "_etblStockCosts", "_etblBarcodes", "_etblPriceListPrices"}
    touched = {t for t, _, _ in iwr.DELETED_TABLES} | {t for t, *_ in iwr.UNSEEN_TABLES}
    assert "WhseStk" not in touched and "StkItem" not in touched
    # The item's warehouse record goes last (after its prices, costs and quantities).
    assert iwr.DELETED_TABLES[-1][0] == "_etblStockDetails"


class _Db:
    def __init__(self):
        self.sql, self.committed, self.rolled = [], False, False

    def execute(self, stmt, params=None):
        self.sql.append(str(stmt))

        class R:
            def scalar(self_):
                return 1

        return R()

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled = True


def test_remove_needs_a_reason():
    with pytest.raises(HTTPException) as e:
        iwr.remove(_Db(), "nj", [{"stock_id": 1, "whse_id": 48}], "  ")
    assert e.value.status_code == 400


def test_one_blocked_item_removes_nothing(monkeypatch):
    checks = {1: [], 2: ["5 on hand"]}
    monkeypatch.setattr(iwr, "check", lambda db, s, w: {"stock_id": s, "stock_code": str(s), "whse_id": w,
                                                         "whse": "01.HOF_POL", "price_rows": 3, "price_lists": 3,
                                                         "blockers": checks[s]})
    db = _Db()
    with pytest.raises(HTTPException) as e:
        iwr.remove(db, "nj", [{"stock_id": 1, "whse_id": 48}, {"stock_id": 2, "whse_id": 48}], "only sold from MAK")
    assert e.value.status_code == 409 and "Nothing removed" in e.value.detail and "5 on hand" in e.value.detail
    assert not any(s.strip().startswith("DELETE") for s in db.sql) and not db.committed


def test_removes_all_then_commits_once(monkeypatch):
    monkeypatch.setattr(iwr, "check", lambda db, s, w: {"stock_id": s, "stock_code": str(s), "whse_id": w,
                                                         "whse": "01.HOF_POL", "price_rows": 3, "price_lists": 3,
                                                         "blockers": []})
    db = _Db()
    done = iwr.remove(db, "nj", [{"stock_id": 1, "whse_id": 48}, {"stock_id": 2, "whse_id": 48}], "only sold from MAK")
    assert [d["stock_id"] for d in done] == [1, 2] and db.committed
    deletes = [s for s in db.sql if s.strip().startswith("DELETE")]
    assert len(deletes) == 2 * len(iwr.DELETED_TABLES)
    assert all("WHERE" in s for s in deletes)                         # never an unbounded delete


def test_one_warehouse_per_item(monkeypatch):
    with pytest.raises(HTTPException):
        iwr.remove(_Db(), "nj", [{"stock_id": 1, "whse_id": 48}, {"stock_id": 1, "whse_id": 49}], "x")
