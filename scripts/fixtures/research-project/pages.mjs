import { catalogView } from "./catalog.mjs";

function check(ok) {
  if (!ok) throw new Error("Invalid search budget or evidence handoff.");
}

// Divide the same ordered index and total reading allowance between
// independent searches or sequential passes. The runner decides the order.
export function searchPages({ items, count, budget }) {
  const index = catalogView(items, "both");
  check(Number.isInteger(count) && count > 0 && index.length % count === 0);
  check(Number.isInteger(budget) && budget > 0 && budget <= index.length && budget % count === 0);
  const size = index.length / count;
  return Array.from({ length: count }, (_, i) => ({
    catalog: index.slice(i * size, (i + 1) * size),
    limit: budget / count,
  }));
}

function subset(ids, available, limit) {
  check(Array.isArray(ids) && ids.length <= limit);
  const chosen = new Set(ids);
  check(chosen.size === ids.length && [...chosen].every(id => available.includes(id)));
  return chosen;
}

// Offline scoring only. Give a skipped page an empty list. A reader cannot
// draw on another page's allowance or forward an unopened record.
export function traceSelection({ items, count, budget, reads, selected, limit, required }) {
  const pages = searchPages({ items, count, budget });
  check(Array.isArray(reads) && reads.length === count);
  check(Number.isInteger(limit) && limit > 0 && limit <= budget);
  const opened = new Set();
  for (const [i, page] of pages.entries()) {
    const ids = page.catalog.map(item => item.id);
    for (const id of subset(reads[i], ids, page.limit)) opened.add(id);
  }
  const kept = subset(selected, [...opened], limit);
  const available = pages.flatMap(page => page.catalog.map(item => item.id));
  const needed = subset(required, available, limit);
  check(needed.size > 0);
  return {
    opened: available.filter(id => opened.has(id)),
    selected: available.filter(id => kept.has(id)),
    missed: available.filter(id => needed.has(id) && !opened.has(id)),
    lost: available.filter(id => needed.has(id) && opened.has(id) && !kept.has(id)),
  };
}
