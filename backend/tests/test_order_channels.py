"""Tests for the Order Channels view (/api/analytics/order-intake/channels).
The DB is a fake that answers each of the three queries with canned rows."""
from datetime import date, datetime

import pytest
from fastapi.testclient import TestClient

import auth
import main
from database import get_db
from routers import order_intake as mod
from services import short_cache


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def mappings(self):
        return self

    def all(self):
        return self._rows

    def first(self):
        return self._rows[0] if self._rows else None


class FakeDB:
    def __init__(self, orders, pending=None, pdfs=0):
        self.orders = orders
        self.pending = pending or {"pending": 0, "oldest": None}
        self.pdfs = pdfs
        self.calls = []

    def execute(self, stmt, params=None):
        sql = str(stmt)
        self.calls.append((sql, params))
        if "_tb_SOImportReview" in sql:
            return _Result([self.pending])
        if "_tb_SOImportDocument" in sql:
            return _Result([{"pdfs": self.pdfs}])
        return _Result(self.orders)

    def order_queries(self):
        return [c for c in self.calls if "dbo.InvNum" in c[0]]


def order(num, group, source, account="BOX001", name="Boxer Mokopane",
          who="Francinah2", day=5, excl=1000.0, litres=100.0, po="PO1"):
    return {
        "AutoIndex": hash(num) & 0xFFFF, "OrderNum": num, "ExtOrderNum": po, "DocState": 4,
        "CreatedAt": datetime(2026, 11, day, 9, 0), "SourceApp": source,
        "CapturedBy": who, "CustomerAccount": account, "CustomerName": name,
        "CorpGroup": group, "ExclAmnt": excl, "Litres": litres,
    }


ORDERS = [
    order("SO1", "Boxer", "ORDER_IMPORT"),
    order("SO2", "Boxer", "SALES_ORDER_ENTRY"),
    order("SO3", "Boxer", None, who=None, day=6),          # no app row, no agent: EDI
    order("SO7", "Boxer", None, who="EthelM", day=6),      # no app row, a person: Evolution
    order("SO4", "Spar", "ORDER_ASSISTANT", account="SPA1", name="Spar Elim"),
    order("SO5", "  ", "ORDER_ASSISTANT", account="C1", name="Cafe"),  # blank group
    order("SO6", "Checkers", None, account="SHO1", name="Checkers"),
]


@pytest.fixture
def make_client():
    def _make(orders, role="ADMIN", **kw):
        db = FakeDB(orders, **kw)
        main.app.dependency_overrides[auth.get_current_user] = lambda: "rep"
        main.app.dependency_overrides[auth.get_current_user_role] = lambda: role
        main.app.dependency_overrides[auth.get_current_rights] = lambda: auth.effective_rights(role)
        main.app.dependency_overrides[get_db] = lambda: db
        short_cache.invalidate(mod.CHANNELS_NS)
        return TestClient(main.app), db
    yield _make
    main.app.dependency_overrides.clear()
    short_cache.invalidate(mod.CHANNELS_NS)


RANGE = {"from": "2026-11-05", "to": "2026-11-06"}


@pytest.mark.parametrize("role", ["AGENT", "SUPERVISOR"])  # ADMIN only for now
@pytest.mark.parametrize("path", [
    "/api/analytics/order-intake/channels",
    "/api/analytics/order-intake/channels/orders",
])
def test_non_admins_are_refused(make_client, path, role):
    client, db = make_client(ORDERS, role=role)
    r = client.get(path, params=RANGE)
    assert r.status_code == 403
    assert db.calls == []


@pytest.mark.parametrize("raw,who,expected", [
    ("ORDER_IMPORT", None, "IMPORTED"),          # app orders carry no Evolution agent
    ("SHOPRITE_EDI", None, "SHOPRITE_EDI"),      # our own Shoprite download, not the provider's EDI
    ("SALES_ORDER_ENTRY", None, "TYPED_IN_APP"),
    ("ORDER_ASSISTANT", "BrendaS", "ORDER_ASSISTANT"),
    ("UNKNOWN", None, "OTHER_APP"),
    (None, "Tshepo", "EVOLUTION"),               # typed in Evolution by a person
    ("", "Tshepo", "EVOLUTION"),
    (None, None, "EDI"),                         # no app row, no agent: automatic
    (None, "  ", "EDI"),
])
def test_channel_mapping(raw, who, expected):
    assert mod.channel_of(raw, who) == expected


