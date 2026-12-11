"""Shoprite EDI orders go through the SAME Order Import checks as a PDF.

A real order from Shoprite QA (fixtures/shoprite_qa_orders_20261209.json,
order 1223156442 for USAVE MHINGA, store 15744) is mapped to a ParsedOrder
and run through validate_import. Next to it, a PDF-shaped order with the
same lines (built from the flat rows the way the Boxer parser fills a line:
units, unit prices, pack, line amounts, VAT) is run through the same
function. Apart from the duplicate rule (blocking for EDI only, user's call
2026-12-09) the verdicts must be identical, line for line.

DB-facing helpers are monkeypatched like tests/test_order_import.py.
"""
import json
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import auth
import main
import schemas
from database import get_db
from routers import order_import as router_mod
from services.order_import import store as import_store
from services.order_import import validate as v
from services.order_import.models import ItemMapping, PackFix
from services.order_import.parsers import ParsedLine, ParsedOrder
from services.shoprite_edi import inbox as edi_inbox
from services.shoprite_edi.mapping import flatten_orders, orders_in, to_parsed_order

QA_FILE = Path(__file__).parent / "fixtures" / "shoprite_qa_orders_20261209.json"
ORDER_NO = "1223156442"
CUSTOMER = {
    "account": "SHO500", "name": "SHOPRITE USAVE MHINGA - 15744", "dclink": 500,
    "store_code": "15744", "corp_group": "Checkers", "def_tax_type_id": None,
}
SCOPE = "GROUP:Checkers"


@pytest.fixture(scope="module")
def qa_message():
    # The 5 MB QA download is kept out of git (Shoprite's data): skip without it.
    if not QA_FILE.exists():
        pytest.skip("Shoprite QA download (fixtures/shoprite_qa_orders_20261209.json) isn't in this copy")
    return json.loads(QA_FILE.read_text(encoding="utf-8"))


@pytest.fixture
def raw_order(qa_message):
    return next(o for o in orders_in(qa_message)
                if o["orderIdentificationField"]["entityIdentificationField"] == ORDER_NO)


@pytest.fixture
def edi(raw_order):
    return to_parsed_order(raw_order, "441501")


@pytest.fixture
def pdf(qa_message):
    """The same order as a PDF parser would hand it over (Boxer-style line:
    Qty (Unit), UnitCost excl / incl, Size, line Exclusive / VAT / Inclusive)."""
    rows = [r for r in flatten_orders(qa_message) if r["order_number"] == ORDER_NO]
    lines = []
    for i, r in enumerate(rows, start=1):
        size, packs = float(r["size"]), float(r["qty"])
        units = packs * size
        excl, incl = float(r["line_total_excl_vat"]), float(r["line_total_incl_vat"])
        lines.append(ParsedLine(
            line_no=i, item_code=r["buyer_item_id"], barcode=r["gtin"][1:],
            description=r["description"], qty=units, pack_size=size, pack_qty=packs,
            unit_excl=round(excl / units, 4), unit_incl=round(incl / units, 4),
            vat_rate=round((incl - excl) / excl * 100, 1), line_excl=excl,
            line_vat=round(incl - excl, 2), line_incl=incl,
        ))
    return ParsedOrder(
        format_name="BOXER", retailer="Checkers", order_no=ORDER_NO,
        order_date=date(2026, 11, 9), delivery_from=date(2026, 11, 10),
        delivery_to=date(2026, 11, 10), store_code="15744", store_name="USAVE MHINGA",
        lines=lines, total_qty=sum(l.qty for l in lines),
        total_excl=round(sum(l.line_excl for l in lines), 2),
        total_vat=round(sum(l.line_vat for l in lines), 2),
        total_incl=round(sum(l.line_incl for l in lines), 2),
    )


def _stock(line_no: int) -> str:
    return f"9{line_no:02d}"


