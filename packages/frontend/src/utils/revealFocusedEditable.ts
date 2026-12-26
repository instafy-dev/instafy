/** Reveal the existing editor inside its own scroll area without moving focus
 * or scrolling the surrounding page. Call on viewport/layout changes only, so
 * ordinary scrolling away from the focused field remains possible. */
export function revealFocusedEditable(scroller: HTMLElement | null, {
  inset = 4,
  context,
}: { inset?: number; context?: HTMLElement | null } = {}) {
  const field = document.activeElement;
  if (!(field instanceof HTMLElement) || !scroller?.contains(field) ||
    !field.matches("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return;
  const visible = scroller.getBoundingClientRect();
  const focused = field.getBoundingClientRect();
  if (visible.height <= 0 || focused.height <= 0) return;
  const top = visible.top + inset;
  const bottom = visible.bottom - inset;
  // Prefer the whole editing task (for example, field and Send) when it fits;
  // very short screens still prioritize the field and allow ordinary scroll.
  const contextBounds = context?.contains(field) ? context.getBoundingClientRect() : null;
  const target = contextBounds && contextBounds.height > 0 && contextBounds.height <= bottom - top
    ? contextBounds : focused;
  // Aligning the top of a long draft can put the line being edited below
  // the keyboard. Reveal the existing caret without changing the selection.
  if (field.isContentEditable && target.height > bottom - top) {
    const selection = field.ownerDocument.getSelection();
    if (selection?.isCollapsed && selection.rangeCount && field.contains(selection.focusNode)) {
      const range = selection.getRangeAt(0);
      // An empty editor may have no measurable text range yet.
      let caret = field.textContent ? range.getBoundingClientRect() : focused;
      if (caret.height > 0) {
        // A capped editor can scroll independently of its containing form.
        if (caret.top < focused.top || caret.bottom > focused.bottom) {
          field.scrollTop += caret.top < focused.top
            ? Math.floor(caret.top - focused.top) : Math.ceil(caret.bottom - focused.bottom);
          caret = range.getBoundingClientRect();
        }
        scroller.scrollTop += (caret.top + caret.bottom - visible.top - visible.bottom) / 2;
        return;
      }
    }
  }
  if (target.top < top || target.height > bottom - top) {
    scroller.scrollTop += target.top - top;
  } else if (target.bottom > bottom) {
    scroller.scrollTop += target.bottom - bottom;
  }
}
