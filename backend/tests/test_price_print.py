"""Phase 2 (2026-12-12): price list / deal print (services/price_print.py)
and Price Enquiry by item (services/price_enquiry.item_prices). DB-free."""
from datetime import date

import pytest
from fastapi import HTTPException

from services import deals as dl
from services import price_enquiry as pe
from services import price_lists as pl
from services import price_print as pp

MAK = {"whse": "01.HOF_MAK", "key": "MAK", "incl": 22.9885, "excl": 19.99}
POL_SAME = {**MAK, "whse": "01.HOF_POL", "key": "POL"}
POL_DIFF = {"whse": "01.HOF_POL", "key": "POL", "incl": 23.0, "excl": 20.0}


# -- warehouses: one line when the same, a line each when different ----------

def test_same_price_in_both_warehouses_is_one_line():
    assert pp.merge_warehouses([MAK, POL_SAME]) == [(["01.HOF_MAK", "01.HOF_POL"], MAK, False)]
    assert pp.whse_label(["01.HOF_MAK", "01.HOF_POL"]) == "MAK + POL"


def test_different_prices_are_a_line_each_marked():
    assert pp.merge_warehouses([MAK, POL_DIFF]) == [(["01.HOF_MAK"], MAK, True), (["01.HOF_POL"], POL_DIFF, True)]


def test_same_incl_but_different_excl_counts_as_different():
    assert len(pp.merge_warehouses([MAK, {**POL_SAME, "excl": 19.98}])) == 2


def test_one_warehouse_is_not_marked():
    assert pp.merge_warehouses([MAK]) == [(["01.HOF_MAK"], MAK, False)]
    assert pp.whse_label(["01.HOF_MAK"]) == "01.HOF_MAK"
    assert pp.merge_warehouses([]) == []


@pytest.mark.parametrize("x, s", [(22.9885, "22,9885"), (10, "10,00"), (1234.5, "1 234,50"),
                                  (33.33333, "33,33333"), (None, "")])
def test_prices_print_as_on_screen(x, s):
    assert pp.fmt_price(x) == s


# -- price list print --------------------------------------------------------

def _view(n_items=3):
    items = []
    for i in range(n_items):
        items.append({"stock_id": i, "code": f"{100 + i}", "description": f"Item {i}",
                      "item_group": "Yoghurt" if i % 2 else "Milk", "pack_size": 6.0, "tax_rate": 15.0,
                      "whse_prices": [MAK, POL_SAME]})
    items.append({"stock_id": 99, "code": "999", "description": "Not priced", "item_group": "Milk",
                  "pack_size": 1.0, "tax_rate": 0.0, "whse_prices": [{**MAK, "incl": 0, "excl": 0}]})
    items.append({"stock_id": 98, "code": "998", "description": "Differs", "item_group": "Juice",
                  "pack_size": 12.0, "tax_rate": 15.0, "whse_prices": [MAK, POL_DIFF]})
    return {"id": 10, "name": "Shoprite", "description": "Shoprite", "customers": 392, "items": items}


def _texts(d, rows):
    return [[pp.cell_text(c, v) for c, v in zip(d.columns, r)] for r in rows]


def test_price_list_doc_groups_by_category_and_skips_unpriced():
    d = pp.price_list_doc(_view(), [], "Limpopo Dairies", "Printed")
    assert [c.title for c in d.columns] == ["Code", "Description", "Whse", "Pack Size", "Unit Price (Excl)",
                                            "Unit Price (Incl)", "Pack Price (Excl)", "Pack Price (Incl)"]
    assert [g for g, _ in d.groups] == ["Juice", "Milk", "Yoghurt"]
    milk = dict(d.groups)["Milk"]
    assert [r[0] for r in milk] == ["100", "102"]                     # 999 (0,00) not printed
    # unit and pack of 6, excl and incl
    assert _texts(d, milk)[0][2:] == ["MAK + POL", "6", "19,99", "22,9885", "119,94", "137,931"]
    juice = dict(d.groups)["Juice"]
    assert [r[2] for r in juice] == ["01.HOF_MAK (differs)", "01.HOF_POL (differs)"]


def test_price_list_doc_category_filter():
    d = pp.price_list_doc(_view(), ["Milk"], "", "Printed")
    assert [g for g, _ in d.groups] == ["Milk"]


