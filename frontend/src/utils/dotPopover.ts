/** Only one dot pop-up open at a time (2026-12-03): a dot that opens tells
 *  the others, which close. Clicking a dot doesn't reach the "click
 *  elsewhere closes it" listener (the dot stops the click), so without this
 *  a second dot's pop-up opened on top of the first. */
const EVENT = "dotpopover:open";
let nextId = 1;

export function newPopoverId(): number {
  return nextId++;
}

export function announceOpen(id: number): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: id }));
}

/** Calls `close` when another pop-up opens. Returns the unsubscribe. */
export function onOtherOpen(id: number, close: () => void): () => void {
  const fn = (e: Event) => {
    if ((e as CustomEvent<number>).detail !== id) close();
  };
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
