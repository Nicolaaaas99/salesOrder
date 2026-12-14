"""Volume Discount Contracts — pure rules (services/deals.py)."""
from datetime import date, timedelta

import pytest

from services import deals as d

D = date(2026, 12, 1)


def day(n: int) -> date:
    return D + timedelta(days=n)


def line(eff, exp, price=10.0, lid=1, mode="I"):
    return d.DealLine(eff=eff, exp=exp, price=price, mode=mode, line_id=lid)


def setc(eff, exp, price=9.0, cid=100, mode="I"):
    return d.ItemChange("SET", eff, exp, price, mode, cid)


def kinds(res):
    return sorted(a["action"] for a in res.actions)


def by_kind(res, kind):
    return [a for a in res.actions if a["action"] == kind]


# -- price maths ---------------------------------------------------------------

def test_pack_price_to_unit_rounds_down_5dp():
    assert d.unit_from_entry("P", 100.0, 6) == 16.66666
    assert d.unit_from_entry("U", 16.666666, 6) == 16.66667   # a unit price is used as typed (5dp)


def test_incl_excl_matches_the_price_lookup():
    # incl line: excl = incl / 1.15 rounded down
    assert d.incl_excl(17.4, "I", 15) == (17.4, 15.13043)
    # excl line: incl = excl x 1.15 rounded down
    assert d.incl_excl(15.13043, "E", 15) == (17.39999, 15.13043)
    assert d.incl_excl(20.0, "I", 0) == (20.0, 20.0)


def test_unit_price_must_be_positive():
    with pytest.raises(ValueError):
        d.unit_from_entry("U", 0, 1)


# -- overlap planning --------------------------------------------------------------

def test_new_deal_with_nothing_existing_is_added():
    res = d.plan_item([], [setc(day(0), day(30))])
    assert kinds(res) == ["ADD"]
    a = res.actions[0]
    assert (a["new_eff"], a["new_exp"], a["price"], a["change_id"]) == (day(0), day(30), 9.0, 100)


def test_existing_running_past_the_new_end_is_split():
    # existing 1 Dec - 31 Mar, promo 10-20 Dec -> old ends 9 Dec, copy from 21 Dec, promo added
    res = d.plan_item([line(day(0), day(120), lid=7)], [setc(day(9), day(19))])
    assert kinds(res) == ["ADD", "END", "SPLIT"]
    end = by_kind(res, "END")[0]
    assert (end["line_id"], end["new_eff"], end["new_exp"]) == (7, day(0), day(8))
    split = by_kind(res, "SPLIT")[0]
    assert (split["new_eff"], split["new_exp"], split["price"], split["copy_of"]) == (day(20), day(120), 10.0, 7)


def test_existing_ending_inside_is_ended_day_before():
    res = d.plan_item([line(day(0), day(15), lid=7)], [setc(day(10), day(40))])
    assert kinds(res) == ["ADD", "END"]
    assert by_kind(res, "END")[0]["new_exp"] == day(9)


def test_existing_inside_new_dates_is_deleted():
    res = d.plan_item([line(day(12), day(20), lid=7)], [setc(day(10), day(40))])
    assert kinds(res) == ["ADD", "DELETE"]
    assert by_kind(res, "DELETE")[0]["line_id"] == 7


def test_existing_starting_inside_running_after_is_moved():
    res = d.plan_item([line(day(20), day(60), lid=7)], [setc(day(10), day(40))])
    assert kinds(res) == ["ADD", "MOVE"]
    m = by_kind(res, "MOVE")[0]
    assert (m["new_eff"], m["new_exp"]) == (day(41), day(60))


def test_non_overlapping_lines_untouched():
    res = d.plan_item([line(day(-30), day(-1), lid=7), line(day(50), day(60), lid=8)],
                      [setc(day(0), day(30))])
    assert kinds(res) == ["ADD"]


def test_same_price_already_covering_is_kept():
    res = d.plan_item([line(day(0), day(60), price=9.0, lid=7)], [setc(day(10), day(20), price=9.0)])
    assert kinds(res) == ["KEEP"]


