"""Price Review: PO-difference status uses the import's own thresholds."""
import pytest

from routers.price_review import difference_status


@pytest.mark.parametrize("diff_now, status", [
    (None, "PROBLEM"),      # no price for the customer today
    (0.0, "FIXED"),
    (0.004, "FIXED"),
    (0.01, "TOLERANCE"),    # PO 1c above ours: charged ours automatically
    (0.05, "TOLERANCE"),    # exactly 5c is allowed
    (0.06, "PROBLEM"),
    (-0.01, "PROBLEM"),     # ours above the PO: claim risk
    (-0.89, "PROBLEM"),
])
def test_difference_status(diff_now, status):
    assert difference_status(diff_now) == status


def test_reprice_date_uses_delivery_until_it_passes():
    """2026-12-08: a deal starting between import and delivery must count —
    ours is re-priced on the delivery date, or today once that has passed."""
    from datetime import date, datetime
    from routers.price_review import reprice_date
    today = date(2026, 12, 8)
    assert reprice_date(date(2026, 12, 16), today) == date(2026, 12, 16)
    assert reprice_date(datetime(2026, 12, 16), today) == date(2026, 12, 16)
    assert reprice_date(date(2026, 12, 1), today) == today   # delivered: today
    assert reprice_date(None, today) == today                # order not found


def test_group_name_from_scope():
    from routers.price_review import _group_name
    assert _group_name("GROUP:Boxer") == "Boxer"
    assert _group_name("ACCOUNT:CASH01") == "Non Corporate"
    assert _group_name("") == "Non Corporate"


def _row(**kw):
    base = dict(
        idPriceDecision=7, cCustomerAccount="BOX07D ", cPONumber="284529",
        cOrderNum="01.HOFSO894332", cStockCode="321", Description="Yoghurt",
        cWhseCode="01.HOF_MAK", PriceList="Boxer", cPriceSource="Price List",
        fQty=12.0, fEvoIncl=14.99, fPOIncl=14.10, fChargedIncl=14.10,
        cChoice="PO", bAuto=0, ArchivedAt=None, cArchiveStatus=None,
        cArchivedBy=None, fOursAtArchive=None, cSourceAtArchive=None, cArchiveNote=None,
    )
    base.update(kw)
    return base


def test_open_line_is_a_problem_until_repriced():
    from routers.price_review import _line
    l = _line(_row())
    assert l.status == "PROBLEM" and not l.archived
    assert l.customer_account == "BOX07D"
    assert l.charged == "PO" and l.charged_price == 14.10


def test_archived_line_keeps_ours_at_archive():
    from routers.price_review import _line
    l = _line(_row(ArchivedAt="2026-11-10 09:00", cArchiveStatus="TOLERANCE",
                   cArchivedBy="system", fOursAtArchive=14.09,
                   cSourceAtArchive="Price List", cChoice="EVOLUTION", bAuto=1))
    assert l.archived and l.status == "TOLERANCE"
    assert l.our_price_now == 14.09 and l.diff_now == 0.01
    assert l.charged == "OURS" and l.charged_auto


def test_dismissed_line_has_no_price_now():
    from routers.price_review import _line
    l = _line(_row(ArchivedAt="2026-11-10 09:00", cArchiveStatus="DISMISSED",
                   cArchiveNote="Customer error"))
    assert l.status == "DISMISSED" and l.archive_note == "Customer error"
    assert l.our_price_now is None and l.diff_now is None


@pytest.mark.parametrize("diff_now, auto, status", [
    (0.01, False, "FIXED"),      # was a problem, fixed to 1c under the PO
    (0.0, False, "FIXED"),       # was a problem, fixed to match exactly
    (0.01, True, "TOLERANCE"),   # was already within 5c at import
    (0.0, True, "TOLERANCE"),
    (0.08, False, "PROBLEM"),
    (-0.89, True, "PROBLEM"),    # an auto line can become a problem again
    (None, False, "PROBLEM"),
])
def test_line_status_splits_settled_by_import(diff_now, auto, status):
    from routers.price_review import line_status
    assert line_status(diff_now, auto) == status


# ---------------------------------------------------------------------------
# Dismiss: a supervisor chooses not to fix a difference, with a reason
# ---------------------------------------------------------------------------

class _DismissDb:
    def __init__(self, rowcount=1):
        self.rowcount, self.params, self.committed = rowcount, [], False

    def execute(self, stmt, params=None):
        self.params.append(params)
        rc = self.rowcount

        class _R:
            rowcount = rc

            def mappings(self_inner):
                return self_inner

            def first(self_inner):
                return _row(ArchivedAt="2026-11-10 10:00", cArchiveStatus="DISMISSED",
                            cArchivedBy="Sup", cArchiveNote="Customer error")
        return _R()

    def commit(self):
        self.committed = True

    def rollback(self):
        pass