@pytest.fixture
def evo(monkeypatch, edi):
    """Evolution for SHO500: Shoprite's article numbers mapped once for the
    Checkers group; our price = Shoprite's unit price (to the cent); our pack
    = their case. Tests change single items to create problems."""
    by_stock = {_stock(l.line_no): l for l in edi.lines}
    state = {
        "mappings": [
            ItemMapping(id=l.line_no, scope=SCOPE, customer_account="SHO500",
                        supplier_code="", item_code=l.item_code, stock_code=_stock(l.line_no))
            for l in edi.lines
        ],
        "duplicates": [], "pending": [], "pack_fixes": [], "our_pack": {}, "price": {},
    }

    def stock_info(db, codes):
        out = {}
        for c in codes:
            l = by_stock.get(c)
            if l is None:
                continue
            out[c.upper()] = {
                "code": c, "description": f"Item {c}", "is_whse_item": True,
                "tax_type_id": 1 if l.vat_rate else 2,
                "pack_size": state["our_pack"].get(c, int(l.pack_size or 1)),
                "warehouse_codes": ["01.HOF_MAK"],
            }
        return out

    def prices(db, account, codes, as_of, warehouse_code=None):
        out = {}
        for c in codes:
            l = by_stock[c]
            excl, incl = state["price"].get(c, (round(l.unit_excl, 2), round(l.unit_incl, 2)))
            out[c] = schemas.CustomerPrice(stock_code=c, excl_price=excl, incl_price=incl,
                                           source="Price List")
        return out

    monkeypatch.setattr(v, "is_corporate_customer", lambda db, a: True)
    monkeypatch.setattr(v, "load_mappings", lambda db, scope: state["mappings"] if scope == SCOPE else [])
    monkeypatch.setattr(v, "load_pack_fixes", lambda db, scope: state["pack_fixes"] if scope == SCOPE else [])
    monkeypatch.setattr(v, "_stock_info", stock_info)
    monkeypatch.setattr(v, "resolve_customer_prices", prices)
    monkeypatch.setattr(v, "_tax_rates", lambda db, ids: {1: 15.0, 2: 0.0})
    monkeypatch.setattr(v, "_duplicate_orders", lambda db, dc, ext: state["duplicates"])
    monkeypatch.setattr(v, "_customers_with_store_code", lambda db, code: [])
    monkeypatch.setattr(v, "_pending_reviews", lambda db, acc, po: state["pending"])
    return state


def _run(doc, **kw):
    return v.validate_import(None, dict(CUSTOMER), doc, date(2026, 11, 10), "01.HOF_MAK",
                             kw.get("overrides"), kw.get("supervisor", False),
                             kw.get("pack_decisions"), kw.get("removed"))


def _verdict(r):
    """Everything the screen shows, minus the document itself."""
    return {
        "lines": [l.model_dump() for l in r.lines],
        "totals": r.totals.model_dump(),
        "issues": [(i.code, i.blocking) for i in r.issues],
        "store_check": r.store_check,
        "can_create": r.can_create,
        "can_submit_review": r.can_submit_review,
    }


# ---------------------------------------------------------------------------
# EDI vs PDF: the same verdict
# ---------------------------------------------------------------------------

def test_mapped_qa_order_matches_the_pdf_shape(edi, pdf):
    """The EDI mapping gives the same lines a PDF parser would."""
    keys = ("item_code", "barcode", "qty", "pack_size", "pack_qty", "unit_excl",
            "unit_incl", "vat_rate", "line_excl", "line_vat", "line_incl")
    assert len(edi.lines) == len(pdf.lines) == 11
    for a, b in zip(edi.lines, pdf.lines):
        assert {k: getattr(a, k) for k in keys} == pytest.approx({k: getattr(b, k) for k in keys})
    assert (edi.total_qty, edi.total_incl) == pytest.approx((pdf.total_qty, pdf.total_incl))
    assert edi.store_code == pdf.store_code == "15744"


def test_clean_order_can_be_created_same_as_pdf(evo, edi, pdf):
    r_edi, r_pdf = _run(edi), _run(pdf)
    assert r_edi.can_create and r_pdf.can_create
    assert _verdict(r_edi) == _verdict(r_pdf)
    assert r_edi.store_check == "MATCH"
    assert r_edi.totals.agrees
    maas = r_edi.lines[0]
    assert (maas.stock_code, maas.qty, maas.doc_pack_size, maas.unit_incl) == ("901", 48, 12, 28.10)
    assert maas.match_source == "MAPPING"


def test_every_problem_shows_the_same_for_edi_and_pdf(evo, edi, pdf):
    # Ours above Shoprite's price on 901 (maas 2 L) -> needs review.
    evo["price"]["901"] = (31.80, 31.80)
    # Our crate 6 vs their case 5 on 904 (1 x 5 units) -> rounds to 0: pick one.
    evo["our_pack"]["904"] = 6
    # Our crate 4 vs their 10 on 907 (2 x 10 = 20 units) -> rounded down to 20 (whole).
    evo["our_pack"]["907"] = 4
    # Line 11 not mapped yet.
    evo["mappings"] = [m for m in evo["mappings"] if m.stock_code != "911"]

    r_edi, r_pdf = _run(edi), _run(pdf)
    assert _verdict(r_edi) == _verdict(r_pdf)

    status = {l.line_no: l.status for l in r_edi.lines}
    assert status[1] == "PRICE_MISMATCH" and r_edi.lines[0].needs_review
    assert status[4] == "PACK_MISMATCH" and r_edi.lines[3].pack_blocks
    assert status[7] == "OK" and r_edi.lines[6].pack_conflict
    assert status[11] == "UNMATCHED"
    assert not r_edi.can_create
    assert ("LINES", True) in _verdict(r_edi)["issues"]


