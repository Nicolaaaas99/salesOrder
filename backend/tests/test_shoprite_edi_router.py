"""Shoprite EDI fetch / acknowledge flow and its endpoints.

The storage helpers are monkeypatched: these tests check the ORDER of the
steps (raw batch stored before anything else, never an automatic ack) and
who may do what, not the SQL."""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import auth
import config
import main
from database import get_db
from routers import shoprite_edi as router_mod
from services.shoprite_edi import inbox
from services.shoprite_edi.client import LoginError, ShopriteError

QA_FILE = Path(__file__).parent / "fixtures" / "shoprite_qa_orders_20261209.json"


def _qa_message():
    """The 5 MB QA download is kept out of git (Shoprite's data): skip without it."""
    if not QA_FILE.exists():
        pytest.skip("Shoprite QA download isn't in this copy")
    return json.loads(QA_FILE.read_text(encoding="utf-8"))


class FakeClient:
    def __init__(self, message=None, error=None):
        self.message, self.error = message, error
        self.last_text = json.dumps(message) if message else None
        self.acked = []

    def get_new_orders(self):
        if self.error:
            raise self.error
        return self.message

    def acknowledge_orders(self, numbers):
        self.acked.append(list(numbers))
        return "Number of Orders Acknowledged: %d" % len(numbers)

    def close(self):
        pass


@pytest.fixture
def steps(monkeypatch):
    calls = []
    monkeypatch.setattr(inbox, "log", lambda db, env, user, action, ok, **k: calls.append(("log", action, ok)))
    monkeypatch.setattr(inbox, "save_batch", lambda db, env, user, raw, n: calls.append(("batch", n)) or 5)

    def store_orders(db, env, user, batch_id, message, supplier_id):
        calls.append(("orders", batch_id))
        return {"new": 40, "seen_again": 0, "changed": 0, "order_numbers": ["1"], "skipped": 0}

    monkeypatch.setattr(inbox, "store_orders", store_orders)
    return calls


class FakeDb:
    def rollback(self):
        pass


def test_fetch_stores_the_batch_first_and_never_acks(steps):
    msg = _qa_message()
    client = FakeClient(msg)
    r = inbox.fetch_orders(FakeDb(), client, "QA", "admin", "441501")
    assert [c[0] for c in steps] == ["batch", "orders", "log"]
    assert steps[0] == ("batch", 40)
    assert r["batch_id"] == 5 and r["orders"] == 40
    assert client.acked == []


def test_fetch_305_stores_nothing(steps):
    r = inbox.fetch_orders(FakeDb(), FakeClient(None), "QA", "admin", "441501")
    assert r["orders"] == 0 and r["batch_id"] is None
    assert steps == [("log", "FETCH", True)]


def test_fetch_error_is_logged_and_stores_nothing(steps):
    with pytest.raises(ShopriteError):
        inbox.fetch_orders(FakeDb(), FakeClient(error=ShopriteError("boom")), "QA", "admin", "441501")
    assert steps == [("log", "FETCH", False)]


def test_storing_the_orders_fails_after_the_batch_is_safe(steps, monkeypatch):
    def broken(*a, **k):
        raise RuntimeError("disk full")

    monkeypatch.setattr(inbox, "store_orders", broken)
    client = FakeClient(_qa_message())
    with pytest.raises(ShopriteError) as cm:
        inbox.fetch_orders(FakeDb(), client, "QA", "admin", "441501")
    assert "batch 5" in str(cm.value)
    assert steps[0][0] == "batch" and steps[-1] == ("log", "FETCH", False)
    assert client.acked == []


def test_ack_refused_on_prod_without_calling_shoprite(steps, monkeypatch):
    client = FakeClient()
    with pytest.raises(ShopriteError):
        inbox.acknowledge(FakeDb(), client, "PROD", "admin", [1])
    assert client.acked == []


def test_ack_refused_when_json_not_stored(steps, monkeypatch):
    monkeypatch.setattr(inbox, "stored_for_ack",
                        lambda db, env, ids: [{"idEdiOrder": 1, "cOrderNumber": "1223156442"}])
    client = FakeClient()
    with pytest.raises(ShopriteError) as cm:
        inbox.acknowledge(FakeDb(), client, "QA", "admin", [1, 2])
    assert "2" in str(cm.value)
    assert client.acked == []


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

ROLE = {"role": "AGENT", "extra": frozenset()}