def test_same_price_but_other_mode_is_a_change():
    res = d.plan_item([line(day(0), day(60), price=9.0, lid=7, mode="E")], [setc(day(10), day(20), price=9.0)])
    assert "ADD" in kinds(res)


def test_two_promos_inside_one_long_deal():
    # long deal day0-day120; promos day10-19 and day40-49 -> old ends day9,
    # copies day20-39 and day50-120, both promos added.
    res = d.plan_item([line(day(0), day(120), lid=7)],
                      [setc(day(40), day(49), cid=2), setc(day(10), day(19), cid=1)])
    assert kinds(res) == ["ADD", "ADD", "END", "SPLIT", "SPLIT"]
    spans = sorted((a["new_eff"], a["new_exp"], a["price"]) for a in res.actions
                   if a["action"] in ("ADD", "SPLIT"))
    assert spans == [(day(10), day(19), 9.0), (day(20), day(39), 10.0),
                     (day(40), day(49), 9.0), (day(50), day(120), 10.0)]
    # every day covered by exactly one line
    final = sorted((l.eff, l.exp) for l in res.lines)
    for (a0, a1), (b0, b1) in zip(final, final[1:]):
        assert a1 < b0


def test_end_on_date():
    res = d.plan_item([line(day(-10), day(60), lid=7), line(day(70), day(90), lid=8)],
                      [d.ItemChange("END", day(5))])
    assert kinds(res) == ["DELETE", "END"]
    assert by_kind(res, "END")[0]["new_exp"] == day(5)
    assert by_kind(res, "DELETE")[0]["line_id"] == 8


def test_stop_early_whole_item_removes_every_later_deal():
    """2026-12-08, SHO24D 120: every deal ticked, Stop early with last day
    08 Dec. One whole-item END (no line number) leaves the 08 Dec deal and
    removes the 09 Dec, 10-20 Dec and 21 Dec - 08 Jan deals."""
    dec = lambda n: date(2026, 12, n)  # noqa: E731
    existing = [line(dec(8), dec(8), lid=118526), line(dec(9), dec(9), lid=118525),
                line(dec(10), dec(20), lid=118527), line(dec(21), date(2027, 1, 8), lid=118522)]
    res = d.plan_item(existing, [d.ItemChange("END", dec(8))])
    assert kinds(res) == ["DELETE", "DELETE", "DELETE"]
    assert sorted(a["line_id"] for a in res.actions) == [118522, 118525, 118527]


def _sho24d_120():
    dec = lambda n: date(2026, 12, n)  # noqa: E731
    return dec, [line(dec(8), dec(8), 10.5, lid=118528), line(dec(9), dec(10), 11.50532, lid=118540),
                 line(dec(11), dec(20), 11.0, lid=118530), line(dec(21), date(2027, 1, 10), 10.99, lid=118527)]


def test_stop_early_two_ticked_deals_of_one_item_only():
    """2026-12-08: one line per ticked deal. SHO24D 120, 09-10 and 11-20 Dec
    ticked, Stop early on 08 Dec: both removed; 08 Dec and 21 Dec stay."""
    dec, existing = _sho24d_120()
    res = d.plan_item(existing, [d.ItemChange("END", dec(8), line_id=118540, change_id=1),
                                 d.ItemChange("END", dec(8), line_id=118530, change_id=2)])
    assert kinds(res) == ["DELETE", "DELETE"]
    assert sorted(a["line_id"] for a in res.actions) == [118530, 118540]


def test_edit_two_ticked_deals_of_one_item():
    """Two adjacent deals re-priced in one load: each replaced on its own
    dates; the unticked ones untouched."""
    dec, existing = _sho24d_120()
    res = d.plan_item(existing, [
        d.ItemChange("SET", dec(9), dec(10), 11.2, "I", 1, 118540),
        d.ItemChange("SET", dec(11), dec(20), 10.8, "I", 2, 118530)])
    assert kinds(res) == ["ADD", "ADD", "DELETE", "DELETE"]
    adds = sorted((a["new_eff"], a["new_exp"], a["price"]) for a in by_kind(res, "ADD"))
    assert adds == [(dec(9), dec(10), 11.2), (dec(11), dec(20), 10.8)]
    assert sorted(a["line_id"] for a in by_kind(res, "DELETE")) == [118530, 118540]


