// Offline comparison only. The runner owns the catalog and the chosen view.
// Explicit projection keeps bodies, URLs, origin groups and answer keys out.
function check(ok) {
  if (!ok) throw new Error("Invalid research catalog or substitution.");
}

const text = s => typeof s === "string" && s.trim().length > 0 && s.length <= 140;
const id = s => typeof s === "string" && /^[A-Z][0-9]{2}$/.test(s);

export function catalogView(items, view) {
  check(["titles", "sources", "both"].includes(view));
  check(Array.isArray(items) && items.length > 0 && items.length <= 100);
  const seen = new Set();
  return Array.from(items, item => {
    check(id(item?.id) && !seen.has(item.id));
    seen.add(item.id);
    const { title, source = null, date = null } = item;
    check(text(title) && (source === null || text(source)));
    if (date !== null) {
      check(typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date));
      const instant = new Date(date);
      check(Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === date);
    }
    const row = { id: item.id };
    if (view !== "sources") row.title = title;
    if (view !== "titles") Object.assign(row, { source, date });
    return row;
  });
}

// Keep the evidence count and catalog order fixed for a verifier recheck.
// The runner must independently establish that the substitute is neutral.
export function substitute({ available, selected, remove, insert }) {
  check(Array.isArray(available) && available.length <= 100 && Array.from(available).every(id));
  const allowed = new Set(available);
  check(allowed.size === available.length);
  check(Array.isArray(selected) && selected.length <= available.length);
  const chosen = new Set(selected);
  check(chosen.size === selected.length && [...chosen].every(key => allowed.has(key)));
  check(chosen.has(remove) && allowed.has(insert) && !chosen.has(insert));
  chosen.delete(remove);
  chosen.add(insert);
  return available.filter(key => chosen.has(key));
}
