import logging

import config
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from services.forecasting import weeks as fc_weeks
from sqlalchemy import text
from sqlalchemy.orm import Session

import schemas
from auth import (
    authenticate_against_evolution,
    get_current_token,
    get_current_user,
    get_current_user_role,
    get_current_rights,
    issue_token,
    load_rights,
    resolve_role,
    revoke_token,
)
from services.dc_warehouse import can_choose_own_warehouse, set_user_warehouse, user_warehouse
from connection import get_sdk
from database import get_db

logger = logging.getLogger(__name__)


router = APIRouter(prefix="/auth", tags=["auth"])


def _default_warehouse_for(db: Session, agent_username: str) -> Optional[str]:
    """The user's warehouse code, from OUR users table (never Evolution's
    agent record — services/dc_warehouse.py). None when not set yet — pricing
    then falls through to its generic "lowest across warehouses" behaviour
    so the rep can still work."""
    return user_warehouse(db, agent_username)


def _force_ext_order_num(db: Session) -> bool:
    """Read Evolution's OrdersDf.bForceExtOrderNum via the config view. Falls
    to False if the view is missing or the row doesn't exist (fail-open so
    orders can still be placed if the config isn't set up)."""
    try:
        row = db.execute(
            text("SELECT ForceExtOrderNum FROM [SOAssistant].dbo._vw_SOSalesOrderConfig")
        ).mappings().first()
        return bool(row and row["ForceExtOrderNum"])
    except Exception:
        return False


@router.post("/login", response_model=schemas.LoginResponse)
def login(payload: schemas.LoginRequest, db: Session = Depends(get_db)):
    """
    Validate the Evolution operator credentials via the SDK and, on success,
    mint a session token the frontend will send on every subsequent request.
    """
    username = (payload.username or "").strip()
    password = payload.password or ""
    if not username or not password:
        raise HTTPException(400, "Username and password are required")

    if config.DEV_SKIP_SDK_LOGIN:
        # DEV ONLY (config.py): no SDK password check. The agent + app-user
        # checks below still apply.
        logger.warning("DEV_SKIP_SDK_LOGIN: %s logged in without an SDK password check", username)
        ok = True
    else:
        try:
            SDK = get_sdk()
        except Exception as e:
            # Infra problem — SDK didn't load or DB connection failed. The user
            # can't do anything about this; we want it loud in the UI.
            raise HTTPException(500, f"Evolution SDK unavailable: {e}") from e

        try:
            ok = authenticate_against_evolution(SDK, username, password)
        except RuntimeError as e:
            raise HTTPException(500, str(e)) from e

    if not ok:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Invalid username or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Canonicalise the username against the Evolution agent master —
    # whatever the user typed to log in, we always carry forward the
    # exact spelling + casing stored in _rtblAgents. Avoids audit rows
    # ending up as "Brendas" when Evolution has "BrendaS", which used
    # to break string-matched target measurement. Case-insensitive
    # match on the way in; canonical value out.
    agent_row = db.execute(
        text(
            """
            SELECT TOP 1 idAgents, cAgentName
            FROM [BA_00_LPD_CON].dbo._rtblAgents
            WHERE LOWER(cAgentName) = LOWER(:name)
              AND bAgentActive = 1
            """
        ),
        {"name": username},
    ).mappings().first()
    if agent_row:
        username = (agent_row["cAgentName"] or username).strip()
        agent_id = int(agent_row["idAgents"]) if agent_row["idAgents"] is not None else None
    else:
        agent_id = None

    # User-rights gate — Evolution credentials are valid but access to
    # the Sales Order Assistant is a separate whitelist (`_tb_SOAppUsers`).
    # Reject here with a clear message so the frontend can show "ask
    # your admin" rather than a generic "invalid credentials".
    role = resolve_role(db, username)
    if role is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Not authorised — ask your admin to add you to the Sales Order Assistant.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = issue_token(username)
    return schemas.LoginResponse(
        token=token,
        username=username,
        agent_id=agent_id,
        role=role,
        rights=sorted(load_rights(db, username, role)),
        default_warehouse_code=_default_warehouse_for(db, username),
        force_ext_order_num=_force_ext_order_num(db),
    )


