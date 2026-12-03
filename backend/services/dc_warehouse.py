"""Which warehouse an order is captured from — the rules in one place.

Everyone works out of one of the two distribution centres (WhseLink 48
01.HOF_POL, 49 01.HOF_MAK). The person's warehouse is kept in OUR table
(_tb_SOAppUsers.iDefWhseID, 2026-11-17) and every new order line uses it
(pricing is scoped to it too). Evolution's agent record
(_rtblAgents.iDefWhseId) is never written: the app doesn't change anyone's
Evolution settings (it was copied from there once, for existing users).

  With the "warehouse.switch" right (supervisors by default, admins always):
      may switch themselves between the DCs at any time.
  Without it: fixed — set on Users & Roles (admins, or "users.view").

A customer's own DC is the Dist Centre on their customer card
(Client.ulARDistCentre). When it maps to the other DC than the one the
order is captured from, new orders and drafts are BLOCKED (2026-11-12)
until a supervisor switches warehouse or fixes the customer card.
"""
from typing import Iterable, Optional, Set

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

# The DC warehouses (WhseLink). Keep in step with _vw_SOAgentDefaultWhse
# and the @dcs list in _fn_SOOrderIntake.
DC_WHSE_LINKS = (48, 49)

# Client.ulARDistCentre (upper-cased) -> the DC's warehouse code.
CUSTOMER_DC_WAREHOUSE = {
    "POLOKWANE": "01.HOF_POL",
    "MAKHADO": "01.HOF_MAK",
}

# The Dist Centre value written to a customer card for each DC warehouse
# (the "fix this customer's DC" action). Same spelling as the cards.
WAREHOUSE_DIST_CENTRE = {"01.HOF_POL": "Polokwane", "01.HOF_MAK": "Makhado"}

SWITCH_RIGHT = "warehouse.switch"


def can_choose_own_warehouse(rights) -> bool:
    return SWITCH_RIGHT in (rights or ())


def user_warehouse(db: Session, username: str) -> Optional[str]:
    """The user's warehouse code (01.HOF_MAK / 01.HOF_POL) from our users
    table, or None when not set."""
    name = (username or "").strip()
    if not name:
        return None
    row = db.execute(
        text(
            """
            SELECT TOP 1 W.Code
            FROM [SOAssistant].dbo._tb_SOAppUsers U
            JOIN [BA_00_LPD_CON].dbo._rtblAgents G ON G.idAgents = U.iAgentID
            JOIN [BA_00_LPD_CON].dbo.WhseMst W ON W.WhseLink = U.iDefWhseID
            WHERE LOWER(G.cAgentName) = LOWER(:name)
              AND U.iDefWhseID IN (48, 49)
            """
        ),
        {"name": name},
    ).mappings().first()
    code = row["Code"] if row else None
    return code.strip() if isinstance(code, str) and code.strip() else None


def set_user_warehouse(db: Session, app_user_id: int, code: str) -> str:
    """Set a user's warehouse in OUR table (never Evolution). Returns the
    code as stored. Raises 400 when it isn't one of the DCs. Commits."""
    links = dc_warehouses(db)
    c = (code or "").strip().upper()
    if c not in links:
        raise HTTPException(400, f"Pick one of the DC warehouses: {', '.join(sorted(links))}.")
    db.execute(
        text("UPDATE [SOAssistant].dbo._tb_SOAppUsers SET iDefWhseID = :w WHERE idAppUser = :id"),
        {"w": links[c], "id": app_user_id},
    )
    db.commit()
    return c


def warehouse_for_dist_centre(dist_centre: Optional[str]) -> Optional[str]:
    """The DC warehouse a customer card's Dist Centre points at, or None
    when it's blank / not one of the DCs (e.g. a typo on the card)."""
    return CUSTOMER_DC_WAREHOUSE.get((dist_centre or "").strip().upper())


def dc_warehouses(db: Session) -> dict:
    """{CODE: WhseLink} for the DC warehouses."""
    rows = db.execute(
        text(
            "SELECT WhseLink, Code FROM [SOAssistant].dbo._vw_SOWarehouses "
            "WHERE WhseLink IN (48, 49)"
        )
    ).mappings().all()
    return {(r["Code"] or "").strip().upper(): int(r["WhseLink"]) for r in rows}


def _norm(code: Optional[str]) -> str:
    return (code or "").strip().upper()


def check_order_line_warehouses(
    db: Session,
    can_switch: bool,
    default_warehouse: Optional[str],
    line_warehouses: Iterable[Optional[str]],
) -> None:
    """Server-side guard on a NEW order (the screens already set it right;
    this stops a stale or hand-crafted request). Raises 400.

    can_switch False: every line must be on their own warehouse.
    can_switch True ("warehouse.switch"): every line on a DC warehouse.
    Lines without a warehouse are left to Evolution's default."""
    codes: Set[str] = {_norm(w) for w in line_warehouses if _norm(w)}
    if not codes:
        return
    if can_switch:
        allowed = set(dc_warehouses(db))
        bad = sorted(codes - allowed)
        if bad:
            raise HTTPException(
                400,
                f"Lines must come from one of the DC warehouses ({', '.join(sorted(allowed))}); "
                f"this order has {', '.join(bad)}.",
            )
        return
    own = _norm(default_warehouse)
    if not own:
        raise HTTPException(
            400, "You don't have a warehouse set yet. Ask an admin to set it on Users & Roles."
        )
    bad = sorted(codes - {own})
    if bad:
        raise HTTPException(
            400,
            f"Every line must come from your warehouse {own}; this order has {', '.join(bad)}. "
            "Only a supervisor can capture orders from another warehouse.",
        )


def check_customer_dc(
    db: Session,
    customer_account: str,
    line_warehouses: Iterable[Optional[str]],
    action: str = "placing the order",
) -> None:
    """Block a NEW order whose lines come from a different DC than the one
    on the customer's card (2026-11-12: warn-only was not enough — orders
    were placed without fixing it). Resolve it first: switch to the
    customer's DC, or (supervisor) fix the customer's card. Customers with a
    blank / unknown DC on their card are not checked. Raises 400."""
    row = db.execute(
        text("SELECT Name, ulARDistCentre FROM dbo.Client WHERE Account = :a"),
        {"a": customer_account},
    ).mappings().first()
    if not row:
        return
    theirs = warehouse_for_dist_centre(row["ulARDistCentre"])
    if not theirs:
        return
    wrong = sorted({_norm(w) for w in line_warehouses if _norm(w) and _norm(w) != theirs})
    if wrong:
        raise HTTPException(
            400,
            f"{(row['Name'] or customer_account).strip()} is on DC {(row['ulARDistCentre'] or '').strip()} "
            f"({theirs}) but this order is captured from {', '.join(wrong)}. Switch to {theirs}, "
            f"or have a supervisor fix the customer's DC, before {action}.",
        )
