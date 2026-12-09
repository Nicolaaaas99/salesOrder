import { useEffect, useRef } from "react";
import { X } from "lucide-react";

/**
 * The app's pop-up notification: small, green, at the TOP MIDDLE of the
 * screen (2026-12-02; was top right), right at the top edge so it stays
 * clear of the screen headers (2026-12-07; was 56px down). Closes by itself after 3 seconds (2026-12-03; was 5)
 * (`autoCloseMs`), or with its X. `action` adds a button, e.g. Undo.
 */
export function Toast({
  message,
  onClose,
  autoCloseMs = 3000,
  action,
  onClick,
}: {
  message: React.ReactNode | null;
  onClose: () => void;
  autoCloseMs?: number;
  action?: { label: string; onClick: () => void };
  /** Clicking the message does this (e.g. go to the batches it mentions). */
  onClick?: () => void;
}) {
  // The timer starts when a message appears and isn't restarted by the
  // screen redrawing (onClose is usually a new function every render).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!message || !autoCloseMs) return;
    const t = window.setTimeout(() => closeRef.current(), autoCloseMs);
    return () => window.clearTimeout(t);
  }, [message, autoCloseMs]);
  if (!message) return null;
  return (
    <div
      role="status"
      className="fixed top-1 left-1/2 -translate-x-1/2 z-[60] max-w-md flex items-start gap-2 rounded border border-green-300 bg-green-50 px-3 py-2 text-xs text-green-800 shadow-lg whitespace-pre-line"
    >
      {onClick ? (
        <button type="button" className="flex-1 text-left hover:underline" onClick={onClick}>
          {message}
        </button>
      ) : (
        <span className="flex-1">{message}</span>
      )}
      {action && (
        <button
          className="font-semibold text-green-900 underline hover:no-underline whitespace-nowrap"
          onClick={() => {
            action.onClick();
          }}
        >
          {action.label}
        </button>
      )}
      <button className="text-green-700 hover:text-green-900" title="Close" onClick={onClose}>
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
