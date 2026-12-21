// Offline comparison only. The runner owns the records, remaining budget,
// accounts and permissions. Only source IDs can target another reader.
import { catalogView } from "./catalog.mjs";
import { decode } from "./discovery.mjs";

const roles = new Map([
  ["stop", []],
  ["self", ["lead"]],
  ["delegate", ["helper"]],
  ["parallel", ["lead", "helper"]],
]);

function check(ok) {
  if (!ok) throw new Error("Invalid follow-up search.");
}

function subset(ids, available, limit) {
  check(Array.isArray(ids) && ids.length <= limit && new Set(ids).size === ids.length &&
    Array.from(ids).every(id => available.includes(id)));
  return ids;
}

export function planFollowUp({ items, opened, limit, decision }) {
  const index = catalogView(items, "both");
  subset(opened, index.map(item => item.id), index.length);
  const catalog = index.filter(item => !opened.includes(item.id));
  check(opened.length > 0 && Number.isInteger(limit) && limit >= 0 && limit <= catalog.length);
  const { action, focus, targets } = decode(decision, ["action", "focus", "targets"]);
  check(roles.has(action));
  subset(focus, opened, 2);
  subset(targets, catalog.map(item => item.id), limit);
  if (action === "stop") check(!focus.length && !targets.length);
  else check(limit > 0 && focus.length > 0);
  return { readers: [...roles.get(action)], focus, targets, catalog, limit };
}

// Alternate between independent rankings. Each reader gets a turn to add
// a distinct record, even when both ranked the same item first.
export function followUpReads(input, replies) {
  const { readers, catalog, limit } = planFollowUp(input);
  check(Array.isArray(replies) && replies.length === readers.length);
  const ids = catalog.map(item => item.id);
  const ranked = Array.from(replies, reply => {
    const { read } = decode(reply, ["read"]);
    return subset(read, ids, limit);
  });
  const selected = new Set();
  for (let turn = 0; turn < limit; turn++) {
    for (const list of ranked) {
      const next = list.find(id => !selected.has(id));
      if (next !== undefined) selected.add(next);
      if (selected.size === limit) return [...selected];
    }
  }
  return [...selected];
}
