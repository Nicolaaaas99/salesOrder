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
const NONE: MyBadges = { reviews: 0, batches_to_approve: 0, batches_sent_back: 0, deals_to_approve: 0, deals_sent_back: 0 };

/**
 * The Pricing tab's badges, by the user's rights (GET /auth/me/badges):
 * imports awaiting price approval ("pricereview.approve"), price batches
 * awaiting approval ("pricing.approve") and the user's batches sent back
 * to them ("pricing.draft"). Users with none of those never call it.
 *
 * PERFORMANCE.md: COUNTs on tiny indexed SOAssistant tables (~1 ms). Runs
 * every 2 min while the tab is visible, on window focus (throttled to
 * 30 s), when the tab becomes visible again, and on REVIEWS_CHANGED_EVENT —
 * never more than one request at once.
 */
export function useMyBadges(enabled: boolean): MyBadges {
  const [badges, setBadges] = useState<MyBadges>(NONE);
  const inflight = useRef(false);

  const refresh = useCallback(() => {
    if (!enabled || inflight.current) return;
    inflight.current = true;
    auth
      .getMyBadges()
      .then(setBadges)
      .catch(() => {})
      .finally(() => {
        inflight.current = false;
      });
  }, [enabled]);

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
