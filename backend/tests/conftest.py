"""Shared test setup.

Pricing warehouses (services/pricing_whse.py, 2026-12-12): every test sees
the default setting (49 01.HOF_MAK main + 48 01.HOF_POL) without touching its
fake database, so tests don't depend on each other through the setting's
cache. A test that wants another setting uses the `pricing_whses` fixture.
"""
import pytest

from services import pricing_whse


@pytest.fixture(autouse=True)
def _default_pricing_warehouses(monkeypatch):
    pricing_whse.clear_cache()
    monkeypatch.setattr(pricing_whse, "warehouses", lambda db: pricing_whse.DEFAULT)
    yield
    pricing_whse.clear_cache()


@pytest.fixture
def pricing_whses(monkeypatch):
    """Call with a tuple of pricing_whse.Whse to use another setting."""
    def use(ws):
        monkeypatch.setattr(pricing_whse, "warehouses", lambda db: tuple(ws))
    return use