def test_summary_groups_by_day_store_and_capturer(make_client):
    client, db = make_client(ORDERS, pending={"pending": 2, "oldest": datetime(2026, 11, 5, 8)}, pdfs=3)
    r = client.get("/api/analytics/order-intake/channels", params=RANGE)
    assert r.status_code == 200
    body = r.json()
    assert body["importable_groups"] == ["Boxer", "Pick n Pay", "OK", "Spar", "Checkers"]
    assert body["pending_reviews"] == 2 and body["pdfs_without_order"] == 3

    days = {(d["date"], d["corp_group"], d["channel"]): d["orders"] for d in body["days"]}
    assert days[("2026-11-05", "Boxer", "IMPORTED")] == 1
    assert days[("2026-11-05", "Boxer", "TYPED_IN_APP")] == 1
    assert days[("2026-11-06", "Boxer", "EDI")] == 1
    assert days[("2026-11-06", "Boxer", "EVOLUTION")] == 1
    assert days[("2026-11-05", "Non Corporate", "ORDER_ASSISTANT")] == 1  # blank group

    # Stores: importable groups only (Checkers through the Shoprite EDI; no
    # Non Corporate).
    groups = {s["corp_group"] for s in body["stores"]}
    assert groups == {"Boxer", "Spar", "Checkers"}
    spar = [s for s in body["stores"] if s["corp_group"] == "Spar"][0]
    assert spar["name"] == "Spar Elim" and spar["litres"] == 100.0

    # Capturers: an order with no agent is labelled, not dropped.
    who = {(c["corp_group"], c["captured_by"]) for c in body["capturers"]}
    assert ("Boxer", mod.NO_AGENT) in who
    assert ("Checkers", "Francinah2") in who


def test_range_is_local_days(make_client):
    client, db = make_client(ORDERS)
    client.get("/api/analytics/order-intake/channels", params=RANGE)
    params = db.order_queries()[0][1]
    assert params == {"from_local": datetime(2026, 11, 5), "to_local": datetime(2026, 11, 7)}


def test_summary_and_drill_share_one_order_query(make_client):
    client, db = make_client(ORDERS)
    client.get("/api/analytics/order-intake/channels", params=RANGE)
    client.get("/api/analytics/order-intake/channels/orders",
               params={**RANGE, "corp_group": "Boxer", "channel": "TYPED_IN_APP"})
    client.get("/api/analytics/order-intake/channels", params=RANGE)
    assert len(db.order_queries()) == 1
    # A different range is a new query.
    client.get("/api/analytics/order-intake/channels", params={"from": "2026-11-01", "to": "2026-11-06"})
    assert len(db.order_queries()) == 2


def test_drill_filters(make_client):
    client, _ = make_client(ORDERS)
    r = client.get("/api/analytics/order-intake/channels/orders",
                   params={**RANGE, "corp_group": "Boxer", "channel": "EDI"})
    assert r.status_code == 200
    rows = r.json()
    assert [o["order_no"] for o in rows] == ["SO3"]
    assert rows[0]["captured_by"] == mod.NO_AGENT and rows[0]["po_number"] == "PO1"

    r = client.get("/api/analytics/order-intake/channels/orders",
                   params={**RANGE, "corp_group": "Boxer", "channel": "EVOLUTION"})
    assert [o["order_no"] for o in r.json()] == ["SO7"]

    r = client.get("/api/analytics/order-intake/channels/orders",
                   params={**RANGE, "account": "SPA1"})
    assert [o["order_no"] for o in r.json()] == ["SO4"]


# Parser code -> corporate group (Client.ulARCorpGroup). A new PO parser
# fails this test until it's added here AND to IMPORTABLE_GROUPS, so Order
# Channels never shows a group with an importer as "n/a".
PARSER_GROUP = {"BOXER": "Boxer", "PICKNPAY": "Pick n Pay", "OK": "OK", "SPAR": "Spar"}
# Importers that aren't PDF parsers: format_name -> corporate group.
EDI_GROUP = {"SHOPRITE_EDI": "Checkers"}


def test_importable_groups_match_the_po_parsers():
    from services.order_import.parsers import PARSERS
    from services.shoprite_edi.mapping import FORMAT_NAME, RETAILER
    names = {p.name for p in PARSERS}
    assert names == set(PARSER_GROUP), f"update PARSER_GROUP and IMPORTABLE_GROUPS for {names ^ set(PARSER_GROUP)}"
    assert EDI_GROUP == {FORMAT_NAME: RETAILER}
    assert set(mod.IMPORTABLE_GROUPS) == set(PARSER_GROUP.values()) | set(EDI_GROUP.values())


def test_range_over_cap_is_rejected(make_client):
    client, db = make_client(ORDERS)
    r = client.get("/api/analytics/order-intake/channels", params={"from": "2026-10-01", "to": "2026-11-30"})
    assert r.status_code == 400
    assert db.calls == []
