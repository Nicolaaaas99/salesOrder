"""Removing a line with a price problem (2026-12-10): a supervisor's fourth
choice next to PO / ours / typed price. Only lines whose PO price differs from
ours can be removed; agents can't remove; the removed line leaves the order
and its PO amount comes off the PO total. Same for PDF and EDI orders (the
shared validate_import), tested on the real Shoprite QA order."""
from datetime import date

import pytest

from services.order_import import validate as v

from tests.test_shoprite_validate import (  # noqa: F401  (pytest fixtures)
    CUSTOMER, _run, edi, evo, pdf, qa_message, raw_order,
)


@pytest.fixture
def problem(evo):
    """Line 1 (maas 2 L, 48 units at R28.10 on the PO): ours is R31.80."""
    evo["price"]["901"] = (31.80, 31.80)
    return evo


def test_supervisor_removes_a_price_problem_line(problem, edi):
    before = _run(edi, supervisor=True)
    assert before.lines[0].status == "PRICE_MISMATCH" and not before.can_create

    r = _run(edi, supervisor=True, removed=[1])
    line = r.lines[0]
    assert line.removed and line.excluded and line.status == "REMOVED"
    assert line.unit_incl is None and line.line_incl == 0 and line.qty == 48
    assert "Removed from the order" in line.notes[0]
    # Off the order and off the PO total: the rest still agrees.
    assert r.totals.removed_qty == 48 and r.totals.removed_incl == pytest.approx(1348.80)
    assert r.totals.excluded_incl == 0            # not counted as crates
    assert r.totals.order_incl == pytest.approx(before.totals.order_incl - before.lines[0].line_incl)
    assert r.totals.agrees and r.can_create


def test_agents_cannot_remove(problem, edi):
    r = _run(edi, supervisor=False, removed=[1])
    assert not r.lines[0].removed and r.lines[0].status == "PRICE_MISMATCH"


def test_a_line_without_a_price_problem_is_never_removed(evo, edi):
    r = _run(edi, supervisor=True, removed=[2])     # prices agree on line 2
    assert not r.lines[1].removed and r.lines[1].status == "OK"
    assert r.totals.removed_incl == 0 and r.can_create


@pytest.mark.parametrize("ours,removable", [
    (28.09, False),   # PO 1c above ours: charged at ours automatically (like 10.50 vs 10.49)
    (28.05, False),   # PO exactly 5c above ours: still automatic
    (28.04, True),    # PO 6c above ours: needs a supervisor
    (28.11, True),    # ours 1c ABOVE the PO: needs a supervisor (claim risk)
    (31.80, True),    # ours far above the PO
])
def test_only_lines_that_need_review_can_be_removed(evo, edi, ours, removable):
    evo["price"]["901"] = (ours, ours)              # maas 2 L, PO R28.10
    r = _run(edi, supervisor=True, removed=[1])
    assert r.lines[0].removable is removable
    assert r.lines[0].removed is removable


def test_still_removable_after_a_price_was_picked(problem, edi):
    r = _run(edi, supervisor=True, overrides={1: 28.10})
    assert r.lines[0].price_choice == "PO" and not r.lines[0].needs_review
    assert r.lines[0].removable
    assert _run(edi, supervisor=True, overrides={1: 28.10}, removed=[1]).lines[0].removed


def test_unmatched_line_cannot_be_removed(evo, edi):
    evo["mappings"] = [m for m in evo["mappings"] if m.stock_code != "911"]
    r = _run(edi, supervisor=True, removed=[11])
    assert r.lines[10].status == "UNMATCHED" and not r.lines[10].removed


def test_removal_beats_a_price_choice_and_works_for_pdf_too(problem, edi, pdf):
    kw = dict(supervisor=True, removed=[1], overrides={1: 28.10})
    r_edi, r_pdf = _run(edi, **kw), _run(pdf, **kw)
    assert r_edi.lines[0].removed and r_pdf.lines[0].removed
    assert r_edi.lines[0].price_override is None
    assert [l.model_dump() for l in r_edi.lines] == [l.model_dump() for l in r_pdf.lines]


def test_removing_every_line_blocks(evo, edi):
    for code in [f"9{n:02d}" for n in range(1, 12)]:
        evo["price"][code] = (99.0, 99.0)           # every line differs
    r = _run(edi, supervisor=True, removed=list(range(1, 12)))
    assert all(l.removed for l in r.lines)
    assert any(i.code == "NOTHING_LEFT" and i.blocking for i in r.issues)
    assert not r.can_create


def test_removed_line_is_logged_as_a_price_decision(problem, edi):
    r = _run(edi, supervisor=True, removed=[1])
    captured = {}

    class Db:
        def execute(self, stmt, rows):
            captured["rows"] = rows

        def commit(self):
            pass

    assert v.log_price_decisions(Db(), r, dict(CUSTOMER), "SO1", "sup") == 1
    row = captured["rows"][0]
    assert row["choice"] == "REMOVED" and row["charged"] == 0.0
    assert row["po_incl"] == pytest.approx(28.10) and row["evo_incl"] == pytest.approx(31.80)


def test_create_leaves_the_removed_line_off(problem, edi, monkeypatch):
    """The order sent to Evolution has no line for the removed item."""
    r = _run(edi, supervisor=True, removed=[1])
    on_order = [l.stock_code for l in r.lines if not l.excluded]
    assert "901" not in on_order and len(on_order) == 10
