"""
Session + agent authentication built around the Evolution SDK.

The SDK already knows how to validate operator credentials via
`Pastel.Evolution.Agent.Authenticate(username, password)` — we just need to
front it with a tiny FastAPI session layer so the browser client can hold a
token and we can look up the username on every request. The username is then
written into `DatabaseContext.CurrentAgent` before any `.Save()` so Evolution's
audit columns record who placed the order.

Sessions are stored in a process-local dict. That means a backend restart
invalidates everyone — fine for a small internal telesales app; the frontend
just redirects back to the login screen on the next 401. A session with no
request for config.SESSION_IDLE_HOURS also expires (see get_current_user).
"""
import logging
import secrets
import threading
import time
from datetime import datetime
from typing import Dict, Iterable, Optional, Tuple

from fastapi import Depends, Header, HTTPException, status
from sqlalchemy import text
from sqlalchemy.orm import Session

import config
from database import get_db

logger = logging.getLogger(__name__)


_sessions: dict[str, str] = {}       # token -> username
_sessions_lock = threading.Lock()
# Presence for Users & Roles ("who is logged in"): token -> (login time,
# last request time), both epoch seconds. Updated on every authenticated
# request (plus the app's 60 s heartbeat) — memory only, no DB cost.
_activity: dict[str, tuple[float, float]] = {}

# Seen within this many seconds = "online"; older but still signed in = "away".
ONLINE_WINDOW_SECONDS = 150


def _idle_seconds() -> float:
    return config.SESSION_IDLE_HOURS * 3600


def _expire_idle_locked(now: float) -> None:
    """Drop every session idle for longer than the limit. Caller holds the lock."""
    limit = _idle_seconds()
    for t in [t for t, (_, seen) in _activity.items() if now - seen > limit]:
        _sessions.pop(t, None)
        _activity.pop(t, None)


def issue_token(username: str) -> str:
    """Mint a cryptographically-random token and bind it to the username.
    Also clears out idle sessions, so the in-memory list can't grow forever."""
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _sessions_lock:
        _expire_idle_locked(now)
        _sessions[token] = username
        _activity[token] = (now, now)
    return token


def revoke_token(token: str) -> None:
    """Idempotent logout."""
    with _sessions_lock:
        _sessions.pop(token, None)
        _activity.pop(token, None)


def presence() -> dict[str, dict]:
    """Signed-in users, keyed by lower-cased username: when they signed in,
    when they were last active, how many sessions, and whether that is
    recent enough to count as online. A user who closes the browser without
    signing out stays "away" until the backend restarts."""
    now = time.time()
    out: dict[str, dict] = {}
    with _sessions_lock:
        items = [(_sessions[t], _activity.get(t, (now, now))) for t in _sessions]
    for username, (since, seen) in items:
        key = (username or "").strip().lower()
        cur = out.get(key)
        if cur is None:
            out[key] = {"username": username, "since": since, "last_seen": seen, "sessions": 1}
        else:
            cur["since"] = min(cur["since"], since)
            cur["last_seen"] = max(cur["last_seen"], seen)
            cur["sessions"] += 1
    for p in out.values():
        p["online"] = now - p["last_seen"] <= ONLINE_WINDOW_SECONDS
        p["since"] = datetime.fromtimestamp(p["since"])
        p["last_seen"] = datetime.fromtimestamp(p["last_seen"])
    return out


def _extract_bearer(authorization: Optional[str]) -> Optional[str]:
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    return parts[1].strip() or None


def get_current_user(authorization: Optional[str] = Header(None)) -> str:
    """
    FastAPI dependency — resolves the Authorization header to a username.
    Raises 401 if the token is missing / revoked / invalid.
    """
    token = _extract_bearer(authorization)
    if token is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Missing or malformed Authorization header",
            headers={"WWW-Authenticate": "Bearer"},
        )
    now = time.time()
    with _sessions_lock:
        username = _sessions.get(token)
        if username:
            since, seen = _activity.get(token, (now, now))
            if now - seen > _idle_seconds():
                # Idle too long: the session is over.
                _sessions.pop(token, None)
                _activity.pop(token, None)
                username = None
            else:
                _activity[token] = (since, now)
    if not username:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Session expired or invalid",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return username


