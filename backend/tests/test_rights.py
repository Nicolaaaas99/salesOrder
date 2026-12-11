"""Access rights (auth.RIGHTS) — pure resolution rules + the frontend mirror."""
import re
from pathlib import Path

import pytest

import auth
from auth import DEFAULTS, RIGHT_KEYS, effective_rights


def test_admin_has_everything_whatever_the_rows():
    assert effective_rights("ADMIN", [("pricing.draft", False)], [("orders.entry", False)]) == RIGHT_KEYS
    assert effective_rights("admin") == RIGHT_KEYS


def test_edi_is_switched_off_unless_enabled(monkeypatch):
    """2026-12-11: the Shoprite EDI ships switched off: nobody, admins
    included, gets "orders.edi" unless SHOPRITE_EDI_ENABLED=1."""
    monkeypatch.setattr(auth.config, "SHOPRITE_EDI_ENABLED", False)
    assert "orders.edi" not in auth.switched_off(RIGHT_KEYS)
    assert "pricing.draft" in auth.switched_off(RIGHT_KEYS)          # nothing else touched
    monkeypatch.setattr(auth.config, "SHOPRITE_EDI_ENABLED", True)
    assert "orders.edi" in auth.switched_off(RIGHT_KEYS)


def test_supervisors_unlink_proposal_documents_agents_dont():
    assert "proposals.unlink" in effective_rights("SUPERVISOR")
    assert "proposals.unlink" not in effective_rights("AGENT")


def test_built_in_defaults_match_behaviour_before_rights():
    agent = effective_rights("AGENT")
    sup = effective_rights("SUPERVISOR")
    assert {"orders.assistant", "orders.entry", "orders.import", "pricereview.own"} <= agent
    assert "warehouse.switch" not in agent and "users.view" not in agent
    assert {"warehouse.switch", "pricereview.approve", "analytics.intake", "users.view"} <= sup
    # Pricing is switched on per supervisor (2026-11-17), not by default.
    assert "pricing.draft" not in sup and "pricing.approve" not in sup
    # EDI Orders: only admins, unless ticked per user (2026-12-10).
    assert "orders.edi" not in agent and "orders.edi" not in sup
    assert "orders.edi" in effective_rights("ADMIN")
    assert "orders.edi" in effective_rights("AGENT", [], [("orders.edi", True)])


def test_role_change_then_user_change_win_in_that_order():
    role_rows = [("analytics.intake", True)]           # admin gave all agents Order Intake
    user_rows = [("analytics.intake", False), ("pricing.draft", True)]
    r = effective_rights("AGENT", role_rows, user_rows)
    assert "analytics.intake" not in r                  # this agent's own change wins
    assert "pricing.draft" in r


def test_supervisor_without_order_assistant():
    r = effective_rights("SUPERVISOR", [], [("orders.assistant", False)])
    assert "orders.assistant" not in r and "orders.entry" in r


def test_implied_rights():
    r = effective_rights("SUPERVISOR", [], [("pricing.approve", True)])
    assert "pricing.draft" in r                         # an approver can draft / edit
    r = effective_rights("AGENT", [], [("analytics.csh.edit", True), ("analytics.csh", False)])
    assert "analytics.csh" in r                         # editing needs viewing


def test_unknown_rows_and_roles_are_ignored():
    assert effective_rights("AGENT", [("no.such.right", True)]) == effective_rights("AGENT")
    assert effective_rights(None) == frozenset()
    assert effective_rights("NOBODY", [], [("orders.entry", True)]) == frozenset({"orders.entry"})


def test_require_right_rejects_unknown_keys():
    with pytest.raises(ValueError):
        auth.require_right("pricing.manage")


def test_defaults_only_use_known_rights():
    for role, keys in DEFAULTS.items():
        assert keys <= RIGHT_KEYS, role


def test_frontend_rights_list_matches_backend():
    """frontend/src/utils/permissions.ts must list the same rights."""
    ts = (Path(__file__).resolve().parents[2] / "frontend" / "src" / "utils" / "permissions.ts").read_text(
        encoding="utf-8")
    m = re.search(r"export const RIGHT_KEYS = \[([^\]]*)\]", ts)
    assert m, "RIGHT_KEYS missing from permissions.ts"
    assert set(re.findall(r'"([\w.]+)"', m.group(1))) == set(RIGHT_KEYS)