def test_dismiss_needs_a_reason():
    from fastapi import HTTPException
    from routers.price_review import DismissRequest, dismiss_line
    with pytest.raises(HTTPException) as e:
        dismiss_line(7, DismissRequest(reason="  "), db=_DismissDb(), username="Sup")
    assert e.value.status_code == 400


def test_dismiss_records_who_and_why():
    from routers.price_review import DismissRequest, dismiss_line
    db = _DismissDb()
    line = dismiss_line(7, DismissRequest(reason="  Customer   error "), db=db, username="Sup")
    assert db.committed
    assert db.params[0] == {"id": 7, "user": "Sup", "reason": "Customer error"}
    assert line.status == "DISMISSED" and line.archive_note == "Customer error"


def test_dismiss_a_line_that_is_no_longer_open():
    from fastapi import HTTPException
    from routers.price_review import DismissRequest, dismiss_line
    with pytest.raises(HTTPException) as e:
        dismiss_line(7, DismissRequest(reason="Customer error"), db=_DismissDb(rowcount=0),
                     username="Sup")
    assert e.value.status_code == 409


# ---------------------------------------------------------------------------
# Dismiss withdraws the draft fix made for the line (2026-12-03)
# ---------------------------------------------------------------------------

class _FixDb:
    """Answers the few queries _withdraw_fix makes."""

    def __init__(self, others=(), batch_status="DRAFT", left=0):
        self.others, self.batch_status, self.left = list(others), batch_status, left
        self.deleted_changes, self.deleted_batches, self.events = [], [], []

    def execute(self, stmt, params=None):
        sql = str(stmt)
        db = self

        class _R:
            def mappings(self_inner):
                return self_inner

            def all(self_inner):
                if "dtArchivedAt IS NULL" in sql:
                    return db.others
                if "_tb_SOPriceChange C" in sql:
                    return [{"idChange": 5, "idBatch": 20, "cStatus": db.batch_status}]
                return []   # no deal loads

            def scalar(self_inner):
                return db.left

        if sql.startswith("DELETE FROM [SOAssistant].dbo._tb_SOPriceChange"):
            self.deleted_changes.append(params["c"])
        if sql.startswith("DELETE FROM [SOAssistant].dbo._tb_SOPriceBatch"):
            self.deleted_batches.append(params["b"])
        if "_tb_SOPriceBatchEvent" in sql:
            self.events.append(params)
        return _R()

    def commit(self):
        pass

    def rollback(self):
        pass


_DISMISSED = {"idPriceDecision": 7, "cStockCode": "305", "StockId": 4354, "PriceListId": 10,
              "fPOIncl": 31.5, "CustomerDC": 0, "CustomerGroupId": 0}


def _no_load_checks(monkeypatch):
    from services import price_lists as pl
    monkeypatch.setattr(pl, "_batch_row", lambda db, b: {"cStatus": "DRAFT"})


def test_dismiss_deletes_a_draft_batch_that_only_had_this_fix(monkeypatch):
    from routers.price_review import _withdraw_fix
    _no_load_checks(monkeypatch)
    db = _FixDb()
    note = _withdraw_fix(db, _DISMISSED, "Sup")
    assert db.deleted_changes == [5] and db.deleted_batches == [20]
    assert "#20 deleted" in note


def test_dismiss_takes_the_item_out_of_a_bigger_draft(monkeypatch):
    from routers.price_review import _withdraw_fix
    _no_load_checks(monkeypatch)
    db = _FixDb(left=3)
    note = _withdraw_fix(db, _DISMISSED, "Sup")
    assert db.deleted_changes == [5] and db.deleted_batches == []
    assert "305 taken out of draft price batch #20" in note


def test_dismiss_keeps_the_fix_another_open_line_needs(monkeypatch):
    from routers.price_review import _withdraw_fix
    _no_load_checks(monkeypatch)
    other = {**_DISMISSED, "idPriceDecision": 8}
    db = _FixDb(others=[other])
    assert _withdraw_fix(db, _DISMISSED, "Sup") == ""
    assert db.deleted_changes == [] and db.deleted_batches == []


def test_dismiss_never_touches_a_batch_sent_for_approval(monkeypatch):
    from routers.price_review import _withdraw_fix
    _no_load_checks(monkeypatch)
    db = _FixDb(batch_status="SUBMITTED")
    note = _withdraw_fix(db, _DISMISSED, "Sup")
    assert db.deleted_changes == [] and "#20 is submitted" in note