def get_current_token(authorization: Optional[str] = Header(None)) -> str:
    """Used by the logout endpoint — returns the raw token so we can revoke it."""
    token = _extract_bearer(authorization)
    if token is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing token")
    return token


_ROLE_RANK = {"AGENT": 0, "SUPERVISOR": 1, "ADMIN": 2}


def resolve_role(db: Session, username: str) -> Optional[str]:
    """Look up the active role for a login username. None when no
    matching `_tb_SOAppUsers` row exists (or the row is inactive) —
    callers treat None as "not authorised"."""
    row = db.execute(
        text(
            """
            SELECT u.cRole
            FROM [SOAssistant].dbo._tb_SOAppUsers u
            JOIN [BA_00_LPD_CON].dbo._rtblAgents g
                   ON g.idAgents = u.iAgentID
            WHERE LOWER(g.cAgentName) = LOWER(:username)
              AND u.bActive = 1
            """
        ),
        {"username": (username or "").strip()},
    ).mappings().first()
    if not row:
        return None
    return (row["cRole"] or "").strip().upper() or None


def get_current_user_role(
    username: str = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> str:
    """FastAPI dependency — resolves the current session's role on
    every request. A deactivated user's next request 401s immediately
    (no need to invalidate their token manually)."""
    role = resolve_role(db, username)
    if role is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Not authorised — ask your admin to add you to the Sales Order Assistant.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return role


def require_min_role(min_role: str):
    """Factory producing a FastAPI dep that 403s when the caller's
    role is below `min_role`. Call like:
        router = APIRouter(dependencies=[Depends(require_min_role('SUPERVISOR'))])
    …or inline on individual endpoints that need to escalate above
    the router's default."""
    min_rank = _ROLE_RANK[min_role.upper()]

    def _dep(role: str = Depends(get_current_user_role)) -> str:
        if _ROLE_RANK.get(role, -1) < min_rank:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                f"Requires {min_role} or higher.",
            )
        return role

    return _dep


# ---------------- Access rights -----------------------------------------------
# What a user may see and do, by named RIGHT (2026-11-17). Screens and
# endpoints check a RIGHT, never a role:
#   ADMIN               every right, always (and only admins manage access).
#   AGENT / SUPERVISOR  the role's defaults (DEFAULTS below, changed by an
#                       admin in _tb_SORoleRight), then the user's own
#                       changes on top (_tb_SOAppUserRight).
# Mirrored in the frontend (frontend/src/utils/permissions.ts — the list
# is checked by tests/test_rights.py).
#
# (key, area, label) in screen order.
RIGHTS: Tuple[Tuple[str, str, str], ...] = (
    ("orders.assistant", "Orders", "Order Assistant"),
    ("orders.entry", "Orders", "Sales Order Entry: create and edit orders"),
    ("orders.import", "Orders", "Order Import: import PO PDFs"),
    # Not in any role's defaults (2026-12-10): an admin gives it per user.
    ("orders.edi", "Orders", "EDI Orders: open, check and create EDI orders"),
    ("warehouse.switch", "Orders", "Switch own warehouse between 01.HOF_MAK and 01.HOF_POL"),
    ("pricereview.own", "Pricing", "Price review: own imported orders"),
    ("pricereview.approve", "Pricing", "Price review: approve all imports"),
    ("pricing.draft", "Pricing", "Price batches: draft, see cost and GP, Price Alerts"),
    ("pricing.approve", "Pricing", "Price batches: approve & schedule"),
    ("deals.draft", "Pricing", "Volume discount contracts: draft deal loads"),
    ("deals.approve", "Pricing", "Volume discount contracts: approve deals, edit contracts"),
    # 2026-12-10: take a Proposal Document off approved prices / deals or off
    # existing deal lines / list prices (with a reason; kept on record).
    ("proposals.unlink", "Pricing", "Proposal Documents: unlink from approved prices and deals"),
    ("analytics.deliveries", "Analytics", "Deliveries"),
    ("analytics.intake", "Analytics", "Order Intake"),
    ("analytics.csh", "Analytics", "Customer Sales History: view"),
    ("analytics.csh.edit", "Analytics", "Customer Sales History: edit route, rep, on hold and DC"),
    ("analytics.targets", "Analytics", "Targets / forecasting"),
    ("users.view", "Analytics", "Users & Roles: agents' warehouses, who's online"),
)
RIGHT_KEYS = frozenset(k for k, _, _ in RIGHTS)