@pytest.fixture
def api(monkeypatch):
    ROLE["role"], ROLE["extra"] = "AGENT", frozenset()
    main.app.dependency_overrides[get_db] = lambda: object()
    main.app.dependency_overrides[auth.get_current_user] = lambda: "tester"
    main.app.dependency_overrides[auth.get_current_user_role] = lambda: ROLE["role"]
    # Role defaults plus any rights an admin ticked for the user.
    main.app.dependency_overrides[auth.get_current_rights] = (
        lambda: auth.effective_rights(ROLE["role"]) | ROLE["extra"]
    )
    monkeypatch.setattr(config, "SHOPRITE_ENV", "QA")
    monkeypatch.setattr(config, "SHOPRITE_ALLOW_PROD", False)
    made = []
    monkeypatch.setattr(router_mod, "_client", lambda db, env, user: made.append(env) or FakeClient())
    yield TestClient(main.app), made
    main.app.dependency_overrides.clear()


def test_fetch_and_ack_are_admin_only(api):
    client, made = api
    assert client.post("/api/order-import/edi/fetch").status_code == 403
    assert client.post("/api/order-import/edi/acknowledge", json={"ids": [1]}).status_code == 403
    assert client.post("/api/order-import/edi/login-block/clear").status_code == 403
    ROLE["role"] = "SUPERVISOR"
    assert client.post("/api/order-import/edi/fetch").status_code == 403
    assert made == []


def test_ack_refused_on_prod_endpoint(api, monkeypatch):
    client, made = api
    ROLE["role"] = "ADMIN"
    monkeypatch.setattr(config, "SHOPRITE_ENV", "PROD")
    monkeypatch.setattr(config, "SHOPRITE_ALLOW_PROD", True)
    r = client.post("/api/order-import/edi/acknowledge", json={"ids": [1]})
    assert r.status_code == 403
    assert "PROD" in r.json()["detail"]
    assert made == []                         # no client, no call


def test_fetch_refused_on_prod_when_switched_off(api, monkeypatch):
    client, made = api
    ROLE["role"] = "ADMIN"
    monkeypatch.setattr(config, "SHOPRITE_ENV", "PROD")
    assert client.post("/api/order-import/edi/fetch").status_code == 403
    assert made == []


def test_login_error_is_423(api, monkeypatch):
    client, _ = api
    ROLE["role"] = "ADMIN"

    def locked(*a, **k):
        raise LoginError("STOPPED - Shoprite error 308")

    monkeypatch.setattr(inbox, "fetch_orders", locked)
    r = client.post("/api/order-import/edi/fetch")
    assert r.status_code == 423


def test_inbox_needs_the_edi_right(api, monkeypatch):
    """EDI Orders is its own right: not in the agent / supervisor defaults
    (2026-12-10). An admin ticks it per user."""
    client, _ = api
    monkeypatch.setattr(inbox, "state", lambda db, env: {"login_blocked": False, "block_reason": "", "ready": True})
    monkeypatch.setattr(inbox, "list_inbox", lambda db, env: [])
    for role in ("AGENT", "SUPERVISOR"):
        ROLE["role"] = role
        assert client.get("/api/order-import/edi/inbox").status_code == 403
    ROLE["role"], ROLE["extra"] = "AGENT", frozenset({"orders.edi"})
    r = client.get("/api/order-import/edi/inbox")
    assert r.status_code == 200
    body = r.json()
    assert body["env"] == "QA" and body["ack_allowed"] and body["fetch_allowed"]


def test_recheck_limits(api, monkeypatch):
    client, _ = api
    ROLE["extra"] = frozenset({"orders.edi"})
    checked = []
    monkeypatch.setattr(inbox, "check_orders",
                        lambda db, ids, sup, account=None: checked.append((list(ids), account))
                        or {"checked": len(ids), "failed": 0})
    monkeypatch.setattr(inbox, "get_inbox_order", lambda db, i: None)
    r = client.post("/api/order-import/edi/recheck", json={"ids": list(range(26))})
    assert r.status_code == 400                    # batches of 25 at most
    r = client.post("/api/order-import/edi/recheck", json={"ids": [1, 2], "account": "SHO500"})
    assert r.status_code == 400                    # a customer for one order only
    r = client.post("/api/order-import/edi/recheck", json={"ids": [3], "account": "SHO500"})
    assert r.status_code == 200 and checked[-1] == ([3], "SHO500")
    monkeypatch.setattr(inbox, "open_ids_with_item", lambda db, env, code: [7, 8])
    r = client.post("/api/order-import/edi/recheck", json={"item_code": "10126624"})
    assert r.status_code == 200 and checked[-1] == ([7, 8], None)


