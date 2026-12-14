/** Arrow Left leaves a grid box (to the previous box) only when the cursor
 *  is at the very start, or the whole value is selected (as on Tab / click
 *  in). Inside a typed price it just moves the cursor, as normal. */
export function caretAtStart(el: HTMLInputElement): boolean {
  const s = el.selectionStart ?? 0;
  const e = el.selectionEnd ?? 0;
  return (s === 0 && e === 0) || (s === 0 && e === el.value.length);
}