@router.post("/heartbeat")
def heartbeat(username: str = Depends(get_current_user)):
    """Keeps the user "online" on Users & Roles while the app is open.
    Memory only (get_current_user stamps the last-seen time) — no DB."""
    return {"ok": True}


@router.post("/logout")
def logout(token: str = Depends(get_current_token)):
    revoke_token(token)
    return {"ok": True}


def _agent_id_for(db: Session, username: str) -> Optional[int]:
    """Resolve a login username to its `_rtblAgents.idAgents`. Returns
    None if the login isn't a known active agent — downstream endpoints
    then fall back to text-matching on cUsername for compatibility."""
    name = (username or "").strip()
    if not name:
        return None
    row = db.execute(
        text(
            """
            SELECT TOP 1 idAgents
            FROM [BA_00_LPD_CON].dbo._rtblAgents
            WHERE LOWER(cAgentName) = LOWER(:name)
              AND bAgentActive = 1
            """
        ),
        {"name": name},
    ).mappings().first()
    return int(row["idAgents"]) if row and row["idAgents"] is not None else None


@router.get("/me", response_model=schemas.MeResponse)
def me(username: str = Depends(get_current_user), db: Session = Depends(get_db)):
    # Re-resolve role on every /me so a mid-session deactivation /
    # role change takes effect at the next hydration. Deactivated →
    # 401, matches the login path's wording.
    role = resolve_role(db, username)
    if role is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Not authorised — ask your admin to add you to the Sales Order Assistant.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return schemas.MeResponse(
        username=username,
        agent_id=_agent_id_for(db, username),
        role=role,
        rights=sorted(load_rights(db, username, role)),
        default_warehouse_code=_default_warehouse_for(db, username),
        force_ext_order_num=_force_ext_order_num(db),
    )


@router.get("/me/badges", response_model=schemas.MyBadges)
def my_badges(
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
    db: Session = Depends(get_db),
):
    """The Pricing tab's count badges, by the caller's rights: imports
    awaiting price approval, price batches awaiting approval, and batches
    sent back to the caller. PERFORMANCE.md: COUNTs on tiny indexed
    SOAssistant tables (~1 ms); polled every 2 min while the tab is visible
    (utils/usePendingReviewCount.ts).

    Price Alerts: a remembered total (services/alert_counts.py), read
    instantly; stale counts are refreshed in ONE background thread at most
    every 15 min, never while this request waits."""
    from services import alert_counts
    from services import deals as dl
    from services import price_alerts as pa
    from services import price_lists as pl
    from services.order_import import store

    reviews = (
        store.count_pending_reviews(db, include_edi="orders.edi" in rights)
        if "pricereview.approve" in rights else 0
    )
    to_approve = sent_back = 0
    if "pricing.approve" in rights:
        to_approve = pl.count_awaiting_approval(db)
    if "pricing.draft" in rights:
        sent_back = pl.count_sent_back(db, username)
    deals_to_approve = deals_sent_back = 0
    if "deals.approve" in rights:
        deals_to_approve = dl.count_awaiting_approval(db)
    if "deals.draft" in rights:
        deals_sent_back = dl.count_sent_back(db, username)
    price_alerts, pending = 0, False
    if "pricing.draft" in rights:   # who sees the Price Alerts card
        alert_counts.refresh_if_stale(pa.PRICE_ALERT_SECTIONS)
        price_alerts = alert_counts.total(pa.PRICE_ALERT_SECTIONS)
        pending = alert_counts.is_refreshing()
    return schemas.MyBadges(reviews=reviews, batches_to_approve=to_approve, batches_sent_back=sent_back,
                            deals_to_approve=deals_to_approve, deals_sent_back=deals_sent_back,
                            price_alerts=price_alerts, counts_pending=pending)