def test_print_is_landscape_and_repeats_the_header_on_every_page():
    pdf = pp.render(pp.price_list_doc(_view(200), [], "Limpopo Dairies", "Printed 12/12/2026 by NJ"))
    assert pdf[:4] == b"%PDF"
    import pdfplumber
    from io import BytesIO
    with pdfplumber.open(BytesIO(pdf)) as doc:
        assert doc.pages[0].width > doc.pages[0].height             # landscape
    from services.order_import.parsers import extract_pdf_pages  # pdfplumber, as Order Import
    pages = extract_pdf_pages(pdf)
    assert len(pages) > 2
    for t in pages:
        assert "Limpopo Dairies" in t and "Price list: Shoprite" in t and "Pack Price (Incl)" in t
    # Description once when an item has a line per warehouse.
    assert pages[0].count("Differs") == 1


def test_long_description_is_cut_to_its_column():
    v = _view(1)
    v["items"][0]["description"] = "A very long description " * 10
    from services.order_import.parsers import extract_pdf_pages
    pages = extract_pdf_pages(pp.render(pp.price_list_doc(v, [], "", "Printed")))
    assert "..." in pages[0]


def test_excel_has_real_numbers_and_dates():
    from io import BytesIO
    from openpyxl import load_workbook
    ws = load_workbook(BytesIO(pp.render_xlsx(pp.deal_doc(_contract(), date(2026, 12, 12), "Co", "Printed")))).active
    rows = list(ws.iter_rows(values_only=True))
    head = next(i for i, r in enumerate(rows) if r[0] == "Category")
    assert rows[head][1:] == ("Code", "Description", "Pack Size", "Deal Unit (Excl)", "Deal Unit (Incl)",
                              "Deal Pack (Excl)", "Deal Pack (Incl)", "From", "To")
    row = rows[head + 1]
    assert row[:4] == ("Juice", "305", "Apple 3L", 6)
    assert row[4] == pytest.approx(28.33333) and row[5] == pytest.approx(32.58332)
    assert row[8].date() == date(2026, 12, 10) and row[9].date() == date(2026, 12, 31)
    assert ws.auto_filter.ref == f"A{head + 1}:J{head + 2}"


# -- deal print --------------------------------------------------------------

def _contract():
    line = {"stock_code": "305", "description": "Apple 3L", "item_group": "Juice", "pack_size": 6.0,
            "tax_rate": 15.0, "eff": "2026-12-10", "exp": "2026-12-31", "price": 28.33333, "mode": "E"}
    return {"id": 7, "name": "BOX005 deals", "target_type": "CUSTOMER", "target_code": "BOX005",
            "target_name": "BOXER", "price_list": "Boxer", "on_hold": False,
            "deal_lines": [line, {**line, "stock_code": "120", "item_group": "Yoghurt", "price": 12.0,
                                  "mode": "I", "exp": "2026-12-01"}]}


def test_deal_doc_prices_as_charged_and_only_running_or_later():
    d = pp.deal_doc(_contract(), date(2026, 12, 12), "", "Printed")
    assert [g for g, _ in d.groups] == ["Juice"]                        # 120 expired 01/12
    row = _texts(d, dict(d.groups)["Juice"])[0]
    assert row[:3] == ["305", "Apple 3L", "6"]
    assert row[3] == "28,33333"                                         # the typed excl exactly
    assert row[4] == pp.fmt_price(dl.incl_excl(28.33333, "E", 15)[0]) == "32,58332"   # incl as charged
    assert row[5:7] == [pp.fmt_price(pp._pack(28.33333, 6)), pp.fmt_price(pp._pack(32.58332, 6))]
    assert row[7:] == ["10/12/2026", "31/12/2026"]
    assert "Customer: BOX005" in d.meta[0]


# -- Price Enquiry by item ---------------------------------------------------

class _Res:
    def __init__(self, rows):
        self.rows = rows

    def mappings(self):
        return self

    def all(self):
        return self.rows


class _Db:
    def __init__(self, prices=(), sched=(), deals=()):
        self.prices, self.sched, self.deals = list(prices), list(sched), list(deals)

    def execute(self, stmt, params=None):
        s = str(stmt)
        if "_etblPriceListPrices" in s:
            return _Res(self.prices)
        if "_tb_SOPriceChange" in s:
            return _Res(self.sched)
        if "_vw_SOActiveDeals" in s:
            return _Res(self.deals)
        return _Res([])


