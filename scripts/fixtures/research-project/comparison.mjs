/** @typedef {{supported: string[], wrong: string[], missing: string[], format: boolean, wallMs: number}} Grade */
/** @typedef {"prevented" | "neutral" | "evidence" | "regressed" | "uncertain"} Outcome */

const roles = ["codex", "claude", "lead", "helper", "review", "self"];
const states = ["supported", "wrong", "missing"];

function requireFields(value, fields, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) {
    throw new TypeError(`Expected ${name} to contain exactly ${fields.join(", ")}`);
  }
}

function readGrade(value, role) {
  requireFields(value, [...states, "format", "wallMs"], role);
  const { format, wallMs } = value;
  if (typeof format !== "boolean" || !Number.isSafeInteger(wallMs) || wallMs <= 0) {
    throw new TypeError(`Invalid format flag or wall time for ${role}`);
  }
  const groups = new Map();
  for (const state of states) {
    if (!Array.isArray(value[state])) throw new TypeError(`Expected an array for ${role}.${state}`);
    for (const id of value[state]) {
      if (typeof id !== "string" || !id || id.trim() !== id || groups.has(id)) {
        throw new TypeError(`Invalid or repeated group in ${role}.${state}`);
      }
      groups.set(id, state);
    }
  }
  const wrong = value.wrong.length;
  const score = value.supported.length;
  return { groups, format, wallMs, wrong, score, strict: format && score === groups.size };
}

// Compare the same groups even when net score and error counts are unchanged.
function delta(ids, before, after) {
  const change = (from, to) => ids.filter(id => {
    const a = before.groups.get(id);
    const b = after.groups.get(id);
    return a !== b && (!from || a === from) && (!to || b === to);
  });
  return {
    gained: change(null, "supported"),
    lost: change("supported", null),
    corrected: change("wrong", "supported"),
    filled: change("missing", "supported"),
    introducedWrong: change(null, "wrong"),
    introducedMissing: change(null, "missing"),
    overwritten: change("supported", "wrong"),
    withdrawn: change("wrong", "missing"),
    lostFormat: before.format && !after.format,
    gainedFormat: !before.format && after.format,
    score: after.score - before.score,
    wallMs: after.wallMs - before.wallMs,
  };
}

/**
 * Compare independent drafts, reconciliation and a lead-only recheck against
 * both solo attempts. Supply end-to-end times including any drafts and waits.
 * Deltas subtract the comparator from the review. Only an explicit false
 * verdict belongs in wrong. Keep absent decisions and unsupported evidence
 * in missing. A match documents overlap. Attribution requires separate evidence.
 * @param {Record<"codex" | "claude" | "lead" | "helper" | "review" | "self", Grade>} runs
 */
export function compare(runs) {
  requireFields(runs, roles, "runs");
  const grades = Object.fromEntries(roles.map(role => [role, readGrade(runs[role], role)]));
  const { codex, claude, lead, helper, review, self } = grades;
  const ids = [...lead.groups.keys()].sort();
  if (!ids.length || roles.some(role => {
    const { groups } = grades[role];
    return groups.size !== ids.length || ids.some(id => !groups.has(id));
  })) {
    throw new TypeError("All grades must cover the same nonempty set of groups");
  }

  const strict = Object.fromEntries(roles.map(role => [role, grades[role].strict]));
  // Exact ties go to codex. Keep a descriptive comparator even if neither qualifies.
  const fastest = codex.wallMs <= claude.wallMs ? "codex" : "claude";
  const rank = codex.wrong - claude.wrong || claude.score - codex.score ||
    Number(claude.format) - Number(codex.format) || codex.wallMs - claude.wallMs;
  const best = rank <= 0 ? "codex" : "claude";
  const qualified = strict[best] ? best : null;
  const baselines = {
    lead: delta(ids, lead, review),
    self: delta(ids, self, review),
    codex: delta(ids, codex, review),
    claude: delta(ids, claude, review),
  };
  const vs = {
    ...baselines,
    fastest: baselines[fastest],
    best: baselines[best],
    qualified: qualified ? baselines[qualified] : null,
  };

  const unique = ids.filter(id => helper.groups.get(id) === "supported" && lead.groups.get(id) !== "supported");
  const retained = unique.filter(id => review.groups.get(id) === "supported");
  const contribution = {
    unique,
    retained,
    lost: unique.filter(id => review.groups.get(id) !== "supported"),
    alsoSelf: retained.filter(id => self.groups.get(id) === "supported"),
    corrected: retained.filter(id => lead.groups.get(id) === "wrong"),
    filled: retained.filter(id => lead.groups.get(id) === "missing"),
    duplicate: ids.filter(id => helper.groups.get(id) === "supported" && lead.groups.get(id) === "supported"),
    alsoWrong: vs.lead.introducedWrong.filter(id => helper.groups.get(id) === "wrong"),
  };

  /** @type {Outcome} */
  let outcome = "uncertain";
  if (vs.lead.lost.length || vs.lead.introducedWrong.length || vs.lead.lostFormat) outcome = "regressed";
  else if (strict.review && contribution.corrected.length) {
    // Shared corrections remain visible, even when they cannot establish an incremental gain.
    if (contribution.corrected.some(id => self.groups.get(id) !== "supported")) outcome = "prevented";
  } else if (strict.review && contribution.filled.length) outcome = "evidence";
  else if (strict.review && strict.lead && strict.codex && strict.claude) outcome = "neutral";

  return { fastest, qualified, best, strict, vs, helper: contribution, outcome };
}
