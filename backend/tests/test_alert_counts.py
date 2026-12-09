"""Remembered badge counts (services/alert_counts.py, 2026-12-08): the badge
poll only reads; stale counts refresh once, in the background, shared."""
import pytest

import database
from services import alert_counts as ac
from services.price_alerts import order_count

class FakeDb:
    def rollback(self):
        pass

    def close(self):
        pass


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    ac._reset_for_tests()
    saved = dict(ac._computers)
    ac._computers.clear()
    monkeypatch.setattr(database, "SessionLocal", FakeDb)   # no real DB
    yield
    ac._computers.clear()
    ac._computers.update(saved)
    ac._reset_for_tests()


def run_now(job):
    """Run the "background" refresh at once."""
    job()


def test_total_reads_recorded_counts_only():
    ac.record("open", 4)
    ac.record("warehouse", 22)
    ac.record("broken", 9)
    assert ac.total(("open", "invoiced", "warehouse", "broken", "po")) == 35


def test_fresh_counts_are_not_recomputed():
    calls = []
    ac.register("open", lambda db: calls.append(1) or 7)
    ac.record("open", 4)                       # a supervisor just opened the page
    assert ac.refresh_if_stale(("open",), start=run_now) is False
    assert calls == [] and ac.total(("open",)) == 4


def test_missing_or_old_counts_are_computed(monkeypatch):
    ac.register("open", lambda db: 4)
    ac.register("po", lambda db: 2)
    assert ac.refresh_if_stale(("open", "po"), start=run_now) is True
    assert ac.total(("open", "po")) == 6
    # 15 min later: stale again, worked out afresh.
    later = ac.time.monotonic() + ac.MAX_AGE_SECONDS + 1
    monkeypatch.setattr(ac.time, "monotonic", lambda: later)
    ac.register("open", lambda db: 5)
    assert ac.refresh_if_stale(("open", "po"), start=run_now) is True
    assert ac.total(("open", "po")) == 7


def test_only_one_refresh_at_a_time():
    ac.register("open", lambda db: 1)
    pending = []
    assert ac.refresh_if_stale(("open",), start=pending.append) is True
    # Another user's poll while the first refresh is still running.
    assert ac.refresh_if_stale(("open",), start=pending.append) is False
    assert ac.is_refreshing() is True        # the poll says "ask again soon"
    pending[0]()
    assert ac.total(("open",)) == 1
    assert ac.is_refreshing() is False


def test_failed_section_not_retried_on_every_poll():
    def boom(db):
        raise RuntimeError("table missing")
    ac.register("broken", boom)
    ac.register("open", lambda db: 3)
    assert ac.refresh_if_stale(("broken", "open"), start=run_now) is True
    assert ac.total(("broken", "open")) == 3          # the other section still counts
    assert ac.refresh_if_stale(("broken", "open"), start=run_now) is False


def test_order_count_groups_like_the_page():
    rows = [
        {"invoice_num": None, "order_num": "SO1", "status": None},
        {"invoice_num": None, "order_num": "SO1", "status": None},   # same order, 2 lines
        {"invoice_num": "IN9", "order_num": "SO2", "status": "CLOSED"},
        {"invoice_num": "IN9", "order_num": "SO2", "status": None},  # one line still open
        {"invoice_num": "IN8", "order_num": "SO3", "status": "CREDITED"},
    ]
    assert order_count(rows) == 3
    assert order_count(rows, open_only=True) == 2