ITEMS = [{"stock_id": 1, "code": "120", "description": "Yog", "item_group": "Yoghurt", "pack_size": 10.0,
          "tax_rate": 15.0, "cost": None},
         {"stock_id": 2, "code": "124", "description": "Yog B", "item_group": "Yoghurt", "pack_size": 10.0,
          "tax_rate": 15.0, "cost": None},
         {"stock_id": 3, "code": "003", "description": "Milk", "item_group": "Milk", "pack_size": 7.0,
          "tax_rate": 0.0, "cost": None}]
LISTS = [{"id": 10, "name": "Shoprite", "description": "", "customers": 392},
         {"id": 8, "name": "Boxer", "description": "", "customers": 86},
         {"id": 22, "name": "Candy Kids", "description": "", "customers": 0}]


@pytest.fixture
def setup(monkeypatch):
    monkeypatch.setattr(dl, "_items", lambda db, stock_ids=None: ITEMS)
    monkeypatch.setattr(pl, "list_price_lists", lambda db: LISTS)


def _p(sid, lid, whse, incl, excl):
    return {"iStockID": sid, "iPriceListNameID": lid, "iWarehouseID": whse, "fInclPrice": incl, "fExclPrice": excl}


def test_item_prices_per_list_and_warehouse(setup):
    db = _Db(prices=[_p(1, 10, 49, 13.49, 11.73043), _p(1, 10, 48, 13.49, 11.73043),
                     _p(1, 8, 49, 0, 0), _p(1, 8, 49, 14.94, 12.99130),       # duplicate row: the priced one
                     _p(1, 22, 48, 0, 0)],
             deals=[{"iStockID": 1, "DealType": "Group Deal", "iVDID": 5, "iVDLnID": 50,
                     "dEffDate": date(2026, 12, 1), "dExpDate": date(2026, 12, 31), "fPriceDiscIncl": 12.0,
                     "fPriceDiscExcl": 10.43478, "Account": "SHO1", "CustGroup": "01A", "Customers": 40}])
    r = pe.item_prices(db, ["120"], None, date(2026, 12, 12))
    it = r["items"][0]
    assert it["code"] == "120"
    by = {l["name"]: l for l in it["lists"]}
    assert set(by) == {"Shoprite", "Boxer"}                             # Candy Kids: 0,00 and no customers
    assert [p["key"] for p in by["Shoprite"]["whse_prices"]] == ["MAK", "POL"]
    assert by["Boxer"]["whse_prices"][0]["incl"] == 14.94 and by["Boxer"]["customers"] == 86
    assert it["not_priced"] == []
    assert it["deals"][0] == {"kind": "GROUP_DEAL", "contract_id": 5, "line_id": 50, "target": "01A",
                              "customers": 40, "from": "2026-12-01", "to": "2026-12-31",
                              "incl": 12.0, "excl": 10.43478}


def test_item_prices_lists_with_customers_but_no_price(setup):
    r = pe.item_prices(_Db(prices=[_p(3, 10, 49, 18.75, 18.75)]), ["003"], None, date(2026, 12, 12))
    assert [l["name"] for l in r["items"][0]["not_priced"]] == ["Boxer"]


def test_item_prices_by_category(setup):
    r = pe.item_prices(_Db(), [], "Yoghurt", date(2026, 12, 12))
    assert [i["code"] for i in r["items"]] == ["120", "124"]


def test_item_prices_needs_an_item_or_category(setup):
    with pytest.raises(HTTPException):
        pe.item_prices(_Db(), [], "", date(2026, 12, 12))


def test_item_prices_shows_waiting_changes(setup):
    db = _Db(sched=[{"iStockID": 1, "iPriceListID": 8, "fNewPriceIncl": 15.5, "fNewPriceExcl": 13.47826,
                     "idBatch": 4, "cStatus": "SCHEDULED", "dEffectiveDate": date(2026, 12, 20)}])
    it = pe.item_prices(db, ["120"], None, date(2026, 12, 12))["items"][0]
    assert it["lists"][0]["name"] == "Boxer" and it["lists"][0]["scheduled"][0]["batch_id"] == 4
