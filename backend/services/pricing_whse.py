"""The pricing warehouses (2026-12-12, pricing round 2 Phase 3).

Which warehouses the pricing screens read, show and compare, and which one is
MAIN: the "current" price on the batch screen, the base the warehouse-
difference alerts compare the others with. Kept in
[SOAssistant].dbo._tb_SOPricingWarehouse (soassistant_setup.sql).

No table, an empty one or a broken one (not exactly one MAIN) = DEFAULT, the
two warehouses the app always had: 49 01.HOF_MAK (main) + 48 01.HOF_POL. So
the app behaves exactly as before until someone changes the table, and the
deploy order of SQL and app doesn't matter.

Not used by _sp_SOApplyScheduledPrices (it writes every warehouse the item is
stocked in, as the old Excel job did) nor by _fn_SOCustomerPriceAsOf (it
prices per warehouse). The order DCs (services/dc_warehouse.py) are a
separate setting.

PERFORMANCE: two tiny queries, cached 5 minutes for the whole process.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import List, Tuple

from sqlalchemy import text
from sqlalchemy.orm import Session

from services import short_cache

logger = logging.getLogger(__name__)

T_WHSE = "[SOAssistant].dbo._tb_SOPricingWarehouse"
TTL_SECONDS = 300
_NS = "pricing_whse"


@dataclass(frozen=True)
class Whse:
    id: int
    code: str
    main: bool

    @property
    def key(self) -> str:
        """Short name: 01.HOF_MAK -> MAK (screens, Price Enquiry's warehouse keys)."""
        return self.code.replace("01.HOF_", "")


DEFAULT: Tuple[Whse, ...] = (Whse(49, "01.HOF_MAK", True), Whse(48, "01.HOF_POL", False))


def valid(ws: Tuple[Whse, ...]) -> bool:
    return (len(ws) >= 1 and sum(1 for w in ws if w.main) == 1
            and len({w.id for w in ws}) == len(ws) and len({w.key for w in ws}) == len(ws))


def _load(db: Session) -> Tuple[Whse, ...]:
    try:
        if db.execute(text(f"SELECT OBJECT_ID('{T_WHSE}', 'U')")).scalar() is None:
            return DEFAULT                 # not rolled out yet
        rows = db.execute(text(
            f"""
            SELECT W.iWhseID, LTRIM(RTRIM(M.Code)) AS code, W.cRole
            FROM {T_WHSE} W
            JOIN dbo.WhseMst M ON M.WhseLink = W.iWhseID
            ORDER BY CASE W.cRole WHEN 'MAIN' THEN 0 ELSE 1 END, W.iSort, W.iWhseID
            """)).mappings().all()
        ws = tuple(Whse(int(r["iWhseID"]), str(r["code"]), (r["cRole"] or "").upper() == "MAIN") for r in rows)
    except Exception as e:  # noqa: BLE001 — a setting must never stop pricing
        logger.warning("Pricing warehouses: using the default (could not read the setting: %s)", e)
        return DEFAULT
    if not valid(ws):
        if ws:
            logger.warning("Pricing warehouses: the setting needs exactly one MAIN; using the default.")
        return DEFAULT
    return ws


def warehouses(db: Session) -> Tuple[Whse, ...]:
    """Every pricing warehouse, the main one first, then by sort order."""
    return short_cache.get_or_compute(_NS, "all", TTL_SECONDS, lambda: _load(db))


def main(db: Session) -> Whse:
    return warehouses(db)[0]


def others(db: Session) -> List[Whse]:
    return list(warehouses(db)[1:])


def ids(db: Session) -> List[int]:
    return [w.id for w in warehouses(db)]


def codes(db: Session) -> List[str]:
    return [w.code for w in warehouses(db)]


def clear_cache() -> None:
    short_cache.invalidate(_NS)
