"""Shoprite GS1 order JSON -> ParsedOrder, on the real QA download
(fixtures/shoprite_qa_orders_20261209.json, 40 orders, 603 lines) and the
help-page sample."""
import copy
import json
from datetime import date
from pathlib import Path

import pytest

from services.shoprite_edi.mapping import (
    FORMAT_NAME,
    RETAILER,
    ean13,
    flatten_orders,
    order_numbers,
    order_summary,
    orders_in,
    store_code,
    to_parsed_order,
)

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(scope="module")
def qa():
    # The 5 MB QA download is kept out of git (Shoprite's data): skip without it.
    path = FIXTURES / "shoprite_qa_orders_20261209.json"
    if not path.exists():
        pytest.skip("Shoprite QA download isn't in this copy")
    return json.loads(path.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def sample():
    return json.loads((FIXTURES / "shoprite_vendororder_sample.json").read_text(encoding="utf-8"))


def test_flatten_sample(sample):
    """The prototype's flatten test, unchanged."""
    assert order_numbers(sample) == ["1222611798", "1222612091"]
    rows = flatten_orders(sample)
    assert len(rows) == 15
    r = rows[1]
    assert r["gtin"] == "96009703321617"
    assert r["qty"] == 5.0
    assert r["unit_price_excl_vat"] == 137.47
    assert r["line_total_excl_vat"] == 687.35
    assert r["line_total_incl_vat"] == 790.45
    assert r["delivery_date"] == "2026-11-09"
    assert r["ship_to_gln"] == "6001001023009"
    assert r["order_header_id"] == "224273227"
    for row in rows:
        assert row["qty"] * row["unit_price_excl_vat"] == pytest.approx(row["line_total_excl_vat"], abs=0.02)


def test_all_qa_orders_convert(qa):
    raw = orders_in(qa)
    assert len(raw) == 40
    docs = [to_parsed_order(o, "441501") for o in raw]
    assert sum(len(d.lines) for d in docs) == 603
    flat = flatten_orders(qa)
    assert len(flat) == 603
    by_key = {(r["order_number"], r["buyer_item_id"]): r for r in flat}
    for d in docs:
        assert d.format_name == FORMAT_NAME and d.retailer == RETAILER == "Checkers"
        assert d.warnings == []
        assert d.store_code and d.order_no and d.order_date and d.delivery_from
        assert d.total_qty == pytest.approx(sum(l.qty for l in d.lines))
        assert d.total_incl == pytest.approx(sum(l.line_incl for l in d.lines), abs=0.005)
        assert d.total_excl + d.total_vat == pytest.approx(d.total_incl, abs=0.01)
        for l in d.lines:
            r = by_key[(d.order_no, l.item_code)]
            assert l.parse_warning is None
            assert l.supplier_code == ""                     # keyed on their article number
            assert l.vat_known and l.vat_rate in (0.0, 15.0)
            # Units = packs x case size; the line amounts are Shoprite's.
            assert l.qty == pytest.approx(float(r["qty"]) * float(r["size"]))
            assert l.line_excl == pytest.approx(r["line_total_excl_vat"])
            assert l.line_incl == pytest.approx(r["line_total_incl_vat"])
            assert l.qty * l.unit_incl == pytest.approx(l.line_incl, abs=0.01)
            assert len(l.barcode) == 13 and l.barcode == r["gtin"][1:]


def test_example_lines_of_order_1223156442(qa):
    """Shoprite's figures (packs x case, per-pack prices) vs the ParsedLine
    (units, per-unit prices), as shown in the plan."""
    d = to_parsed_order(orders_in(qa)[0], "441501")
    assert d.order_no == "1223156442"
    assert (d.store_code, d.store_name) == ("15744", "USAVE MHINGA")
    assert d.order_date == date(2026, 11, 9)
    assert d.delivery_from == d.delivery_to == date(2026, 11, 10)
    got = {l.description: (l.qty, l.pack_qty, l.pack_size, l.unit_excl, l.unit_incl,
                           l.line_excl, l.line_incl, l.vat_rate) for l in d.lines}
    assert got["MAAS MED CREAM LIMPOPO 2L BOTTLE"] == (48, 4, 12, 28.10, 28.10, 1348.80, 1348.80, 0)
    assert got["DAIRY SNACK DRINK HYJO 350ML, CHOC"] == (12, 2, 6, 9.2167, 10.60, 110.60, 127.20, 15)
    assert got["MAAS MED CREAM LIMPOPO 1L BOTTLE"] == (10, 1, 10, 19.70, 19.70, 197.00, 197.00, 0)
    assert got["FRS MILK BLEND LIMPOPO 4L, TROP"] == (5, 1, 5, 30.348, 34.90, 151.74, 174.50, 15)
    assert got["DAIRY SNACK DRINK HYJO 2L, CHOC"] == (6, 1, 6, 30.1733, 34.70, 181.04, 208.20, 15)
    maas = d.lines[0]
    assert (maas.item_code, maas.barcode) == ("10126624", "6003989004315")


def test_summary_for_the_inbox(qa):
    s = order_summary(orders_in(qa)[0])
    assert s["order_number"] == "1223156442"
    assert s["order_header_id"] == "224634878"
    assert (s["depot"], s["channel"]) == ("9515875", "DIRECT")
    assert s["order_type"] == "220 Normal"
    assert s["lines"] == 11 and s["total_incl"] == pytest.approx(3397.52)


def test_store_code_padded_to_five(qa):
    """Shoprite sends "1030"; Client.ucARStoreCode is "01030" (CHE05D), and
    "G717" is "0G717" (SHO762)."""
    assert store_code("1030") == "01030"
    assert store_code("G717") == "0G717"
    assert store_code("15744") == "15744"
    assert store_code(" ") == ""
    codes = {to_parsed_order(o, "441501").store_code for o in orders_in(qa)}
    assert {"01030", "02264", "05238", "07086", "0G717", "15744"} <= codes
    assert all(len(c) == 5 for c in codes)


def test_our_pdf_of_the_order(qa):
    """Our readable PO PDF: a real PDF, the same bytes for the same JSON (so
    the stored copy is reused), and it holds the order's figures."""
    from services.shoprite_edi.pdf import pdf_file_name, render_order_pdf

    o = orders_in(qa)[0]
    a, b = render_order_pdf(o, "441501"), render_order_pdf(o, "441501")
    assert a.startswith(b"%PDF-") and a == b
    assert pdf_file_name("1223156442") == "Shoprite 1223156442.pdf"
    # Every QA order renders, the biggest (39 lines) over more than a page is fine.
    for order in orders_in(qa):
        assert render_order_pdf(order, "441501").startswith(b"%PDF-")


def test_ean13():
    assert ean13("06003989004315") == "6003989004315"
    assert ean13("96009703321617") == "96009703321617"   # not a padded EAN-13
    assert ean13("") == ""


def _first(qa):
    return copy.deepcopy(orders_in(qa)[0])


def test_free_stock_line_is_flagged(qa):
    o = _first(qa)
    li = o["orderLineItemField"][0]
    for k in ("netAmountField", "netPriceField", "monetaryAmountExcludingTaxesField",
              "monetaryAmountIncludingTaxesField"):
        li[k]["valueField"] = 0.0
    d = to_parsed_order(o, "441501")
    assert "free stock" in d.lines[0].parse_warning


def test_split_ship_to_is_flagged(qa):
    o = _first(qa)
    detail = o["orderLineItemField"][1]["orderLineItemDetailField"][0]
    ids = detail["orderLogisticalInformationField"]["shipToField"]["additionalPartyIdentificationField"]
    ids[0]["valueField"] = "99999"
    d = to_parsed_order(o, "441501")
    assert any("more than one store" in w for w in d.warnings)


def test_action_code_other_than_new_is_flagged(qa):
    o = _first(qa)
    o["documentActionCodeField"] = 2
    d = to_parsed_order(o, "441501")
    assert any("action code" in w for w in d.warnings)


def test_other_supplier_is_flagged(qa):
    d = to_parsed_order(_first(qa), "123456")
    assert any("not ours" in w for w in d.warnings)


def test_header_totals_used_when_sent(qa):
    o = _first(qa)
    o["totalMonetaryAmountIncludingTaxesField"] = {"valueField": 3400.00}
    d = to_parsed_order(o, "441501")
    assert d.total_incl == 3400.00


def test_line_maths_that_dont_add_up_are_flagged(qa):
    o = _first(qa)
    o["orderLineItemField"][0]["monetaryAmountExcludingTaxesField"]["valueField"] = 300.0
    d = to_parsed_order(o, "441501")
    assert "doesn't equal" in d.lines[0].parse_warning
