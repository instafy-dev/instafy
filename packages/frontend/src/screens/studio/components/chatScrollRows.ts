const ROW_SELECTOR = "[data-chat-scroll-message-id]";
type RowList = NodeListOf<HTMLElement>;

// Scroll snapshots and jump reveals need the same DOM order. Cache only the
// elements, never their positions. A prepend or reorder can be followed by a
// synchronous layout effect before the mutation callback has run.
const lists = new WeakMap<HTMLElement, () => RowList>();

function containsRow(nodes: NodeList) {
  for (const node of nodes) {
    if (node instanceof Element && (node.matches(ROW_SELECTOR) || node.querySelector(ROW_SELECTOR))) return true;
  }
  return false;
}

export function trackChatScrollRows(scroller: HTMLElement) {
  if (typeof MutationObserver === "undefined") return () => {};
  let rows: RowList | null = null;
  // Revealing a body or streaming text into a row leaves the shell order
  // intact. Check just the changed subtrees before discarding the list.
  const invalidate = (records: MutationRecord[]) => {
    if (rows && records.some(record => record.type === "attributes" ||
      containsRow(record.addedNodes) || containsRow(record.removedNodes))) rows = null;
  };
  const observer = new MutationObserver(invalidate);
  observer.observe(scroller, {
    subtree: true, childList: true, attributeFilter: ["data-chat-scroll-message-id"],
  });
  lists.set(scroller, () => {
    invalidate(observer.takeRecords());
    return rows ??= scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR);
  });
  return () => {
    observer.disconnect();
    lists.delete(scroller);
  };
}

export function chatScrollRows(scroller: HTMLElement): RowList {
  return lists.get(scroller)?.() ?? scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR);
}

// A continuous swipe usually keeps the same first row for many frames.
// Only remember its index in this DOM order. The shells stack without
// overlapping. In the gap above a shell also check the preceding bottom.
const lastIndex = new WeakMap<RowList, number>();

export function firstRowBelow(rows: RowList, top: number) {
  const previous = lastIndex.get(rows);
  if (previous !== undefined) {
    const rect = rows[previous].getBoundingClientRect();
    if (rect.bottom > top && (rect.top <= top || previous === 0 || rows[previous - 1].getBoundingClientRect().bottom <= top)) {
      return { index: previous, rect };
    }
    if (rect.bottom <= top && previous + 1 < rows.length) {
      const next = rows[previous + 1].getBoundingClientRect();
      if (next.bottom > top) {
        lastIndex.set(rows, previous + 1);
        return { index: previous + 1, rect: next };
      }
    }
  }

  // Message shells stay in transcript order even when their bodies are deferred.
  let low = 0;
  let high = rows.length;
  let first;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const rect = rows[middle].getBoundingClientRect();
    if (rect.bottom <= top) low = middle + 1;
    else {
      high = middle;
      first = { index: middle, rect };
    }
  }
  if (first) lastIndex.set(rows, first.index);
  return first;
}
