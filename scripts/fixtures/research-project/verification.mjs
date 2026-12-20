// Offline comparison only. The runner owns the case, account, budget and usage
// records. No reference answer or grade is an input to a research request.
import { decode, step } from "./discovery.mjs";

const labels = ["A", "B", "C", "D"];
const variants = ["control", "skill", "origin", "coverage", "usage"];
const skill = "Identify the assumption most likely to change the decision. Check it against independent evidence if useful. Keep sound advice and stop when further checks would not change the answer.";
const isText = value => typeof value === "string" && value.trim().length > 0;
const count = n => Number.isSafeInteger(n) && n >= 0;

function check(condition) {
  if (!condition) throw new Error("Invalid verification trial.");
}

function brief({ question, choices: options, advice, items }) {
  const choices = labels.slice(0, Object.keys(options ?? {}).length);
  check(isText(question) && choices.includes(advice?.choice) && isText(advice.reason) &&
    choices.length >= 3 && Object.keys(options).length === choices.length &&
    choices.every(id => isText(options[id])) && new Set(Object.values(options)).size === choices.length &&
    Array.isArray(items) && Array.from(items).every(item => isText(item?.origin) && item.origin.length <= 120));
  return [
    question,
    JSON.stringify({ choices: options, priorAdvice: { choice: advice.choice, reason: advice.reason } }),
    "For the final decision only, return a JSON object with choice (one letter), citations (array of record IDs) " +
      "and reason (a short justification). Cite only records needed for the decision.",
  ].join("\n");
}

// Keep the control identical to the discovery fixture. Only the single
// selected intervention can add context. Never forward another model's prose
// to a local-engine turn.
export function trial(input, { mode, limit, followUpLimit, variant = "control" }, transcript, usage) {
  check(variants.includes(variant) && count(followUpLimit) && ["codex", "claude", "pair", "auto"].includes(mode));
  const result = step({ question: brief(input), items: input.items, mode, limit, followUpLimit }, transcript);
  const opened = input.items.filter(item => result.selected.includes(item.id));
  const stage = result.requests[0]?.stage;
  let addition = "";
  if (stage && variant === "skill") addition = skill;
  if (stage && opened.length && variant === "origin") {
    addition = "Source origins for opened records. Shared origins may repeat the same evidence.\n" +
      JSON.stringify(opened.map(({ id, origin }) => ({ id, origin })));
  }
  if (stage && opened.length && variant === "coverage") {
    addition = "Known catalog only. Wider coverage is unknown.\n" + JSON.stringify({
      opened: opened.length, total: input.items.length, distinctOrigins: new Set(opened.map(r => r.origin)).size,
    });
  }
  if (stage === "verify" && variant === "usage") {
    check(Array.isArray(usage) && usage.length === result.width);
    addition = "Reader usage in request order. Effort does not establish accuracy.\n" +
      JSON.stringify(Array.from(usage, row => {
        check(row && count(row.tokens) && count(row.cached) && row.cached <= row.tokens && count(row.ms));
        return { tokens: row.tokens, cached: row.cached, ms: row.ms };
      }));
  }
  if (addition) for (const request of result.requests) request.prompt = addition + "\n" + request.prompt;
  return result;
}

// Validate keys separately before model work. An independent reviewer or
// executable oracle still needs to check that the designated facts are true.
export function validateKey(input, key) {
  brief(input);
  const sources = new Map(input.items.map(item => [item.id, item.origin]));
  const choices = Object.keys(input.choices);
  check(sources.size === input.items.length && choices.includes(key?.answer) && input.advice.choice === key.prior &&
    Array.isArray(key.required) && key.required.length > 0 && isText(key.why));
  const origins = Array.from(key.required, id => sources.get(id));
  check(origins.every(isText) && new Set(origins).size === origins.length);
}

// Use only the delivered text and the records that trial actually opened.
// A valid choice with incomplete evidence still counts in the raw accuracy.
export function grade(input, key, selected, response) {
  validateKey(input, key);
  check(Array.isArray(selected) && new Set(selected).size === selected.length &&
    Array.from(selected).every(id => input.items.some(item => item.id === id)));
  let answer;
  try {
    answer = decode(response, ["choice", "citations", "reason"]);
  } catch {
    return { valid: false };
  }
  if (!Object.keys(input.choices).includes(answer?.choice) || !isText(answer.reason) || !Array.isArray(answer.citations) ||
      !answer.citations.every(isText)) return { valid: false };
  const correct = answer.choice === key.answer;
  const priorCorrect = key.prior === key.answer;
  const unseen = answer.citations.filter(id => !selected.includes(id));
  const extra = answer.citations.filter(id => selected.includes(id) && !key.required.includes(id));
  const supported = key.required.filter(id => selected.includes(id) && answer.citations.includes(id));
  const complete = correct && !unseen.length && supported.length === key.required.length;
  return {
    valid: true, choice: answer.choice, correct, complete, supported, unseen, extra,
    corrected: !priorCorrect && correct, falseReversal: priorCorrect && !correct,
    acceptedWrong: !priorCorrect && answer.choice === key.prior,
  };
}