def test_pack_decision_and_supervisor_price_work_the_same(evo, edi, pdf):
    evo["price"]["901"] = (31.80, 31.80)
    evo["our_pack"]["904"] = 6
    kw = dict(overrides={1: 28.10}, supervisor=True, pack_decisions={4: "ONE_CRATE"})
    r_edi, r_pdf = _run(edi, **kw), _run(pdf, **kw)
    assert _verdict(r_edi) == _verdict(r_pdf)
    assert r_edi.can_create
    assert r_edi.lines[0].price_choice == "PO"
    assert r_edi.lines[3].qty == 6 and r_edi.lines[3].pack_decision == "ONE_CRATE"


def test_vat_check_runs_on_edi_lines(evo, edi):
    """Shoprite sends incl AND excl, so the line's VAT is checked (vat_known)."""
    assert all(l.vat_known for l in edi.lines)
    bad = edi.model_copy(deep=True)
    bad.lines[0].vat_rate = 15.0          # maas is zero-rated in Evolution
    r = _run(bad)
    assert r.lines[0].status == "VAT_MISMATCH"


def test_store_mismatch_blocks_edi(evo, edi):
    r = v.validate_import(None, {**CUSTOMER, "account": "USA238", "store_code": "99999"},
                          edi, date(2026, 11, 10), "01.HOF_MAK")
    assert r.store_check == "MISMATCH" and not r.can_create


# ---------------------------------------------------------------------------
# Duplicates: blocking for EDI only
# ---------------------------------------------------------------------------

def test_duplicate_blocks_edi_but_only_warns_for_pdf(evo, edi, pdf):
    # The current Checkers EDI already created it (dev DB: 01.HOFSO894422).
    evo["duplicates"] = ["01.HOFSO894422"]
    r_edi, r_pdf = _run(edi), _run(pdf)
    dup_edi = next(i for i in r_edi.issues if i.code == "DUPLICATE")
    dup_pdf = next(i for i in r_pdf.issues if i.code == "DUPLICATE")
    assert dup_edi.blocking and not dup_pdf.blocking
    assert "01.HOFSO894422" in dup_edi.message
    assert not r_edi.can_create and r_pdf.can_create
    assert r_edi.duplicate_orders == ["01.HOFSO894422"]
    # Everything else is the same.
    assert _verdict(r_edi)["lines"] == _verdict(r_pdf)["lines"]


# ---------------------------------------------------------------------------
# Fixes saved for an item work for EDI and PDF orders of the group
# ---------------------------------------------------------------------------

def test_mapping_by_article_number_matches_edi_and_pdf(evo, edi, pdf):
    m = v.find_mapping(evo["mappings"], edi.lines[5].supplier_code, edi.lines[5].item_code)
    assert m.stock_code == "906"
    # A PDF line that prints the same article number (and a supplier code of
    # ours) still finds the mapping by item code.
    assert v.find_mapping(evo["mappings"], "", pdf.lines[5].item_code).stock_code == "906"
    assert v.mapping_scope(CUSTOMER) == SCOPE


def test_pack_fix_on_their_item_applies_to_edi(evo, edi):
    """A supervisor's correction of Shoprite's case for an item (saved per
    group + their item + printed case) re-reads the EDI line."""
    hyjo = edi.lines[1]                   # 2 x 6 = 12 units
    evo["pack_fixes"] = [PackFix(id=1, scope=SCOPE, supplier_code="", item_code=hyjo.item_code,
                                 doc_pack=6, pack=12)]
    evo["our_pack"]["902"] = 12
    r = _run(edi)
    line = r.lines[1]
    assert line.pack_fix == "CORRECTED"
    assert line.qty == 24 and line.doc_qty_printed == 12


def test_every_qa_order_validates_without_errors(evo, qa_message):
    """All 40 real QA orders go through validate_import (lines not mapped
    for other orders' items simply show UNMATCHED)."""
    for raw in orders_in(qa_message):
        doc = to_parsed_order(raw, "441501")
        r = v.validate_import(None, {**CUSTOMER, "store_code": doc.store_code}, doc,
                              doc.delivery_from, "01.HOF_MAK")
        assert r.store_check == "MATCH"
        assert not any(i.code in ("DOCUMENT", "PARSE_TOTALS") for i in r.issues)
        assert all(l.status != "PARSE_ERROR" for l in r.lines)