# Built-in role defaults (until an admin changes them). Same as before
# rights existed, except pricing: no supervisor prices unless switched on,
# and EDI Orders (orders.edi): nobody but admins unless given by hand.
DEFAULTS: Dict[str, frozenset] = {
    "AGENT": frozenset({
        "orders.assistant", "orders.entry", "orders.import", "pricereview.own",
        "analytics.deliveries", "analytics.csh",
    }),
    "SUPERVISOR": frozenset({
        "orders.assistant", "orders.entry", "orders.import", "warehouse.switch",
        "pricereview.own", "pricereview.approve", "proposals.unlink",
        "analytics.deliveries", "analytics.intake", "analytics.csh", "analytics.csh.edit",
        "analytics.targets", "users.view",
    }),
}

# Having one right gives another: an approver can also draft / edit
# batches; editing Customer Sales History needs to see it.
IMPLIES: Dict[str, Tuple[str, ...]] = {
    "pricing.approve": ("pricing.draft",),
    "deals.approve": ("deals.draft",),
    "analytics.csh.edit": ("analytics.csh",),
}


def effective_rights(role: Optional[str], role_rows: Iterable[Tuple[str, bool]] = (),
                     user_rows: Iterable[Tuple[str, bool]] = ()) -> frozenset:
    """Pure: the role's defaults, the admin's changes to the role, then the
    user's own changes; implied rights added last. ADMIN: everything."""
    r = (role or "").upper()
    if r == "ADMIN":
        return RIGHT_KEYS
    out = set(DEFAULTS.get(r, frozenset()))
    for rows in (role_rows, user_rows):
        for key, allow in rows:
            if key not in RIGHT_KEYS:
                continue
            if allow:
                out.add(key)
            else:
                out.discard(key)
    for key, extra in IMPLIES.items():
        if key in out:
            out.update(extra)
    return frozenset(out)


def role_defaults(db: Session, role: str) -> frozenset:
    """A role's defaults as an admin has set them (built-ins + changes)."""
    rows = db.execute(
        text("SELECT cRight, bAllow FROM [SOAssistant].dbo._tb_SORoleRight WHERE cRole = :r"),
        {"r": role},
    ).all()
    return effective_rights(role, [(k, bool(a)) for k, a in rows])


# Rights per username for 30 s: gated endpoints otherwise read two tiny
# tables on every request. Cleared whenever an admin changes access.
_RIGHTS_TTL = 30.0
_rights_cache: Dict[Tuple[str, str], Tuple[float, frozenset]] = {}
_rights_lock = threading.Lock()


def clear_rights_cache() -> None:
    with _rights_lock:
        _rights_cache.clear()


def switched_off(rights: frozenset) -> frozenset:
    """Features switched off on this server (2026-12-11): the Shoprite EDI
    download stays hidden from everyone — admins too — unless
    SHOPRITE_EDI_ENABLED=1 in the server's .env."""
    if not config.SHOPRITE_EDI_ENABLED and "orders.edi" in rights:
        return rights - {"orders.edi"}
    return rights


