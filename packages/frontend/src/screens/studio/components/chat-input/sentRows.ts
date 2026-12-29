const slideId = "instafy-row-slide";

export function clearSentRows(input: HTMLElement | null) {
  const paragraph = input?.firstElementChild;
  if (paragraph?.hasAttribute("data-clearing-text")) {
    paragraph.getAnimations().find(animation => animation.id === slideId)?.cancel();
  }
  paragraph?.removeAttribute("data-sent-text");
  paragraph?.removeAttribute("data-clearing-text");
}

// Measure before Lexical removes the prefix, then apply the decoration after
// the discrete update. Browser line breaks account for font, zoom and emoji.
export function measureSentRows(input: HTMLElement, removed: number) {
  const paragraph = input.firstElementChild;
  const text = paragraph?.firstElementChild?.firstChild;
  if (!(paragraph instanceof HTMLElement) || !(text instanceof Text) || !text.length) return;
  const range = input.ownerDocument.createRange();
  if (!range.getBoundingClientRect || removed > text.length) return;
  const topAt = (node: Text, offset: number) => {
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    return range.getBoundingClientRect().top;
  };
  const previous = paragraph.dataset.sentText ?? "";
  const lineHeight = parseFloat(getComputedStyle(paragraph).lineHeight);
  const empty = removed === text.length;
  const top = paragraph.getBoundingClientRect().top;
  const nextTop = empty ? top + paragraph.offsetHeight : topAt(text, removed);
  const rows = Math.round((nextTop - top) / lineHeight);
  if (!Number.isFinite(rows) || rows < 0 || (!rows && !removed)) return;

  // Find the first glyph on the same row as the live suffix.
  const rowStart = (node: Text, end: number, rowTop: number) => {
    let start = 0;
    while (start < end) {
      const mid = Math.floor((start + end) / 2);
      if (topAt(node, mid) < rowTop - lineHeight / 2) start = mid + 1;
      else end = mid;
    }
    return start;
  };
  const delivered = previous + text.data.slice(0, removed);
  let split = 0;
  if (empty) {
    split = delivered.length;
  } else if (rows) {
    split = previous.length + rowStart(text, removed, nextTop);
    // Narrowing the composer can wrap the gray ::before itself. A Range
    // cannot address pseudo-elements, so measure that row in an inert sibling
    // only when the break is outside the editable text. Never edit Lexical.
    if (previous && split === previous.length) {
      const probe = input.ownerDocument.createElement("div");
      probe.inert = true;
      probe.className = input.className;
      probe.dir = paragraph.dir;
      probe.style.cssText = `position:absolute;visibility:hidden;width:${getComputedStyle(paragraph).width}`;
      const combined = input.ownerDocument.createTextNode(previous + text.data);
      probe.append(combined);
      input.after(probe);
      try {
        split = rowStart(combined, delivered.length, topAt(combined, delivered.length));
      } finally {
        probe.remove();
      }
    }
  }
  const sent = delivered.slice(split);
  const clearing = delivered.slice(0, split);

  return () => {
    if (paragraph !== input.firstElementChild) return;
    // Keep the sent part of a shared line out of selection, undo and the draft.
    if (sent) paragraph.dataset.sentText = sent;
    else delete paragraph.dataset.sentText;
    if (!clearing || !paragraph.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    // The bottom-anchored composer can shrink. Animate only the distance the
    // remaining text actually rises, never shift it sideways or back down.
    const rise = top + rows * lineHeight - paragraph.getBoundingClientRect().top;
    if (rise <= 0) return;
    paragraph.dataset.clearingText = clearing;
    const slide = paragraph.animate(
      [{ transform: `translateY(${rise}px)` }, { transform: "translateY(0)" }],
      { id: slideId, duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
    slide.onfinish = () => { delete paragraph.dataset.clearingText; };
  };
}

// A growing word or a narrower composer can move the first editable word
// off the mixed row even without a new delivery.
export function trimSentRows(input: HTMLElement) {
  if (!input.firstElementChild?.hasAttribute("data-sent-text")) return;
  if (!input.textContent || input.childElementCount !== 1 || input.firstElementChild.childElementCount !== 1) {
    clearSentRows(input);
    return;
  }
  measureSentRows(input, 0)?.();
}
