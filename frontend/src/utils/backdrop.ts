import type { MouseEvent } from "react";

/**
 * Close a modal by clicking its backdrop — but only a click that STARTED on
 * the backdrop. A plain onClick also fires when the mouse is pressed inside
 * the modal (e.g. selecting text in an input) and released on the backdrop,
 * which closed the modal by surprise. The flag lives on the DOM element, so
 * a re-render between mouse-down and click doesn't lose it.
 *
 *   <div className="modal-backdrop" {...backdropClose(onClose)}>
 */
export function backdropClose(onClose: () => void) {
  return {
    onMouseDown: (e: MouseEvent<HTMLElement>) => {
      e.currentTarget.dataset.downOnBackdrop = e.target === e.currentTarget ? "1" : "";
    },
    onClick: (e: MouseEvent<HTMLElement>) => {
      const started = e.currentTarget.dataset.downOnBackdrop === "1";
      e.currentTarget.dataset.downOnBackdrop = "";
      if (started && e.target === e.currentTarget) onClose();
    },
  };
}
