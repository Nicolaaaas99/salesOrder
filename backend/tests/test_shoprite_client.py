"""Shoprite API client safety rules (ported from the prototype's
tests/test_offline.py). Never touches the network."""
import json
from pathlib import Path
from unittest import mock

import httpx
import pytest

from services.shoprite_edi import client as sc

FIXTURE = Path(__file__).parent / "fixtures" / "shoprite_vendororder_sample.json"
FAKE_PW = "S3cret&Pa ss"


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("SHOPRITE_USERNAME", "testuser")
    monkeypatch.setenv("SHOPRITE_PASSWORD", FAKE_PW)
    monkeypatch.delenv("SHOPRITE_CONTRACT_ID", raising=False)
    monkeypatch.setenv("SHOPRITE_ENV", "QA")


def fake_response(status=200, body=None, text=None):
    r = mock.Mock()
    r.status_code = status
    r.ok = 200 <= status < 300
    r.is_redirect = False
    r.headers = {}
    r.text = text if text is not None else json.dumps(body)
    if body is None and text is not None:
        r.json.side_effect = ValueError
    else:
        r.json.return_value = body
    return r


@pytest.fixture
def block():
    return sc.MemoryLoginBlock()


@pytest.fixture
def client(env, block):
    return sc.ShopriteClient(sc.Config("QA"), block)


def _with(client, resp):
    return mock.patch.object(client.session, "request", return_value=resp)


def test_login_error_stops_and_blocks(env):
    for body in ["308", "Error 308: The password or username is invalid", {"Message": "301 locked"}]:
        block = sc.MemoryLoginBlock()
        c = sc.ShopriteClient(sc.Config("QA"), block)
        with _with(c, fake_response(200, body)) as req:
            with pytest.raises(sc.LoginError):
                c.get_new_orders()
            assert req.call_count == 1                 # no retry
        assert block.reason()
        assert FAKE_PW not in block.reason()
        # The next call is refused without touching the network.
        with _with(c, fake_response(200, "305")) as req:
            with pytest.raises(sc.LoginError):
                c.get_new_orders()
            req.assert_not_called()


def test_block_survives_a_new_client(env, block):
    """The block lives in the store (the DB in the app), not the client."""
    first = sc.ShopriteClient(sc.Config("QA"), block)
    with _with(first, fake_response(401, text="Authentication Required")):
        with pytest.raises(sc.LoginError):
            first.get_new_orders()
    second = sc.ShopriteClient(sc.Config("QA"), block)
    with _with(second, fake_response(200, "305")) as req:
        with pytest.raises(sc.LoginError):
            second.get_new_orders()
        req.assert_not_called()


def test_gateway_401_stops_and_blocks(client, block):
    with _with(client, fake_response(401, text="Authentication Required")) as req:
        with pytest.raises(sc.LoginError) as cm:
            client.get_new_orders()
        assert req.call_count == 1
    assert cm.value.code == 401
    assert block.reason()


def test_gateway_403_stops_and_blocks(client, block):
    with _with(client, fake_response(403, text="Forbidden")):
        with pytest.raises(sc.LoginError):
            client.get_new_orders()
    assert block.reason()


def test_layer7_headers_and_no_url_credentials(client):
    h = client.session.headers
    assert h["Authorization"].startswith("Basic ")
    assert h["ContractID"] == sc.DEFAULT_CONTRACT_ID
    assert h["UIUser"] == "testuser"
    with _with(client, fake_response(200, "305")) as req:
        client.get_new_orders()
    args, kwargs = req.call_args
    assert args[1].startswith("https://externalservicesqa.shopriteholdings.co.za/b2bservice/api/")
    assert "password" not in str(kwargs.get("params"))
    assert kwargs["follow_redirects"] is False
    assert kwargs["timeout"] == sc.TIMEOUT_SECONDS
    assert client.session.follow_redirects is False and client.session.trust_env is False


def test_305_is_none(client):
    with _with(client, fake_response(200, "305 - There are no new orders")):
        assert client.get_new_orders() is None


def test_orders_returned_and_raw_text_kept(client):
    doc = json.loads(FIXTURE.read_text(encoding="utf-8"))
    with _with(client, fake_response(200, doc)):
        assert client.get_new_orders() == doc
    assert json.loads(client.last_text) == doc


