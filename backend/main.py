import logging
import sys
import time

from fastapi import FastAPI, APIRouter, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy.exc import OperationalError

import config
from request_context import current_request_path
from routers import auth, lookups, sales_orders, debug, history, contact_log, analytics, order_intake, order_import, drafts, price_review, targets, admin, forecasting, pricing, price_alerts, deals, shoprite_edi, proposals
from connection import connect

# Log to stdout so IIS httpPlatformHandler writes it to backend\logs\stdout_*.log
logging.basicConfig(
    level=logging.INFO,
    stream=sys.stdout,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
perf_logger = logging.getLogger("perf")

app = FastAPI(title="Sales Order API")


@app.exception_handler(OperationalError)
async def _db_busy(request: Request, exc: OperationalError):
    """A query that ran past DB_QUERY_TIMEOUT_SECONDS (ODBC HYT00) or lost its
    connection: a short, plain message instead of a bare 500 (2026-12-09)."""
    if "HYT00" in str(exc):
        logging.getLogger(__name__).warning("DB timeout on %s", request.url.path)
        return JSONResponse(status_code=503, content={
            "detail": "The database is busy and took too long. Try again in a moment."})
    logging.getLogger(__name__).exception("DB error on %s", request.url.path)
    return JSONResponse(status_code=503, content={"detail": "Couldn't reach the database. Try again in a moment."})


@app.middleware("http")
async def _timing_middleware(request: Request, call_next):
    """Tag every SQL statement with the API path (for the SLOW SQL log) and
    log any request slower than SLOW_REQUEST_SECONDS."""
    token = current_request_path.set(f"{request.method} {request.url.path}")
    started = time.perf_counter()
    try:
        return await call_next(request)
    finally:
        elapsed = time.perf_counter() - started
        if elapsed >= config.SLOW_REQUEST_SECONDS:
            perf_logger.warning(
                "SLOW REQUEST %.2fs %s %s", elapsed, request.method, request.url.path
            )
        current_request_path.reset(token)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

api = APIRouter(prefix="/api")
api.include_router(auth.router)
api.include_router(deals.router)
api.include_router(lookups.router)
api.include_router(sales_orders.router)
api.include_router(debug.router)
api.include_router(history.router)
api.include_router(contact_log.router)
api.include_router(analytics.router)
api.include_router(order_intake.router)
api.include_router(order_import.router)
api.include_router(order_import.files_router)   # PDF links opened in a tab (ticket, no header)
api.include_router(shoprite_edi.router)          # Shoprite EDI inbox (/order-import/edi/...)
api.include_router(drafts.router)
api.include_router(price_review.router)
api.include_router(targets.router)
api.include_router(admin.router)
api.include_router(forecasting.router)
api.include_router(pricing.router)
api.include_router(price_alerts.router)
api.include_router(proposals.router)                # Prop Docs (2026-12-10)
app.include_router(api)


@app.on_event("startup")
def startup_event():
    try:
        connect()
    except Exception as e:
        logging.getLogger("startup").warning("Evolution SDK failed to connect on startup: %s", e)
    # Pricing: write any scheduled price changes that are due but missed
    # (SQL Agent job didn't run, server was down). In a thread so start-up
    # never waits on it; it never raises.
    import threading
    from services.price_lists import apply_due_on_startup
    threading.Thread(target=apply_due_on_startup, name="pricing-catch-up", daemon=True).start()


@app.get("/api/health")
def health():
    return {"status": "ok"}