def _start_of_current_week() -> date:
    """Monday that opens the current ISO week (matches the Analytics
    12-week pivot columns + the stale-cutoff logic)."""
    return fc_weeks.week_start(date.today())


@router.get("/me/performance", response_model=schemas.AgentPerformance)
def my_performance(
    username: str = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Current logged-in agent's output across today / this week /
    this month. The three numbers in each row come from one query with
    CASE WHEN buckets so we touch each source table only once per request.

    Litres: derived from our own audit table (CREATE actions for this
    user) joined to the InvNum lines for the current state. We don't
    key off `InvNum.iINVNUMAgentID` because Evolution overwrites that
    column when the order is processed, so attribution would quietly
    swap to whoever handled the invoice.

    Customers called: distinct `cCustomerAccount` from the contact log
    where cUsername matches the agent. One contact row per touch, but a
    repeat call to the same customer the same window doesn't double-
    count — "unique customers I reached" is the useful signal."""
    today = date.today()
    week_start = _start_of_current_week()
    month_start = today.replace(day=1)
    bind = {
        "username": username,
        "today_start": today,
        "week_start": week_start,
        "month_start": month_start,
    }

    # Litres. Chain of PK/FK joins:
    #   audit.iInvNumAutoIndex  →  InvNum.AutoIndex
    #   InvNum.AutoIndex        →  _btblInvoiceLines.iInvoiceID
    #   _btblInvoiceLines.iStockCodeID → StkItem.StockLink
    #
    # Partial-processing wrinkle: when Evolution partially processes an
    # order, the original InvNum row keeps its AutoIndex but a NEW row
    # is created for the remainder, with `OrigDocID` pointing back at
    # the original. The lines on each row carry only that slice's qty,
    # so to get the full ORIGINAL order quantity we need both — which
    # we grab via `OR NUM.OrigDocID = c.iInvNumAutoIndex`.
    #
    # DocState IN (1, 3, 4) matches the rest of the codebase and
    # excludes cancelled orders (DocState=0) so cancelling an order
    # subtracts its litres from the agent's totals.
    # Lower bound for the partial-process branch. A remainder row is
    # always created AFTER its original, and InvNum.AutoIndex is an
    # identity, so every row we could match has AutoIndex >= the
    # agent's earliest order this month. Passing it as a literal param
    # turns the OrigDocID branch into a PK range seek over this month's
    # rows instead of a full InvNum scan (no extra index needed).
    min_row = db.execute(
        text(
            """
            SELECT MIN(iInvNumAutoIndex) AS min_id
            FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit
            WHERE cUsername = :username
              AND cAction = 'CREATE'
              AND dtActionAt >= :month_start
              AND iInvNumAutoIndex IS NOT NULL
            """
        ),
        bind,
    ).mappings().first()
    min_id = min_row["min_id"] if min_row else None

    litres_row = None if min_id is None else db.execute(
        text(
            """
            WITH my_creates AS (
                SELECT iInvNumAutoIndex,
                       CAST(dtActionAt AS DATE) AS action_date
                FROM [SOAssistant].dbo._tb_SOOrderAssistantAudit
                WHERE cUsername = :username
                  AND cAction = 'CREATE'
                  AND dtActionAt >= :month_start
                  AND iInvNumAutoIndex IS NOT NULL
            ),
            -- Two separate branches instead of one `AutoIndex = x OR
            -- OrigDocID = x` join. The OR form defeated the InvNum PK
            -- index and made SQL Server re-scan InvNum per audit row
            -- (observed 2026-11-06: 70-145 s CPU / 17-36M reads per
            -- call, pinning the server). UNION ALL keeps the exact same
            -- row semantics: branch 1 is a PK seek, branch 2 is a PK
            -- range seek from the min_id param (see min_row above).
            -- NB: never write colon-prefixed param names in these SQL
            -- comments: SQLAlchemy binds them, SQL Server ignores them,
            -- and the call fails with "N markers but N+1 parameters".
            matched AS (
                SELECT c.action_date, NUM.AutoIndex
                FROM my_creates c
                JOIN dbo.InvNum NUM ON NUM.AutoIndex = c.iInvNumAutoIndex
                WHERE NUM.DocType = 4 AND NUM.DocState IN (1, 3, 4)
                UNION ALL
                SELECT c.action_date, NUM.AutoIndex
                FROM my_creates c
                JOIN dbo.InvNum NUM ON NUM.OrigDocID = c.iInvNumAutoIndex
                WHERE NUM.DocType = 4 AND NUM.DocState IN (1, 3, 4)
                  AND NUM.AutoIndex > :min_id
                  AND NUM.OrigDocID <> NUM.AutoIndex
            ),
            per_date AS (
                SELECT m.action_date,
                       SUM(ISNULL(LIN.fQuantity, 0) * ISNULL(STK.ulIISize, 0)) AS litres
                FROM matched m
                JOIN dbo._btblInvoiceLines LIN ON LIN.iInvoiceID = m.AutoIndex
                JOIN dbo.StkItem STK           ON STK.StockLink  = LIN.iStockCodeID
                GROUP BY m.action_date
            )
            SELECT
                SUM(CASE WHEN action_date >= :today_start THEN litres ELSE 0 END) AS today,
                SUM(CASE WHEN action_date >= :week_start THEN litres ELSE 0 END) AS week,
                SUM(litres) AS month
            FROM per_date
            """
        ),
        {**bind, "min_id": min_id},
    ).mappings().first()

    calls_row = db.execute(
        text(
            """
            SELECT
                COUNT(DISTINCT CASE WHEN dCallDate >= :today_start THEN cCustomerAccount END) AS today,
                COUNT(DISTINCT CASE WHEN dCallDate >= :week_start THEN cCustomerAccount END) AS week,
                COUNT(DISTINCT cCustomerAccount) AS month
            FROM [SOAssistant].dbo._tb_SOCustomerContactLog
            WHERE cUsername = :username
              AND dCallDate >= :month_start
            """
        ),
        bind,
    ).mappings().first()

    def _win(r, key: str) -> float:
        v = r and r[key]
        try:
            return float(v or 0)
        except Exception:
            return 0.0

    return schemas.AgentPerformance(
        litres=schemas.PerformanceWindow(
            today=_win(litres_row, "today"),
            week=_win(litres_row, "week"),
            month=_win(litres_row, "month"),
        ),
        customers_called=schemas.PerformanceWindow(
            today=_win(calls_row, "today"),
            week=_win(calls_row, "week"),
            month=_win(calls_row, "month"),
        ),
    )


@router.post("/default-warehouse", response_model=schemas.SetDefaultWarehouseResponse)
def set_default_warehouse(
    payload: schemas.SetDefaultWarehouseRequest,
    username: str = Depends(get_current_user),
    rights: frozenset = Depends(get_current_rights),
    db: Session = Depends(get_db),
):
    """Set the logged-in user's OWN warehouse (one of the two DCs) in our
    users table — Evolution's agent record is not touched. Needs the
    "warehouse.switch" right (first-login prompt and the warehouse switcher
    in the top bar); everyone else's is set on Users & Roles."""
    if not can_choose_own_warehouse(rights):
        raise HTTPException(
            403, "Your warehouse is set by an admin. Ask an admin to change it on Users & Roles."
        )
    if not (payload.code or "").strip():
        raise HTTPException(400, "Warehouse code is required")
    me = db.execute(
        text(
            """
            SELECT TOP 1 U.idAppUser
            FROM [SOAssistant].dbo._tb_SOAppUsers U
            JOIN [BA_00_LPD_CON].dbo._rtblAgents G ON G.idAgents = U.iAgentID
            WHERE LOWER(G.cAgentName) = LOWER(:name) AND U.bActive = 1
            """
        ),
        {"name": username},
    ).mappings().first()
    if not me:
        raise HTTPException(404, f"No app user found for '{username}'.")
    code = set_user_warehouse(db, int(me["idAppUser"]), payload.code)
    return schemas.SetDefaultWarehouseResponse(default_warehouse_code=code)