# ---------------------------------------------------------------------------
# Create: rebuilt from the stored JSON, recorded as SHOPRITE_EDI
# ---------------------------------------------------------------------------

RIGHTS_EXTRA = {"extra": frozenset()}


@pytest.fixture
def client(monkeypatch, raw_order):
    main.app.dependency_overrides[get_db] = lambda: object()
    main.app.dependency_overrides[auth.get_current_user] = lambda: "tester"
    main.app.dependency_overrides[auth.get_current_user_role] = lambda: "AGENT"
    # An agent an admin gave the EDI Orders right (not in the defaults).
    main.app.dependency_overrides[auth.get_current_rights] = (
        lambda: auth.effective_rights("AGENT") | RIGHTS_EXTRA["extra"]
    )
    RIGHTS_EXTRA["extra"] = frozenset({"orders.edi"})
    monkeypatch.setattr(router_mod, "load_customer", lambda db, a: dict(CUSTOMER))
    monkeypatch.setattr(router_mod, "_default_warehouse_for", lambda db, u: "01.HOF_MAK")
    stored = {
        77: {"cFileName": f"Shoprite {ORDER_NO}.json", "cCustomerAccount": None,
             "cPONumber": ORDER_NO, "cOrderNum": None,
             "bData": edi_inbox.order_document_bytes(raw_order)},
    }

    def get_document(db, doc_id, with_data=True):
        d = stored.get(doc_id)
        if d is None:
            return None
        return d if with_data else {k: x for k, x in d.items() if k != "bData"}

    monkeypatch.setattr(import_store, "get_document", get_document)
    monkeypatch.setattr(import_store, "link_document", lambda *a, **k: None)
    yield TestClient(main.app)
    main.app.dependency_overrides.clear()


def _body(doc):
    return {
        "customer_account": "SHO500", "document": doc.model_dump(mode="json"),
        "delivery_date": "2026-11-10", "order_date": "2026-11-09", "dates_confirmed": True,
    }


def test_create_rebuilds_from_stored_json_and_records_shoprite_edi(client, evo, edi, monkeypatch):
    captured = {}
    monkeypatch.setattr(router_mod, "place_order", lambda order, **k: (
        captured.update(order=order) or schemas.SalesOrderCreateResponse(order_no="SO9")))
    monkeypatch.setattr(router_mod, "log_price_decisions", lambda *a, **k: 0)
    tampered = edi.model_copy(deep=True)
    tampered.document_id = 77
    tampered.lines[0].qty = 480           # the client can't change what Shoprite sent
    tampered.lines = tampered.lines[:3]
    r = client.post("/api/order-import/create", json=_body(tampered))
    assert r.status_code == 201, r.text
    order = captured["order"]
    assert order.source == "SHOPRITE_EDI"
    assert order.external_order == ORDER_NO
    assert len(order.lines) == 11
    assert order.lines[0].quantity == 48


def test_edi_document_cant_be_passed_off_as_a_pdf(client, evo, edi, monkeypatch):
    """Relabelled as a Boxer PDF, it's still the stored Shoprite order: the
    duplicate still blocks."""
    evo["duplicates"] = ["01.HOFSO894422"]
    placed = []
    monkeypatch.setattr(router_mod, "place_order", lambda *a, **k: placed.append(1))
    disguised = edi.model_copy(update={"format_name": "BOXER", "document_id": 77})
    r = client.post("/api/order-import/create", json=_body(disguised))
    assert r.status_code == 400
    assert "Already in Evolution: 01.HOFSO894422" in r.json()["detail"]
    assert placed == []


def test_edi_orders_need_the_edi_right(client, evo, edi, monkeypatch):
    """Without orders.edi an EDI order can't be checked, created or opened,
    even by someone who may import PDFs."""
    RIGHTS_EXTRA["extra"] = frozenset()
    placed = []
    monkeypatch.setattr(router_mod, "place_order", lambda *a, **k: placed.append(1))
    doc = edi.model_copy(update={"document_id": 77})
    assert client.post("/api/order-import/validate", json=_body(doc)).status_code == 403
    assert client.post("/api/order-import/create", json=_body(doc)).status_code == 403
    assert client.post("/api/order-import/documents/77/link").status_code == 403
    assert placed == []


def test_edi_order_without_stored_json_is_refused(client, evo, edi):
    r = client.post("/api/order-import/validate", json=_body(edi.model_copy(update={"document_id": None})))
    assert r.status_code == 400
    assert "stored JSON" in r.json()["detail"]
