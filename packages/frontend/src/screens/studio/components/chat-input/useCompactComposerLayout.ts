import { useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { CHAT_INPUT_LINE_HEIGHT_PX, compactDraftTextHeight } from "./chatInputGrowth";

type Layout = {
  multiline: boolean;
  paneHeight?: number;
  textHeight?: number;
};

const inline: Layout = { multiline: false };

// A draft can fit on one line after the buttons move down, yet wrap again if
// they return. Compare that line's actual text (including mention chips) with
// the space it would have *beside* the controls to avoid a resize loop.
function wrapsBesideControls(input: HTMLElement, row: HTMLElement, lineHeight: number) {
  const style = getComputedStyle(input);
  const contentHeight = input.scrollHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  if (contentHeight > lineHeight * 1.5) return true;
  if (!row.hasAttribute("data-multiline") || !input.textContent) return false;
  const line = document.createRange();
  line.selectNodeContents(input.firstElementChild ?? input);
  const controls = row.firstElementChild!.getBoundingClientRect().width +
    row.lastElementChild!.getBoundingClientRect().width;
  const gaps = 2 * parseFloat(getComputedStyle(row).columnGap);
  return line.getBoundingClientRect().width + controls + gaps >= row.getBoundingClientRect().width - 1;
}

// A keyboard resize can leave the caret below the new scroll box until the
// next keystroke. Only reveal on resize, never while reading older lines.
function revealCaret(input: HTMLElement) {
  const selection = document.getSelection();
  if (document.activeElement !== input || !selection?.isCollapsed || !selection.rangeCount ||
      !input.contains(selection.anchorNode)) return;
  // WebKit can retain a one-line scroll offset after the draft fits again.
  if (input.scrollHeight <= input.clientHeight) {
    if (input.scrollTop) input.scrollTop = 0;
    return;
  }
  const caret = selection.getRangeAt(0).getBoundingClientRect();
  const box = input.getBoundingClientRect();
  if (!caret.height || (caret.top >= box.top && caret.bottom <= box.bottom)) return;
  const delta = caret.top < box.top ? caret.top - box.top : caret.bottom - box.bottom;
  const line = parseFloat(getComputedStyle(input).lineHeight) || CHAT_INPUT_LINE_HEIGHT_PX;
  input.scrollTop = Math.round((input.scrollTop + delta) / line) * line;
}

/** Reflow the existing Lexical field. Neither a restored draft nor a change
 * to the recipient strip necessarily involves typing or a viewport resize. */
export function useCompactComposerLayout(
  formRef: RefObject<HTMLFormElement | null>,
  overlayRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  viewportHeight: number,
) {
  const [layout, setLayout] = useState(inline);
  useLayoutEffect(() => {
    const form = formRef.current;
    const row = form?.querySelector<HTMLElement>(".chat-composer-text-row--inline");
    const input = row?.querySelector<HTMLElement>('[role="textbox"]');
    const content = form?.firstElementChild;
    if (!enabled || !form || !content || !row || !input || typeof ResizeObserver === "undefined") return;
    // The pane can end below a header, even after the visible viewport has
    // been adjusted for the keyboard. Standalone previews can overflow.
    const parent = overlayRef.current?.offsetParent;
    const pane = parent && getComputedStyle(parent).overflowY !== "visible" ? parent : null;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!input.clientWidth) return;
      const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || CHAT_INPUT_LINE_HEIGHT_PX;
      // Keep the text column stable when a delivered row disappears. On a
      // phone, don't move the buttons back beside a live continuous draft.
      const multiline = input.hasAttribute("data-continuous") || wrapsBesideControls(input, row, lineHeight);
      const paneHeight = pane?.clientHeight;
      const formLimit = parseFloat(getComputedStyle(form).maxHeight) || viewportHeight;
      const room = Math.min(paneHeight ?? viewportHeight, formLimit);
      const textHeight = multiline ? compactDraftTextHeight(room - (form.scrollHeight - input.clientHeight), lineHeight) : undefined;
      setLayout(previous => previous.multiline === multiline && previous.paneHeight === paneHeight &&
        previous.textHeight === textHeight ? previous : { multiline, paneHeight, textHeight });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const size = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === input)) revealCaret(input);
      schedule();
    });
    if (pane) size.observe(pane);
    size.observe(form);
    size.observe(content);
    size.observe(input);
    size.observe(row);
    size.observe(row.lastElementChild!);
    // A shortened line can fit beside the buttons again without resizing
    // the full-width editor. Lexical also syncs programmatic edits here.
    const text = new MutationObserver(() => {
      if (!row.hasAttribute("data-multiline") || input.textContent) return schedule();
      // Waiting a frame after Lexical clears the draft paints the sent
      // message above an empty, still-expanded composer.
      cancelAnimationFrame(frame);
      flushSync(measure);
    });
    text.observe(input, { subtree: true, childList: true, characterData: true, attributeFilter: ["data-continuous"] });
    measure();
    return () => {
      size.disconnect();
      text.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [enabled, formRef, overlayRef, viewportHeight]);
  return enabled ? layout : inline;
}
