/**
 * Arrow keys, Home and End move focus between the items of a menu or list
 * (wrapping around). Returns true when the key was handled.
 */
export function moveMenuFocus(
  event: KeyboardEvent,
  items: HTMLElement[]
): boolean {
  if (!items.length) return false;
  // Inside a text field (e.g. a new notebook's name in the menu) these keys
  // move the caret, not the menu focus.
  const target = event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return false;
  }
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next =
    event.key === 'ArrowDown'
      ? items[(index + 1) % items.length]
      : event.key === 'ArrowUp'
        ? items[(index - 1 + items.length) % items.length]
        : event.key === 'Home'
          ? items[0]
          : event.key === 'End'
            ? items[items.length - 1]
            : null;
  if (!next) return false;
  event.preventDefault();
  next.focus();
  return true;
}