def test_end_with_nothing_running_is_noted():
    res = d.plan_item([line(day(-30), day(-1), lid=7)], [d.ItemChange("END", day(0), change_id=5)])
    assert kinds(res) == ["NONE"]


def test_end_then_new_price_later():
    res = d.plan_item([line(day(-10), day(60), lid=7)],
                      [d.ItemChange("END", day(5)), setc(day(30), day(40))])
    assert kinds(res) == ["ADD", "END"]


def test_lines_without_existing_id_never_produce_updates():
    res = d.plan_item([], [setc(day(0), day(60), cid=1), d.ItemChange("END", day(20))])
    assert kinds(res) == ["ADD"]
    assert res.actions[0]["new_exp"] == day(20)


# -- extending a deal (live, 2026-12-14: MAK391 011 R27,50 23 Nov - 11 Dec) -------------

NOV23, DEC11, DEC14, JAN10 = date(2026, 11, 23), date(2026, 12, 11), date(2026, 12, 14), date(2027, 1, 10)


def edit(eff, exp, price=27.5, lid=7):
    return d.ItemChange("SET", eff, exp, price, "I", 100, lid)


def test_extension_keeps_the_deal_and_its_start():
    # The load as drafted on 11 Dec (From = that day), approved on 14 Dec.
    res = d.plan_item([line(NOV23, DEC11, 27.5, lid=7)], [edit(DEC11, JAN10)], today=DEC14)
    assert kinds(res) == ["END"]                                   # a new To date on the same line, no new deal
    a = res.actions[0]
    assert (a["line_id"], a["new_eff"], a["new_exp"]) == (7, NOV23, JAN10)
    assert (a["past_from"], a["past_to"]) == (date(2026, 12, 12), date(2026, 12, 13))   # covered, already past


def test_extension_from_the_deals_own_start():
    # As the editor now loads it: From = the deal's start.
    res = d.plan_item([line(NOV23, DEC11, 27.5, lid=7)], [edit(NOV23, JAN10)], today=DEC14)
    assert kinds(res) == ["END"] and res.actions[0]["new_eff"] == NOV23


def test_extending_a_running_deal_has_no_past_days():
    res = d.plan_item([line(NOV23, DEC14, 27.5, lid=7)], [edit(NOV23, JAN10)], today=DEC14)
    assert kinds(res) == ["END"] and "past_from" not in res.actions[0]


def test_extension_ends_a_later_deal_it_now_overlaps():
    later = line(date(2026, 12, 20), date(2026, 12, 31), 25.0, lid=8)
    res = d.plan_item([line(NOV23, DEC14, 27.5, lid=7), later], [edit(NOV23, JAN10)], today=DEC14)
    assert by_kind(res, "DELETE")[0]["line_id"] == 8               # inside the extension: removed


def test_a_new_price_on_an_old_deal_starts_today():
    res = d.plan_item([line(NOV23, date(2026, 12, 20), 27.5, lid=7)], [edit(NOV23, JAN10, price=26.0)], today=DEC14)
    assert kinds(res) == ["ADD", "END"]
    assert by_kind(res, "END")[0]["new_exp"] == date(2026, 12, 13)    # old price up to yesterday
    assert by_kind(res, "ADD")[0]["new_eff"] == DEC14                 # new price from today, never the past


def test_a_late_save_of_an_edit_load_isnt_refused_for_its_header():
    # Deal load #14: drafted 11 Dec (header From 11 Dec, not shown), saved on
    # approval 14 Dec with a line's From moved to 14 Dec. Used to be refused.
    assert d.header_dates_error("EDIT", DEC11, JAN10, DEC14) is None
    assert d.header_dates_error("EDIT", JAN10, DEC11, DEC14)                  # backwards is still wrong
    assert d.header_dates_error(None, DEC11, JAN10, DEC14) == "can't start in the past"   # new deals: unchanged


