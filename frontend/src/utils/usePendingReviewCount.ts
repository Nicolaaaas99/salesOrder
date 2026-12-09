import { useCallback, useEffect, useRef, useState } from "react";
import { auth, type MyBadges } from "../api/client";
import { useFocusRefresh } from "./useFocusRefresh";

/** Fired after an import review or a price batch changes state (submitted,
 *  approved, sent back, ...) so the badges update at once instead of
 *  waiting for the next poll. */
export const REVIEWS_CHANGED_EVENT = "import-reviews:changed";

export function notifyReviewsChanged() {
  window.dispatchEvent(new CustomEvent(REVIEWS_CHANGED_EVENT));
}

/** Same event: a price batch was sent for approval / approved / sent back. */
export const notifyBatchesChanged = notifyReviewsChanged;

const BADGE_POLL_MS = 120_000;
const PENDING_RETRY_MS = 5_000;
const PENDING_RETRIES = 6;   // 30 s at most, then the normal 2-min poll
const NONE: MyBadges = {
  reviews: 0, batches_to_approve: 0, batches_sent_back: 0, deals_to_approve: 0, deals_sent_back: 0, price_alerts: 0,
  counts_pending: false,
};

/**
 * The Pricing tab's badges, by the user's rights (GET /auth/me/badges):
 * imports awaiting price approval ("pricereview.approve"), price batches
 * awaiting approval ("pricing.approve") and the user's batches sent back
 * to them ("pricing.draft"). Users with none of those never call it.
 *
 * THE STANDARD for every count badge in the app (2026-12-08): the count
 * comes from this one poll, and the poll only reads. A count that is
 * expensive to work out (e.g. Price Alerts) is remembered on the server
 * (services/alert_counts.py), never computed on the poll. After a screen
 * changes or reloads something a badge counts, call notifyReviewsChanged()
 * so the badges update at once. Show it with <CountBadge>.
 *
 * PERFORMANCE.md: COUNTs on tiny indexed SOAssistant tables (~1 ms). Runs
 * every 2 min while the tab is visible, on window focus (throttled to
 * 30 s), when the tab becomes visible again, and on REVIEWS_CHANGED_EVENT —
 * never more than one request at once.
 */
export function useMyBadges(enabled: boolean): MyBadges {
  const [badges, setBadges] = useState<MyBadges>(NONE);
  const inflight = useRef(false);
  // counts_pending: the server is still working out a remembered count (e.g.
  // the first poll after a restart). Ask again in 5 s, a few times at most,
  // instead of showing nothing until the next 2-min poll.
  const pendingRetries = useRef(0);
  const retryTimer = useRef<number | null>(null);

  const refresh = useCallback(() => {
    if (!enabled || inflight.current) return;
    inflight.current = true;
    auth
      .getMyBadges()
      .then((b) => {
        setBadges(b);
        if (retryTimer.current != null) window.clearTimeout(retryTimer.current);
        retryTimer.current = null;
        if (b.counts_pending && pendingRetries.current < PENDING_RETRIES) {
          pendingRetries.current += 1;
          retryTimer.current = window.setTimeout(() => {
            retryTimer.current = null;
            refresh();
          }, PENDING_RETRY_MS);
        } else if (!b.counts_pending) {
          pendingRetries.current = 0;
        }
      })
      .catch(() => {})
      .finally(() => {
        inflight.current = false;
      });
  }, [enabled]);

  useEffect(() => () => {
    if (retryTimer.current != null) window.clearTimeout(retryTimer.current);
  }, []);

  useFocusRefresh(refresh);

  useEffect(() => {
    if (!enabled) {
      setBadges(NONE);
      return;
    }
    refresh();
    const poll = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const id = window.setInterval(poll, BADGE_POLL_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(REVIEWS_CHANGED_EVENT, refresh);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(REVIEWS_CHANGED_EVENT, refresh);
    };
  }, [enabled, refresh]);

  return badges;
}