def load_rights(db: Session, username: str, role: Optional[str]) -> frozenset:
    return switched_off(_load_rights(db, username, role))


def _load_rights(db: Session, username: str, role: Optional[str]) -> frozenset:
    r = (role or "").upper()
    if r == "ADMIN":
        return RIGHT_KEYS
    key = ((username or "").strip().lower(), r)
    now = time.time()
    with _rights_lock:
        hit = _rights_cache.get(key)
        if hit and now - hit[0] < _RIGHTS_TTL:
            return hit[1]
    rows = db.execute(
        text(
            """
            SELECT 'R' AS src, cRight, bAllow
            FROM [SOAssistant].dbo._tb_SORoleRight WHERE cRole = :role
            UNION ALL
            SELECT 'U', ur.cRight, ur.bAllow
            FROM [SOAssistant].dbo._tb_SOAppUserRight ur
            JOIN [SOAssistant].dbo._tb_SOAppUsers u ON u.idAppUser = ur.idAppUser
            JOIN [BA_00_LPD_CON].dbo._rtblAgents g ON g.idAgents = u.iAgentID
            WHERE LOWER(g.cAgentName) = LOWER(:username)
            """
        ),
        {"role": r, "username": (username or "").strip()},
    ).all()
    rights = effective_rights(
        r,
        [(k, bool(a)) for s, k, a in rows if s == "R"],
        [(k, bool(a)) for s, k, a in rows if s == "U"],
    )
    with _rights_lock:
        _rights_cache[key] = (now, rights)
    return rights


def get_current_rights(
    username: str = Depends(get_current_user),
    role: str = Depends(get_current_user_role),
    db: Session = Depends(get_db),
) -> frozenset:
    """FastAPI dependency — the caller's rights."""
    return load_rights(db, username, role)


def require_right(*keys: str):
    """FastAPI dependency: 403 unless the caller has ANY of `keys`."""
    unknown = [k for k in keys if k not in RIGHT_KEYS]
    if unknown or not keys:
        raise ValueError(f"Unknown right(s) {unknown!r}")

    def _dep(rights: frozenset = Depends(get_current_rights)) -> frozenset:
        if not any(k in rights for k in keys):
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "You don't have access to this. Ask an admin to give you access on Users & Roles.",
            )
        return rights

    return _dep


# ---------------- Evolution SDK integration ----------------------------------

def authenticate_against_evolution(SDK, username: str, password: str) -> bool:
    """
    Delegate the credential check to the Evolution SDK. Mirrors the C# usage:
        bool success = Agent.Authenticate("username", "password");
    Returns False on bad credentials, raises on infrastructure errors so the
    caller can surface a useful message to the UI.
    """
    try:
        result = SDK.Agent.Authenticate(username, password)
    except Exception as e:
        # Reraise so the endpoint can map it to a 500 with the SDK message;
        # we don't want to silently swallow DLL / connection problems.
        raise RuntimeError(f"Evolution Agent.Authenticate failed: {e}") from e
    return bool(result)


def apply_agent_to_context(SDK, username: str) -> None:
    """
    Stamp the current thread's DatabaseContext.CurrentAgent so Evolution's
    audit columns record the operator who performed the action.

    Call this on the request-handling thread BEFORE any `.Save()`. The SDK's
    DatabaseContext is thread-local, same as the connection, so this needs
    re-applying per request (worker threads are pooled).
    """
    try:
        from Pastel.Evolution import DatabaseContext
        DatabaseContext.CurrentAgent = SDK.Agent(username)
        logger.info("[auth] CurrentAgent = %r", username)
    except Exception as e:
        # Don't fail the save over this — just log loudly so the audit miss
        # is visible in the backend log.
        logger.warning("[auth] could not set CurrentAgent=%r: %s", username, e)
