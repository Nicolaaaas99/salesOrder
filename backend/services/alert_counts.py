"""Remembered counts for badges whose lists are expensive to work out
(2026-12-08). First user: the Price Alerts card (open orders, invoices,
warehouse prices, broken price-list rows, PO vs our prices).

The standard for every badge in the app: the badge poll (GET
/auth/me/badges, every 2 min) must only READ a number, never run a heavy
query. Cheap counts (a COUNT on a small SOAssistant table) are read
directly. Expensive ones go through here:

  * record(section, n)  — the endpoint that just built the full list (a
    supervisor opened the page) stores its count. Free: the work was done.
  * total(sections)     — what the badge shows; returns at once.
  * refresh_if_stale()  — called by the badge poll. When a count is missing
    or older than MAX_AGE_SECONDS, ONE background thread works out the stale
    ones (shared by every user, never two at once). The poll doesn't wait.

PERFORMANCE.md: cost = one full run of each list per 15 min at most, only
while someone with the right is online, however many sessions are open.
Opening the page in between resets the clock for free.

Process-local, like short_cache: the app runs as one backend process.
"""
import logging
import threading
import time
from typing import Callable, Dict, Iterable, Optional, Tuple

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

MAX_AGE_SECONDS = 15 * 60
# A section whose compute failed (schema missing, timeout) isn't retried
# before this, so a broken query can't run on every poll.
RETRY_AFTER_FAIL_SECONDS = 15 * 60

_lock = threading.Lock()
# section -> (monotonic time stored, count)
_counts: Dict[str, Tuple[float, int]] = {}
_failed_at: Dict[str, float] = {}
_computers: Dict[str, Callable[[Session], int]] = {}
_running = False


def register(section: str, compute: Callable[[Session], int]) -> None:
    """How to work out a section's count from scratch (set at import time by
    the router that owns the list)."""
    _computers[section] = compute


def record(section: str, count: int) -> None:
    with _lock:
        _counts[section] = (time.monotonic(), int(count))
        _failed_at.pop(section, None)


def total(sections: Iterable[str]) -> int:
    with _lock:
        return sum(_counts[s][1] for s in sections if s in _counts)


def is_refreshing() -> bool:
    """A background refresh is running: the badge poll tells the browser to
    ask again in a few seconds instead of waiting for the next 2-min poll."""
    with _lock:
        return _running


def _stale(sections: Iterable[str], now: float) -> list:
    out = []
    for s in sections:
        if s not in _computers:
            continue
        hit = _counts.get(s)
        failed = _failed_at.get(s)
        if failed is not None and now - failed < RETRY_AFTER_FAIL_SECONDS:
            continue
        if hit is None or now - hit[0] >= MAX_AGE_SECONDS:
            out.append(s)
    return out


def refresh_if_stale(sections: Iterable[str],
                     start: Optional[Callable[[Callable[[], None]], None]] = None) -> bool:
    """Start one background refresh of the stale sections, unless one is
    already running. Returns True when a refresh was started. `start` is
    for tests (runs the job inline)."""
    global _running
    now = time.monotonic()
    with _lock:
        if _running:
            return False
        todo = _stale(sections, now)
        if not todo:
            return False
        _running = True

    def job() -> None:
        global _running
        try:
            _compute(todo)
        finally:
            with _lock:
                _running = False

    if start is not None:
        start(job)
    else:
        threading.Thread(target=job, name="alert-counts", daemon=True).start()
    return True


def _compute(sections: Iterable[str]) -> None:
    from database import SessionLocal
    db = SessionLocal()
    try:
        for s in sections:
            began = time.monotonic()
            try:
                record(s, _computers[s](db))
                logger.info("alert-counts: %s refreshed in %.1fs", s, time.monotonic() - began)
            except Exception as e:  # noqa: BLE001 — table missing, timeout, DB down
                try:
                    db.rollback()
                except Exception:  # noqa: BLE001
                    pass
                with _lock:
                    _failed_at[s] = time.monotonic()
                logger.warning("alert-counts: %s not refreshed: %s", s, e)
    finally:
        db.close()


def _reset_for_tests() -> None:
    global _running
    with _lock:
        _counts.clear()
        _failed_at.clear()
        _running = False