def test_moving_the_from_to_today_on_an_ended_deal():
    # What was tried on 14 Dec: same price, From 14 Dec, To 10 Jan. Continues
    # the deal? No (gap 12-13 Dec): a new deal from today, the old one untouched.
    assert d.validate_change_dates("SET", DEC14, JAN10, DEC14, line_id=7) is None
    res = d.plan_item([line(NOV23, DEC11, 27.5, lid=7)], [edit(DEC14, JAN10)], today=DEC14)
    assert kinds(res) == ["ADD"] and res.actions[0]["new_eff"] == DEC14


def test_editing_an_existing_deal_may_keep_a_past_start():
    assert d.validate_change_dates("SET", NOV23, JAN10, DEC14, line_id=7) is None
    assert d.validate_change_dates("SET", NOV23, DEC11, DEC14, line_id=7) == "the To date is in the past"
    assert d.validate_change_dates("SET", NOV23, JAN10, DEC14) == "can't start in the past"   # a NEW deal still can't


# -- validation ------------------------------------------------------------------------

def test_dates_validation():
    today = date(2026, 11, 17)
    assert d.validate_change_dates("SET", today, today, today) is None
    assert d.validate_change_dates("SET", today - timedelta(days=1), today, today)
    assert d.validate_change_dates("SET", today, today - timedelta(days=1), today)
    assert d.validate_change_dates("END", today - timedelta(days=1), None, today) is None
    assert d.validate_change_dates("END", today - timedelta(days=2), None, today)


def test_overlapping_sets_detected():
    assert d.overlapping_sets([setc(day(0), day(10)), setc(day(10), day(20))])
    assert not d.overlapping_sets([setc(day(0), day(10)), setc(day(11), day(20))])


def test_contract_name_cut_to_evolution_length():
    assert len(d.contract_name("X" * 60)) == 40


# -- one ticked deal (line_id), 2026-12-07 -------------------------------------

def _three():
    # 003 in SHO23D: a running deal, then two later ones
    return [line(day(-2), day(1), lid=1), line(day(2), day(10), lid=2), line(day(11), day(11), lid=3)]


def test_stop_one_running_deal_leaves_the_later_ones():
    res = d.plan_item(_three(), [d.ItemChange("END", day(0), line_id=1)])
    assert kinds(res) == ["END"]
    assert res.actions[0]["line_id"] == 1 and res.actions[0]["new_exp"] == day(0)


def test_delete_one_later_deal_leaves_the_others():
    res = d.plan_item(_three(), [d.ItemChange("END", day(-1), line_id=2)])
    assert kinds(res) == ["DELETE"]
    assert res.actions[0]["line_id"] == 2


def test_stop_a_deal_that_already_ends_is_noted():
    res = d.plan_item(_three(), [d.ItemChange("END", day(1), line_id=1)])
    assert kinds(res) == ["NONE"]


def test_edit_price_of_one_running_deal_from_today():
    # the running deal ends yesterday (past deliveries keep it); the new price runs to its end
    res = d.plan_item(_three(), [d.ItemChange("SET", day(0), day(1), 8.0, "I", 100, line_id=1)])
    assert kinds(res) == ["ADD", "END"]
    assert by_kind(res, "END")[0]["new_exp"] == day(-1)
    assert by_kind(res, "ADD")[0]["new_eff"] == day(0) and by_kind(res, "ADD")[0]["new_exp"] == day(1)


def test_shorten_a_later_deal_in_place_and_leave_no_old_piece():
    # Same price, same start: the deal itself gets the new To date (2026-12-14;
    # was delete + add a copy, the same result with an extra line).
    res = d.plan_item(_three(), [d.ItemChange("SET", day(2), day(5), 10.0, "I", 100, line_id=2)])
    assert kinds(res) == ["END"]
    a = res.actions[0]
    assert (a["line_id"], a["new_eff"], a["new_exp"]) == (2, day(2), day(5))


def test_edit_with_nothing_changed_keeps_it():
    res = d.plan_item(_three(), [d.ItemChange("SET", day(2), day(10), 10.0, "I", 100, line_id=2)])
    assert kinds(res) == ["KEEP"]