def test_password_redacted_in_errors(client):
    exc = httpx.ConnectError(
        "HTTPSConnectionPool: Max retries exceeded with url: /api/VendorOrder?userName=testuser"
        "&password=S3cret%26Pa+ss (Caused by ...)")
    with mock.patch.object(client.session, "request", side_effect=exc):
        with pytest.raises(sc.ShopriteError) as cm:
            client.get_new_orders()
    assert "S3cret" not in str(cm.value)
    with _with(client, fake_response(500, text=f"boom password={FAKE_PW}")):
        with pytest.raises(sc.ShopriteError) as cm:
            client.get_new_orders()
    assert "S3cret" not in str(cm.value)
    assert FAKE_PW not in repr(client.config) and FAKE_PW not in repr(client)
    token = client.config.basic_token()
    with _with(client, fake_response(500, text=f"echo Basic {token}")):
        with pytest.raises(sc.ShopriteError) as cm:
            client.get_new_orders()
    assert token not in str(cm.value)
    assert token not in (client.last_text or "")


def test_put_body_is_int_list(client):
    with _with(client, fake_response(200, "2 orders acknowledged")) as req:
        client.acknowledge_orders(["1222611798", 1222612091])
    _, kwargs = req.call_args
    assert kwargs["json"] == [1222611798, 1222612091]
    assert kwargs["params"]["action"] == "A"
    with _with(client, fake_response(200, "1 reset")) as req:
        client.reset_orders([1222611798])
    assert req.call_args.kwargs["params"]["action"] == "R"


def test_redirect_not_followed(client, block):
    r = fake_response(302, text="Object moved")
    r.is_redirect = True
    with _with(client, r) as req:
        with pytest.raises(sc.ShopriteError):
            client.get_new_orders()
    assert req.call_args.kwargs["follow_redirects"] is False
    assert block.reason() is None


def test_302_page_is_not_read_as_code_302(client, block):
    """A redirect without a Location header whose body says "302 Found" must
    not be taken for Shoprite's code 302 (account closed) and block logins."""
    with _with(client, fake_response(302, text="<h1>302 Found</h1>")):
        with pytest.raises(sc.ShopriteError) as cm:
            client.get_new_orders()
    assert not isinstance(cm.value, sc.LoginError)
    assert block.reason() is None


def test_311_raises(client):
    with _with(client, fake_response(200, "311 No Orders were updated")):
        with pytest.raises(sc.ShopriteError) as cm:
            client.reset_orders([1])
    assert cm.value.code == 311


def test_empty_ack_refused(client):
    with _with(client, fake_response(200, "ok")) as req:
        with pytest.raises(sc.ShopriteError):
            client.acknowledge_orders([])
        req.assert_not_called()


def test_non_numeric_order_number_refused(client):
    with _with(client, fake_response(200, "ok")) as req:
        with pytest.raises(sc.ShopriteError):
            client.acknowledge_orders(["12x"])
        req.assert_not_called()


def test_prod_blocked_without_flag(env, block):
    c = sc.ShopriteClient(sc.Config("PROD"), block, allow_prod=False)
    with mock.patch.object(c.session, "request") as req:
        for call in (c.get_new_orders, lambda: c.acknowledge_orders([1]), lambda: c.reset_claims([1])):
            with pytest.raises(sc.ProdBlockedError):
                call()
        req.assert_not_called()


def test_prod_uses_prod_url_with_flag(env, block):
    c = sc.ShopriteClient(sc.Config("PROD"), block, allow_prod=True)
    with mock.patch.object(c.session, "request", return_value=fake_response(200, "305")) as req:
        c.get_new_orders()
    assert req.call_args.args[1].startswith("https://externalservices.shopriteholdings.co.za/")


def test_missing_credentials_refused(monkeypatch):
    monkeypatch.setenv("SHOPRITE_USERNAME", "")
    monkeypatch.setenv("SHOPRITE_PASSWORD", "")
    with pytest.raises(sc.ShopriteError):
        sc.Config("QA")


def test_bad_env_refused(env):
    with pytest.raises(sc.ShopriteError):
        sc.Config("DEV")