def test_search_needs_a_date_range(api, monkeypatch):
    client, _ = api
    ROLE["extra"] = frozenset({"orders.edi"})
    monkeypatch.setattr(inbox, "search_orders", lambda *a, **k: {"total": 0, "orders": []})
    base = "/api/order-import/edi/search"
    assert client.get(base).status_code == 400
    assert client.get(base, params={"date_from": "2026-12-10", "date_to": "2026-12-01"}).status_code == 400
    assert client.get(base, params={"date_from": "2025-01-01", "date_to": "2026-12-01"}).status_code == 400
    assert client.get(base, params={"date_from": "2026-12-01", "date_to": "2026-12-10",
                                    "status": "NOPE"}).status_code == 400
    r = client.get(base, params={"date_from": "2026-12-01", "date_to": "2026-12-10",
                                 "date_field": "delivery", "status": "open"})
    assert r.status_code == 200 and r.json() == {"total": 0, "orders": []}


def test_check_summary_holds_only_the_lines_needing_attention():
    """What the inbox shows for an order: its problem lines and order issues
    (the LINES roll-up is left out: the lines say it)."""
    from services.order_import.models import ImportIssue, ImportLineResult, ImportTotals, ImportValidation
    from services.order_import.parsers import ParsedOrder

    result = ImportValidation(
        document=ParsedOrder(format_name="SHOPRITE_EDI", retailer="Checkers"),
        customer_account="SHO500", customer_name="Mhinga", price_date="2026-11-10",
        lines=[ImportLineResult(line_no=1, status="OK"),
               ImportLineResult(line_no=2, status="PRICE_MISMATCH", item_code="1", issues=["PO R1.00 above ours."]),
               ImportLineResult(line_no=3, status="EXCLUDED"),
               ImportLineResult(line_no=4, status="UNMATCHED", item_code="2")],
        totals=ImportTotals(),
        issues=[ImportIssue(code="DUPLICATE", message="already"), ImportIssue(code="LINES", message="2 of 4")],
        duplicate_orders=["SO1"],
    )
    s = inbox._summary_of(result, "01.HOF_MAK")
    assert [l["line_no"] for l in s["lines"]] == [2, 4]
    assert [i["code"] for i in s["issues"]] == ["DUPLICATE"]
    assert s["account"] == "SHO500" and s["warehouse"] == "01.HOF_MAK" and s["total_lines"] == 4
    assert s["duplicate_orders"] == ["SO1"] and s["can_create"] is False


def test_dismiss_all_is_admin_only_and_needs_a_reason(api, monkeypatch):
    client, _ = api
    calls = []
    monkeypatch.setattr(inbox, "dismiss_many",
                        lambda db, env, ids, user, note: calls.append((ids, note)) or ["1", "2"])
    body = {"ids": [2, 1, 2], "note": "already in Evolution"}
    for role in ("AGENT", "SUPERVISOR"):
        ROLE["role"] = role
        assert client.post("/api/order-import/edi/orders/dismiss-many", json=body).status_code == 403
    ROLE["role"] = "ADMIN"
    assert client.post("/api/order-import/edi/orders/dismiss-many",
                       json={"ids": [1], "note": " "}).status_code == 400
    r = client.post("/api/order-import/edi/orders/dismiss-many", json=body)
    assert r.status_code == 200 and r.json() == {"dismissed": ["1", "2"]}
    assert calls == [([1, 2], "already in Evolution")]


def test_dismiss_needs_supervisor_and_a_reason(api, monkeypatch):
    client, _ = api
    monkeypatch.setattr(inbox, "get_inbox_order", lambda db, i: {
        "id": i, "order_number": "1", "env": "QA", "status": "NEW"})
    monkeypatch.setattr(inbox, "set_status", lambda *a, **k: True)
    ROLE["extra"] = frozenset({"orders.edi"})
    assert client.post("/api/order-import/edi/orders/1/dismiss", json={"note": "x"}).status_code == 403
    ROLE["role"] = "SUPERVISOR"
    assert client.post("/api/order-import/edi/orders/1/dismiss", json={"note": " "}).status_code == 400
    assert client.post("/api/order-import/edi/orders/1/dismiss", json={"note": "in Evolution"}).status_code == 200
