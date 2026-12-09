"""Security guards: debug endpoints are ADMIN only, and idle sessions expire."""
import time

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import auth
import config
import main


@pytest.fixture
def client_as():
    def _make(role):
        main.app.dependency_overrides[auth.get_current_user] = lambda: "someone"
        main.app.dependency_overrides[auth.get_current_user_role] = lambda: role
        return TestClient(main.app)
    yield _make
    main.app.dependency_overrides.clear()


@pytest.mark.parametrize("role", ["AGENT", "SUPERVISOR"])
@pytest.mark.parametrize("path", [
    "/api/debug/db-info",
    "/api/debug/salesorder-properties",
    "/api/debug/orderdetail-properties",
    "/api/debug/branch-explore",
    "/api/debug/branch-info/BOX001",
])
def test_debug_endpoints_refuse_non_admins(client_as, role, path):
    r = client_as(role).get(path)
    assert r.status_code == 403


# ---------- idle sessions ----------

@pytest.fixture
def short_idle(monkeypatch):
    monkeypatch.setattr(config, "SESSION_IDLE_HOURS", 1.0)  # 3,600 s
    yield
    with auth._sessions_lock:
        auth._sessions.clear()
        auth._activity.clear()


def _age(token, seconds):
    """Pretend the session was last used `seconds` ago."""
    since, _ = auth._activity[token]
    auth._activity[token] = (since, time.time() - seconds)


def test_active_session_stays_valid(short_idle):
    t = auth.issue_token("BrendaS")
    _age(t, 3000)                      # 50 min idle: still inside 1 h
    assert auth.get_current_user(f"Bearer {t}") == "BrendaS"
    _age(t, 3000)                      # the request above refreshed it
    assert auth.get_current_user(f"Bearer {t}") == "BrendaS"


def test_idle_session_expires(short_idle):
    t = auth.issue_token("BrendaS")
    _age(t, 3700)                      # just over 1 h idle
    with pytest.raises(HTTPException) as e:
        auth.get_current_user(f"Bearer {t}")
    assert e.value.status_code == 401
    assert t not in auth._sessions     # and it's gone for good


def test_new_login_clears_idle_sessions(short_idle):
    old = auth.issue_token("FridahR")
    _age(old, 7200)
    auth.issue_token("Dombo")
    assert old not in auth._sessions and old not in auth._activity
