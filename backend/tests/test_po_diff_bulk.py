"""PO vs Our Prices (2026-12-14): dismiss the ticked lines together, and the
History search's limits. DB-free."""
from datetime import date

import pytest
from fastapi import HTTPException

from routers import price_review as pr


@pytest.mark.parametrize("row, state", [
    ({"OrderCopies": 0}, "GONE"),                                              # deleted in Evolution
    ({"OrderCopies": 1, "OrderCancelled": 1}, "CANCELLED"),                    # 01.HOFSO896754 (live 2026-12-14)
    ({"OrderCopies": 2, "OrderCancelled": 0, "OrderInvoiced": 1, "OrderPartly": 1}, "PARTLY"),
    ({"OrderCopies": 1, "OrderCancelled": 0, "OrderInvoiced": 1, "OrderPartly": 0}, "INVOICED"),
    ({"OrderCopies": 1, "OrderCancelled": 0, "OrderInvoiced": 0, "OrderPartly": 0}, "OPEN"),
])
def test_order_state(row, state):
    assert pr.order_state(row) == state


def test_cancelled_settles_on_load_without_a_decision():
    assert "CANCELLED" in pr.AUTO_SETTLE and "CANCELLED" in pr.HISTORY_STATUSES
    assert "DISMISSED" not in pr.AUTO_SETTLE          # a dismiss is always a person's decision


def _fake_dismiss(open_ids, notes=None):
    calls = []

    def f(db, line_id, reason, username):
        calls.append((line_id, reason, username))
        if line_id not in open_ids:
            raise HTTPException(409, "This line is no longer open: refresh the list.")
        return pr.PoDiffLine(id=line_id, status="DISMISSED", customer_account="BOX039", po_number="1",
                             order_num="SO1", stock_code="049", our_price_then=1, po_price=1,
                             fix_note=(notes or {}).get(line_id, ""))
    return f, calls


def test_dismisses_every_ticked_line_with_one_reason(monkeypatch):
    f, calls = _fake_dismiss({1, 2, 3}, {2: "Draft price batch #9 deleted."})
    monkeypatch.setattr(pr, "_dismiss_one", f)
    out = pr.dismiss_lines(pr.DismissManyRequest(line_ids=[1, 2, 3, 2], reason="  never   agreed "), db=None,
                           username="NJ")
    assert out == {"dismissed": [1, 2, 3], "skipped": 0, "fix_note": "Draft price batch #9 deleted."}
    assert [c[0] for c in calls] == [1, 2, 3]                       # each once
    assert {c[1] for c in calls} == {"never agreed"}               # one tidy reason


def test_lines_no_longer_open_are_skipped_not_an_error(monkeypatch):
    f, _ = _fake_dismiss({1})
    monkeypatch.setattr(pr, "_dismiss_one", f)
    out = pr.dismiss_lines(pr.DismissManyRequest(line_ids=[1, 5], reason="never agreed"), db=None, username="NJ")
    assert out["dismissed"] == [1] and out["skipped"] == 1


@pytest.mark.parametrize("ids, reason", [([], "never agreed"), ([1], "  "), ([1], "ok")])
def test_needs_lines_and_a_reason(monkeypatch, ids, reason):
    monkeypatch.setattr(pr, "_dismiss_one", _fake_dismiss({1})[0])
    with pytest.raises(HTTPException) as e:
        pr.dismiss_lines(pr.DismissManyRequest(line_ids=ids, reason=reason), db=None, username="NJ")
    assert e.value.status_code == 400


@pytest.mark.parametrize("kw", [
    {"date_from": date(2026, 12, 10), "date_to": date(2026, 12, 1)},            # backwards
    {"date_from": date(2025, 1, 1), "date_to": date(2026, 12, 31)},             # too long
    {"date_from": date(2026, 12, 1), "date_to": date(2026, 12, 2), "status": "PROBLEM"},  # not settled
])
def test_history_search_limits(kw):
    with pytest.raises(HTTPException) as e:
        pr.po_history(db=None, q=kw.pop("q", ""), status=kw.pop("status", "ALL"), **kw)
    assert e.value.status_code == 400


@pytest.mark.parametrize("kw", [
    {"date_from": date(2026, 12, 10), "date_to": date(2026, 12, 1)},
    {"date_from": date(2025, 1, 1), "date_to": date(2026, 12, 31)},
    {"date_from": date(2026, 12, 1), "date_to": date(2026, 12, 2), "status": "PENDING"},   # waiting isn't history
])
def test_review_history_limits(kw):
    from routers import order_import as oi
    with pytest.raises(HTTPException) as e:
        oi.review_history(db=None, username="NJ", rights=frozenset(), q="", status=kw.pop("status", "ALL"), **kw)
    assert e.value.status_code == 400
