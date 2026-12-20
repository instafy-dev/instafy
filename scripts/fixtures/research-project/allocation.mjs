// Both readers see the same catalog. Only the trusted runner knows which
// records can be opened or how much of the shared allowance is reserved.
export function allocate({ available, limit, lead, helper, reserve }) {
  const valid = value => Array.isArray(value) && value.length <= 100 &&
    new Set(value).size === value.length;
  const id = value => typeof value === "string" && /^[A-Z][0-9]{2}$/.test(value);
  if (!valid(available) || !Array.from(available).every(id) ||
      !Number.isInteger(limit) || limit < 1 || limit > available.length ||
      (reserve !== undefined && (!Number.isInteger(reserve) || reserve < 0 || reserve > limit)) ||
      ![lead, helper].every(list => valid(list) && list.length === limit &&
        Array.from(list).every(item => available.includes(item)))) {
    throw new Error("Invalid follow-up allocation.");
  }

  // Without a reservation use the same alternating order as discovery.
  // With a reservation the helper fills the unreserved slots in rank order.
  const selected = lead.slice(0, reserve ?? 0);
  for (let i = 0; selected.length < limit; i++) {
    const queue = reserve === undefined && i % 2 === 0 ? lead : helper;
    selected.push(queue.find(item => !selected.includes(item)));
  }
  return {
    selected,
    added: selected.filter(item => !lead.includes(item)),
    displaced: lead.filter(item => !selected.includes(item)),
  };
}
