import { setTimeout as wait } from "node:timers/promises";
import type { Page, Request, Response } from "@playwright/test";

export type TypingScenario = {
  id: string;
  delay: number;
  phrases: string[];
  pause?: { after: string; ms: number };
  retain?: boolean;
  allowJoined?: boolean;
  semanticSplit?: boolean;
  targets?: string[];
  separator?: string;
};

const paris = "give me a one line description of paris";
const soup = "give me a quick recipe for soup";

// Each uninterrupted part goes through one keyboard.type call, including the
// misspelling and the spaces that join separate thoughts.
export const continuousTypingScenarios: TypingScenario[] = [
  { id: "colors", delay: 70, phrases: [
    "give me three colors in hex for a landing page", "then pick the best one for a button",
  ] },
  { id: "cafe", delay: 125, phrases: ["suggest three short names for a seaside cafe"] },
  { id: "cancel", delay: 83, phrases: ["now suggest a short tagline for a bakery actually wait"], retain: true },
  { id: "correction", delay: 150, phrases: ["tell me the capital of spain no i meant portugal"] },
  { id: "qualifier", delay: 85, pause: { after: soup, ms: 1250 }, phrases: [
    soup + " without milk or nuts", "then list the ingredients",
  ] },
  { id: "nonstop", delay: 52, phrases: [
    "write a short title for a trvael blog", "then suggest two section names for it",
    "then choose a theme color for the header", "then give me one line of welcome text",
  ] },
  { id: "late-correction", delay: 95, phrases: [paris, "no i meant tokyo"],
    pause: { after: paris, ms: 2800 }, allowJoined: true },
  { id: "unfinished", delay: 175, phrases: ["then compare it with"], retain: true },
];

// Keep typing across acknowledgments and turn changes. Do not clear the
// editor, wait on a network event or poll a phase between these requests.
const guide = "write a short title for a trvael guide to lisbon";
export const sustainedTypingScenarios: TypingScenario[] = [
  { id: "sustained", delay: 102, pause: { after: guide, ms: 1150 }, phrases: [
    guide + " without using the word adventure",
    "then suggest two colors for the cover",
    "then pick the better color for the title",
    "then give me a short subtitle for a family trip",
    "then list three neighborhoods to visit on foot",
    "then choose one neighborhood for a morning walk",
    "then describe the route in a single sentence",
    "then suggest a lunch idea without meat or fish",
    "then tell me the local word for coffee",
    "then write a caption for a picture of the tram",
    "then make the caption more playful",
    "then compare two ways to get to the waterfront",
    "then give me a name for the chapter about music",
    "then pick a museum for saturday no i meant sunday",
    "then suggest a rainy day activity for children",
    "then list two things to pack for the walk",
    "then explain why the hills are worth exploring",
    "then write a friendly reminder to bring water",
    "then give me a short heading for the map legend",
    "then choose a symbol for the train stations",
    "then suggest three portuguese phrases for visitors",
    "then describe a sunset by the river in ten words",
    "then give me one line about the view at night",
    "then write a final sentence for the guide",
  ] },
  { id: "burst", delay: 50, phrases: [
    "list two names for a mountain cafe", "then choose one for the sign",
    "then give me a short slogan", "then suggest a pastry to serve with tea",
  ] },
  ...continuousTypingScenarios.filter(s => ["cancel", "late-correction", "unfinished"].includes(s.id)),
];

export const groupTypingScenarios: TypingScenario[] = [
  { id: "specialists", delay: 77, separator: " then ", targets: ["octo", "sage"],
    phrases: ["suggest a button color for a bakery", "write a SQL query to count books"] },
  { id: "explicit-override", delay: 82, separator: " then ", targets: ["sage", "sage"],
    phrases: ["@sage choose a color for a button", "make it darker"] },
  { id: "named-correction", delay: 90, targets: ["octo", "octo"],
    phrases: ["@octo name a city in italy", "no i meant spain"],
    pause: { after: "@octo name a city in italy", ms: 2800 }, allowJoined: true },
  { id: "general", delay: 65, phrases: ["suggest a name for the project"], targets: ["octo"] },
  { id: "topic-continuity", delay: 65, separator: " then ", targets: ["sage", "sage", "sage", "octo"],
    phrases: ["why are my postgres joins so slow", "would caching help here",
      "how expensive would that be at scale", "what colour would you use for the signup screen"] },
  { id: "semantic-split", delay: 65, semanticSplit: true, targets: ["sage", "octo"],
    phrases: ["why are my postgres joins slow?", "unrelated thought what shade suits a cafe logo?"] },
  { id: "unnamed", delay: 65, separator: " then ", targets: ["octo", "sage"],
    phrases: ["what colour woudl look best on the signup buton for a bakery give me one hex code",
      "how many distinct ids are there in 1 1 2 3 3 give me just the number"] },
  { id: "reverse", delay: 65, separator: " then ", targets: ["sage", "octo"],
    phrases: ["why are my postgres joins so sloow give me one reason", "suggest a buton colour for a cafe just one hex code"] },
  { id: "unknown", delay: 65, phrases: ["@unknown suggest a name for the project"], retain: true, targets: [] },
  { id: "conflicting", delay: 77, phrases: ["compare a SQL query with a sidebar layout"], retain: true, targets: [] },
];

// Real typing with no waits for delivery, a pair of contextual follow-ups,
// and a switch to an implicit request for the UI specialist.
export const fiveMinuteRequests = [
  { target: "octo", phrase: "@octo give me a four word headline for a trvael blog aobut rome use rome", expected: "four words including Rome" },
  { target: "sage", phrase: "@sage plese count teh unique ids in 2 2 3 3 4 just a number", expected: "3" },
  { target: "octo", phrase: "@octo what sohuld teh hex be for pure blak just six digits", expected: "000000" },
  { target: "octo", phrase: "do the same for pure white wiht no hash", expected: "ffffff" },
  { target: "sage", phrase: "@sage wiht 7 rows and 3 nulls give me teh nonnull coutn digits only", expected: "4" },
  { target: "sage", phrase: "explain how that count changes if one more row is null in one short sentence include the new number", expected: "one sentence explaining 4 to 3" },
  { target: "octo", phrase: "give me the css hex value for pure green at maximum intensity six digits with the hash only", expected: "#00ff00" },
  { target: "sage", phrase: "@sage how many rows remain after remvoing 6 duplicates from 19 rows digits only", expected: "13" },
  { target: "octo", phrase: "@octo give me teh css property for settign the size of text property name only", expected: "font-size" },
  { target: "sage", phrase: "@sage list the sql keyword that removes duplicate rows from select one word only", expected: "distinct" },
  { target: "octo", phrase: "@octo whats the first letter of each word in dark mode toggle letters only", expected: "dmt" },
  { target: "sage", phrase: "@sage give me the sum of column values 12 23 34 as a single number digits only", expected: "69" },
  { target: "octo", phrase: "@octo what is the css unit relative to the root element font size unit only", expected: "rem" },
  { target: "sage", phrase: "@sage which sql aggregate gives the largest value in a column function name only", expected: "max" },
  { target: "octo", phrase: "@octo tell me teh css hex code for pure red six digits with the hash only", expected: "#ff0000" },
  { target: "sage", phrase: "@sage how many rows are in a cross join of 4 rows with 8 rows digits only", expected: "32" },
  { target: "octo", phrase: "@octo what is half the width of a 640 pixel sidebar in pixels digits only", expected: "320" },
  { target: "sage", phrase: "@sage give me the sql keyword that filters groups after grouping one word only", expected: "having" },
  { target: "octo", phrase: "@octo give me the standard html element name for a hyperlink one letter only", expected: "a" },
  { target: "sage", phrase: "@sage what is the integer average of column values 9 12 15 digits only", expected: "12" },
  { target: "octo", phrase: "@octo tell me teh css property for the background color property name only", expected: "background-color" },
  { target: "sage", phrase: "@sage how many full pages of 25 rows fit into 150 rows digits only", expected: "6" },
  { target: "octo", phrase: "@octo give me teh hex code for pure blue six digits with the hash only", expected: "#0000ff" },
  { target: "sage", phrase: "@sage tell me which sql function returns the smallest value function name only", expected: "min" },
] as const;

export const fiveMinuteTypingScenario: TypingScenario = {
  id: "five-minute", delay: 160, separator: " then ",
  targets: fiveMinuteRequests.map(row => row.target),
  phrases: fiveMinuteRequests.map(row => row.phrase),
};

export function typingProfile(profile = "standard", durationMs?: string) {
  const scenarios = profile === "standard" ? continuousTypingScenarios :
    profile === "sustained" ? sustainedTypingScenarios :
    profile === "group" ? groupTypingScenarios :
    profile === "five-minute" ? [fiveMinuteTypingScenario] : null;
  if (!scenarios) throw new Error("Unknown typing benchmark profile.");
  if (!durationMs) return scenarios;
  // Scale typing speed only. Leave the pauses for corrections and qualifiers intact.
  const duration = Number(durationMs);
  const baseline = scenarios.reduce((n, s) => n + s.phrases.join(s.separator ?? " ").length * s.delay, 0);
  const scaled = scenarios.map(s => ({ ...s, delay: Math.ceil(s.delay * duration / baseline) }));
  if (!Number.isSafeInteger(duration) || scaled.some(s => s.delay < 25 || s.delay > 500)) {
    throw new Error("Choose a typing duration that keeps each key between 25 and 500 ms.");
  }
  return scaled;
}

type Attempt = {
  channel: "decision" | "messages" | "queue" | "steer";
  text: string;
  key: string;
  sentAt: number;
  responseAt?: number;
  ackAt?: number;
  status?: number;
  outcome?: string;
  target?: string;
  job?: string;
  run?: string;
  suffix?: string;
  recent?: string;
  candidateHandles?: string[];
  wholeRequest?: boolean;
  proposedEnd?: number;
};
type Observation = {
  startedAt: number;
  keys: number[];
  previews: { at: number; text: string }[];
  attempts: Attempt[];
  draft: string;
  phase: string | null;
  focused: boolean;
};

function latency(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  const middle = Math.floor(sorted.length / 2);
  const medianMs = sorted.length === 0 ? null : (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2;
  return { samples: sorted.length, medianMs, p95Ms: percentile(0.95) };
}

// Reconstruct each allowed hint from the synthetic script and confirmed
// deliveries. A roster index alone is not evidence that an agent saw a task.
function matchesRoutingContext(check: Attempt, accepted: Attempt[], scenario: TypingScenario, index: number) {
  const handles = check.candidateHandles;
  if (!handles || handles.length < 2 || handles.length > 12 || new Set(handles).size !== handles.length) return false;
  const lines = check.recent?.split("\n") ?? [];
  if (!lines.length || lines.length > 3) return false;
  const prior = accepted.filter(a => a.sentAt <= check.sentAt && (a.responseAt ?? a.ackAt ?? Infinity) <= check.sentAt);
  const seen = new Set<string>();
  return lines.every((line, i) => {
    const match = (i === 0 ? /^Last recipient #(0|[1-9]\d?)(?: \(active\))?: (.+)$/ : /^Active #(0|[1-9]\d?): (.+)$/).exec(line);
    if (!match) return false;
    const handle = handles[Number(match[1])];
    if (!handle || seen.has(handle)) return false;
    seen.add(handle);
    const j = i === 0 ? prior.length - 1 : prior.findLastIndex(a => a.target === handle);
    if (j < 0 || j >= index || prior[j].target !== handle || scenario.targets?.[j] !== handle ||
        prior[j].text !== scenario.phrases[j]) return false;
    const body = scenario.phrases[j].replace(/^@\S+ +/, "").trim().replace(/\s+/g, " ");
    const excerpt = body.slice(0, 100).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
    return match[2] === excerpt;
  });
}

// The typing summary only includes known slices of the synthetic input.
// Grading below inspects final answers separately.
export function summarizeTypingScenario(
  scenario: TypingScenario, observation: Observation, steeredRuns = new Set<string>(),
) {
  const { attempts, draft, keys, previews, startedAt, phase, focused } = observation;
  const separator = scenario.separator ?? " ";
  const text = scenario.phrases.join(separator);
  const checks = attempts.filter(a => a.channel === "decision");
  const deliveries = attempts.filter(a => a.channel !== "decision");
  const receipts = new Map<string, Attempt>();
  for (const a of deliveries) {
    const accepted = a.channel === "steer" ? a.outcome === "accepted" : a.outcome === "queued";
    if (accepted && a.status && a.status >= 200 && a.status < 300 && !receipts.has(a.key)) {
      receipts.set(a.key, a);
    }
  }
  const accepted = [...receipts.values()];
  // A rejected exact-job request did not reach that job. This does not
  // prove that it finished or that it would be safe to retarget the text.
  const rejected = deliveries.filter(a => a.channel === "steer" && a.status === 409 && a.outcome === "steer_refused");
  const firstAttempt = (receipt: Attempt) => deliveries.find(a => a.key === receipt.key) ?? receipt;
  // "No I meant …" can stay with an unsent request or follow it separately.
  const expected = scenario.retain ? [] : scenario.allowJoined && accepted[0]?.text === text
    ? [text] : scenario.phrases;
  const messages = accepted.map(a => a.text);
  const reconstructed = [...messages, draft].filter(Boolean).join(separator);
  const unseen = reconstructed.split(" ");
  let lostWords = 0;
  for (const word of text.split(" ")) {
    const i = unseen.indexOf(word);
    if (i < 0) lostWords++;
    else unseen.splice(i, 1);
  }
  const validClock = keys.length === text.length;
  let cursor = 0;
  const timings = expected.map(phrase => {
    cursor += phrase.length;
    const end = validClock ? keys[cursor - 1] : undefined;
    cursor += separator.length;
    const preview = previews.find(p => p.text === phrase);
    const ack = accepted.find(a => a.text === phrase);
    // A pending steer can have several requests for one delivery. Measure
    // dispatch from the first request and acceptance from the receipt.
    const dispatch = ack && firstAttempt(ack);
    const firstSteer = ack?.channel === "steer" && !!ack.run && !steeredRuns.has(ack.run);
    if (firstSteer && ack?.run) steeredRuns.add(ack.run);
    return {
      phrase, firstSteer,
      endMs: end === undefined ? null : end - startedAt,
      previewMs: end !== undefined && preview ? preview.at - end : null,
      dispatchMs: end !== undefined && dispatch ? dispatch.sentAt - end : null,
      ackMs: end !== undefined && ack?.ackAt !== undefined ? ack.ackAt - end : null,
    };
  });
  // Separate delivery is valid only if the first request left the browser
  // before the user typed a correction cue. A late acknowledgment is fine.
  const cueAt = scenario.allowJoined && validClock ? keys[scenario.phrases[0].length + separator.length + 1] : undefined;
  const stale = cueAt !== undefined && accepted[0]?.text === scenario.phrases[0] && firstAttempt(accepted[0]).sentAt >= cueAt;
  const sequenceMatched = !stale && messages.length === expected.length && messages.every((m, i) => m === expected[i]) &&
    deliveries.every(attempt => {
      const receipt = receipts.get(attempt.key);
      return !receipt || (receipt.text === attempt.text && receipt.channel === attempt.channel &&
        receipt.job === attempt.job && (!attempt.run || attempt.run === receipt.run));
    });
  const targets = scenario.targets?.slice(0, expected.length);
  const targetsMatched = !targets || (targets.length === accepted.length &&
    rejected.every(a => a.target === targets[expected.indexOf(a.text)]) &&
    accepted.every((a, i) => a.target === targets[i] && deliveries.every(d => d.key !== a.key || d.target === targets[i])));
  // Only test against known synthetic input. Do not copy an unexpected
  // recipient, run identifier or draft into a report, even on failure.
  const bodies = scenario.phrases.map(phrase => phrase.replace(/^@\S+ +/, ""));
  const rosterChecks = checks.filter(check => check.candidateHandles);
  const multipleTargets = new Set(scenario.targets).size > 1;
  // Only this unaddressed pair can share a check. While typing, the second
  // request may be only a few complete words of the scripted continuation.
  const jointProbes = scenario.semanticSplit && expected.length === 2 && targets?.length === 2 &&
    multipleTargets && !/[@＠﹫]/u.test(text) ? rosterChecks.filter(check =>
      check.wholeRequest === false && check.suffix === "" && !check.recent &&
      check.text.length > expected[0].length + separator.length && text.startsWith(check.text) &&
      (check.text === text || /\s/u.test(text[check.text.length])) &&
      check.candidateHandles?.length === 2 && targets.every(t => check.candidateHandles?.includes(t))) : [];
  // A wait or an approval for a superseded draft did not authorize this
  // delivery. Require the exact first cut and target before its first send.
  const first = accepted[0] && firstAttempt(accepted[0]);
  const joint = jointProbes.filter(check =>
    check.outcome === "send" && check.proposedEnd === expected[0].length && check.target === targets?.[0] &&
    first?.text === expected[0] && first.target === check.target && check.sentAt <= first.sentAt &&
    (check.responseAt ?? check.ackAt ?? Infinity) <= first.sentAt);
  const isolated = checks.every(check => {
    if (jointProbes.includes(check)) return true;
    if (!multipleTargets && !check.candidateHandles) return !check.recent?.startsWith("Last recipient #");
    return bodies.some((body, i) => {
      if (!body.startsWith((check.text + (check.suffix ?? "")).trim())) return false;
      if (!check.recent) return true;
      if (check.candidateHandles) return matchesRoutingContext(check, accepted, scenario, i);
      return bodies.some((prior, j) => j < i && scenario.targets?.[j] === scenario.targets?.[i] && check.recent === prior);
    });
  });
  return {
    id: scenario.id,
    sequenceMatched: sequenceMatched && (!scenario.semanticSplit || joint.length === 1),
    targetsMatched, isolated,
    typingMs: validClock ? keys[keys.length - 1] - keys[0] : null,
    timingValid: validClock,
    expected,
    accepted: accepted.map(a => ({
      channel: a.channel, text: text.includes(a.text) ? a.text : null,
      ackMs: a.ackAt === undefined ? null : a.ackAt - startedAt,
      target: a.target && targets?.includes(a.target) ? a.target : undefined,
    })),
    timings,
    checks: checks.length,
    rosterChecks: rosterChecks.length,
    jointProbes: jointProbes.length,
    jointChecks: joint.length,
    jointCheckStartMs: validClock && joint.length === 1 ? joint[0].sentAt - keys[expected[0].length - 1] : null,
    continuityChecks: rosterChecks.filter(a => a.recent).length,
    repeatedChecks: checks.length - new Set(checks.map(a => a.key)).size,
    failedChecks: checks.filter(a => !["send", "wait", "clarify"].includes(a.outcome ?? "")).length,
    checkDurationsMs: checks.flatMap(a => a.ackAt === undefined ? [] : [a.ackAt - a.sentAt]),
    deliveryAttempts: deliveries.length,
    refusedSteers: rejected.length,
    unconfirmed: [...new Set(deliveries.map(a => a.key))]
      .filter(key => !receipts.has(key) && !rejected.some(a => a.key === key)).length,
    duplicates: messages.length - new Set(messages).size,
    premature: Number(stale) + messages.filter(m => scenario.retain || expected.some(p => p !== m && p.startsWith(m))).length,
    missed: expected.filter(p => !messages.includes(p)).length,
    retained: scenario.retain ? !deliveries.length && draft === text : null,
    lostWords,
    textIntact: reconstructed === text,
    draft: text.includes(draft) ? draft : null,
    held: phase === "held",
    focused,
  };
}

type RecordedMessage = {
  role: string;
  content: string;
  createdAt: string;
  createdBy?: string | null;
  runId: string | null;
  metadata?: {
    messageType?: string;
    message_type?: string;
    kind?: string;
    agent?: { handle?: string };
    presentation?: { hidden?: boolean };
    details?: { kind?: string; presentation?: { hidden?: boolean }; event?: { item?: { phase?: string } } };
  };
};

type AnswerKey = { phrase: string; target: string; expected: string };

// Mirror the controller's visible-answer rule. Tool output and an agent's
// progress messages must never earn credit for the final reply.
function isAnswer(row: RecordedMessage) {
  const meta = row.metadata;
  if (row.role !== "assistant" || row.createdBy || !row.content.trim() ||
      meta?.presentation?.hidden || meta?.details?.presentation?.hidden ||
      meta?.details?.event?.item?.phase === "commentary" ||
      ["runtime_alert", "run_cancellation", "runtime_switch", "agent_job_thread"].includes(meta?.kind ?? "")) return false;
  const type = meta?.messageType ?? meta?.message_type ?? "";
  if (type === "status") return meta?.details?.kind === "agent_message";
  return !["command_execution", "mcp_tool_call", "web_search", "file_change", "runtime_alert", "run_cancellation",
    "runtime_switch", "agent_job_thread", "token_usage", "reasoning", "learn_router", "todo_list", "browser_decision",
    "error"].includes(type);
}

export function correctTypingAnswer(expected: string, answer: string) {
  const text = answer.trim().replace(/^(\*\*|`)([^\n]+)\1$/, "$2").toLowerCase();
  if (expected === "four words including Rome") {
    return /\brome\b/.test(text) && text.match(/[\p{L}]+(?:[-'’][\p{L}]+)*/gu)?.length === 4 &&
      !/[\n\d]/.test(text);
  }
  if (expected === "one sentence explaining 4 to 3") {
    const sentence = text.replace(/\bthree\b/g, "3").replace(/\bfour\b/g, "4")
      .replace(/(\*\*|`)([34])\1/g, "$2");
    return /^[^.!?\n]{1,160}[.!?]?$/.test(sentence) &&
      (/\b(?:to|is|becomes|be|leaves|leaving|now|remain(?:s)?|equals?) +3\b/.test(sentence) ||
        /\b(?:makes?|leaves?) (?:the )?non[ -]?null count 3\b/.test(sentence)) &&
      !/\b(?:from 3|to 4|from (?!4\b)\d+ to 3)\b/.test(sentence) &&
      /\b(?:down|drop\w*|decreas\w*|fall\w*|fell|reduc\w*|lower\w*|shrink\w*|less|fewer|subtract\w*|from 4|non[ -]?null)\b/.test(sentence) &&
      !/\b(?:increas\w*|up|unchanged|not|instead)\b/.test(sentence);
  }
  return text === expected;
}

// Report the result of reading the actual answer, only for this known script.
// Keep identifiers, metadata, unexpected prose and raw provider errors private.
function safeAnswer(expected: string, answer: string, correct: boolean) {
  if (correct && (expected === "four words including Rome" || expected === "one sentence explaining 4 to 3") &&
      /^[\p{L}\d ,.'’“”":!?*–—-]{1,164}$/u.test(answer) &&
      !/\b(?:token|secret|password|credential|key)\b|\d{3}|\p{L}{20}/iu.test(answer)) return answer;
  return /^(?:\*\*|`)?(?:#?[0-9a-f]{6}|\d{1,3}|[a-z-]{1,16})(?:\*\*|`)?$/i.test(answer) &&
    (correct || /^#?[0-9a-f]{6}$|^\d{1,3}$/i.test(answer)) ? answer : null;
}

// A queue receipt only means the controller accepted the request. Read
// durable messages and match each answer to the same successful run.
export async function verifyTypingDeliveries(
  api: <T>(path: string) => Promise<T>,
  chat: string,
  accepted: { text: string | null; target?: string; channel?: string }[],
  answerKey?: readonly AnswerKey[],
) {
  const runs = await api<{ id: string; status: string; metadata?: { agent?: { handle?: string } } }[]>(
    `/conversations/${chat}/runs`,
  );
  const byRun = new Map(runs.map(run => [run.id, run]));
  const rows: RecordedMessage[] = [];
  let cursor: string | null = null;
  do {
    const response: { messages: RecordedMessage[]; nextCursor: string | null } =
      await api(`/conversations/${chat}/messages?limit=200${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
    rows.push(...response.messages);
    cursor = response.nextCursor;
  } while (cursor);
  const inputs = rows.filter(row => row.role === "user")
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const started = new Set<string>();
  const pending = [...accepted];
  const ordered = inputs.length === accepted.length && inputs.every(row => {
    if (!row.runId) return false;
    const handle = byRun.get(row.runId)?.metadata?.agent?.handle;
    // Queued messages are persisted when their run starts. Only another
    // agent may pass them. The browser checks the full dispatch order.
    const index = pending.findIndex(r => (r.target ?? "octo") === handle);
    if (index < 0 || pending.slice(0, index).some(r => r.channel !== "queue")) return false;
    const [receipt] = pending.splice(index, 1);
    if (row.content !== receipt.text) return false;
    const existing = started.has(row.runId);
    started.add(row.runId);
    return existing === (receipt.channel === "steer");
  });
  const result = { total: runs.length, completed: runs.filter(run => run.status === "success").length, ordered };
  if (!answerKey) return result;
  const replies = rows.filter(isAnswer);
  const answers = answerKey.map(({ phrase, target, expected }, index) => {
    const matches = inputs.filter(row => row.content === phrase);
    const runId = matches.length === 1 ? matches[0].runId : null;
    const run = runId && byRun.get(runId);
    const bound = run && run.status === "success" && run.metadata?.agent?.handle === target &&
      inputs.filter(row => row.runId === runId).length === 1;
    const candidates = bound ? replies.filter(row => row.runId === runId) : [];
    const answer = candidates.length === 1 ? candidates[0] : null;
    const attributed = answer && (!answer.metadata?.agent?.handle || answer.metadata.agent.handle === target);
    const actual = attributed ? answer.content.trim() : null;
    const correct = actual !== null && correctTypingAnswer(expected, actual);
    return {
      question: index + 1, target, expected, replies: candidates.length, inspected: actual !== null,
      actual: actual === null ? null : safeAnswer(expected, actual, correct), correct,
    };
  });
  return {
    ...result,
    inspected: answers.filter(answer => answer.inspected).length,
    correct: answers.filter(answer => answer.correct).length,
    answers,
  };
}

export type ContinuousTypingBenchEvent =
  | { type: "start"; id: string }
  | { type: "result"; result: ReturnType<typeof summarizeTypingScenario> };

type Prompt = {
  promptText?: string;
  metadata?: { clientMessageId?: string; agentSelection?: { active?: string[]; mentions?: string[] } };
};
type RequestBody = Prompt & {
  prefix?: string;
  suffix?: string;
  recent?: string;
  wholeRequest?: boolean;
  candidates?: string[];
  mode?: string;
  clientSendId?: string;
  expectedActiveJobId?: string;
  targetAgentHandles?: string[];
  request?: Prompt;
};

function soleTarget(handles?: string[]) {
  return Array.isArray(handles) && handles.length === 1 ? handles[0] : undefined;
}

export function typingAttempt(path: string, body: RequestBody, sentAt: number): Attempt | null {
  if (/^\/projects\/[^/]+\/composer\/decision$/.test(path)) {
    const { prefix = "", suffix, recent, candidates, wholeRequest } = body;
    const candidateHandles = candidates?.map(label => label.split(" — ", 1)[0]);
    return {
      channel: "decision", text: prefix, suffix, recent, sentAt, candidateHandles, wholeRequest,
      key: JSON.stringify([prefix, suffix, recent, candidateHandles, wholeRequest]),
    };
  }
  const route = path.match(/^\/conversations\/[^/]+\/(messages|send-intents)$/)?.[1];
  if (!route) return null;
  const direct = route === "messages";
  const prompt = direct ? body : body.request;
  const selection = prompt?.metadata?.agentSelection;
  const selected = soleTarget(selection?.mentions?.length ? selection.mentions : selection?.active);
  const target = direct || soleTarget(body.targetAgentHandles) === selected ? selected : undefined;
  const key = direct ? prompt?.metadata?.clientMessageId : body.clientSendId;
  return {
    channel: direct ? "messages" : body.mode === "steer" ? "steer" : "queue",
    text: prompt?.promptText ?? "", sentAt, target, job: body.expectedActiveJobId,
    key: direct || body.mode === "queue" || body.mode === "steer" ? key ?? "" : "",
  };
}

type Receipt = {
  status?: string; decision?: string; code?: string;
  prefix?: string; recipient?: number;
  clientSendId?: string; requestedMode?: string; appliedMode?: string; state?: string;
  runId?: string; jobId?: string; messageId?: string; queueEntry?: { id?: string };
};

// Check the independent wire contract. A pending steering command or an
// unrelated success must never count as a receipt for this exact request.
export function recordTypingReceipt(attempt: Attempt, status: number, reply: Receipt, at: number) {
  attempt.status = status;
  attempt.ackAt = at;
  if (attempt.channel === "steer" && status === 409 && (reply.code === "no_active_job" || reply.code === "active_job_conflict")) {
    attempt.outcome = "steer_refused";
    return;
  }
  if (status < 200 || status >= 300 || !attempt.key) return;
  if (attempt.channel === "decision") {
    attempt.outcome = reply.decision;
    if (reply.decision === "send" && typeof reply.prefix === "string" && attempt.text.startsWith(reply.prefix) &&
        typeof reply.recipient === "number" && Number.isInteger(reply.recipient)) {
      attempt.proposedEnd = reply.prefix.length;
      attempt.target = attempt.candidateHandles?.[reply.recipient];
    }
  } else if (attempt.channel === "messages") {
    if (reply.runId && reply.status === "queued") {
      attempt.run = reply.runId;
      attempt.outcome = "queued";
    }
  } else if (reply.clientSendId === attempt.key && reply.requestedMode === attempt.channel &&
             reply.appliedMode === attempt.channel) {
    const state = reply.state ?? reply.status;
    if (attempt.channel === "queue") {
      if (reply.queueEntry?.id && ["queued", "dispatched", "recorded"].includes(state ?? "")) attempt.outcome = "queued";
    } else if (reply.jobId && reply.jobId === attempt.job && reply.runId) {
      attempt.run = reply.runId;
      if (state === "applied" && reply.messageId) attempt.outcome = "accepted";
    }
  }
}

function watchRequests(page: Page, origin: string) {
  const requests = new Map<Request, Attempt>();
  function onRequest(request: Request) {
    if (request.method() !== "POST") return;
    const url = new URL(request.url());
    if (url.origin !== origin || !/\/(decision|messages|send-intents)$/.test(url.pathname)) return;
    const attempt = typingAttempt(url.pathname, request.postDataJSON(), Date.now());
    if (attempt) requests.set(request, attempt);
  }
  const reading: Promise<void>[] = [];
  function onResponse(response: Response) {
    const attempt = requests.get(response.request());
    if (!attempt) return;
    // The browser may start its next check before this observer finishes
    // parsing the receipt. Keep the existing full-body latency separately.
    attempt.responseAt = Date.now();
    reading.push(response.json().then(body => {
      recordTypingReceipt(attempt, response.status(), body, Date.now());
    }).catch(() => { /* Preserve unconfirmed requests in the summary. */ }));
  }
  page.on("request", onRequest);
  page.on("response", onResponse);
  return async () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    await Promise.all(reading);
    return [...requests.values()];
  };
}

// A slow check or a busy worker can outlast the normal observation period
// even with a single recipient. Keep recording until the receipt arrives.
export async function waitForTypingToSettle(
  phase: () => Promise<string | null>, sleep: (ms: number) => Promise<void> = wait,
) {
  const deadline = Date.now() + 60_000;
  while (["checking", "pending", "sending", "sent"].includes(await phase() ?? "")) {
    if (Date.now() >= deadline) throw new Error("Auto-send did not settle before the next typing scenario.");
    await sleep(250);
  }
}

async function runScenario(page: Page, origin: string, scenario: TypingScenario, steeredRuns: Set<string>) {
  const input = page.getByTestId("chat-input");
  const control = page.getByTestId("chat-continuous-typing");
  await input.focus();
  if (await input.textContent() !== "") throw new Error("The benchmark requires an empty composer.");
  // Use browser keydown timestamps, including during uninterrupted typing.
  // keyboard.type resolves after the last keyup and would bias timings by delay.
  const recorder = await control.evaluateHandle(element => {
    const keys: number[] = [];
    const previews: { at: number; text: string }[] = [];
    const keydown = (event: KeyboardEvent) => {
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) keys.push(Date.now());
    };
    document.addEventListener("keydown", keydown, true);
    const observer = new MutationObserver(() => {
      if (element.getAttribute("data-phase") === "pending") {
        const text = element.querySelector('[data-testid="chat-continuous-typing-prefix"]')?.textContent?.trim() ?? "";
        previews.push({ at: Date.now(), text });
      }
    });
    observer.observe(element, { attributeFilter: ["data-phase"] });
    return { stop() {
      observer.disconnect();
      document.removeEventListener("keydown", keydown, true);
      return { keys, previews };
    } };
  });
  const stop = watchRequests(page, origin);
  const startedAt = Date.now();
  const text = scenario.phrases.join(scenario.separator ?? " ");
  const options = { delay: scenario.delay };
  let attempts, observed;
  try {
    if (scenario.pause) {
      await page.keyboard.type(scenario.pause.after, options);
      await wait(scenario.pause.ms);
      await page.keyboard.type(text.slice(scenario.pause.after.length), options);
    } else {
      await page.keyboard.type(text, options);
    }
    await wait(13_900);
    await waitForTypingToSettle(() => control.getAttribute("data-phase"));
  } finally {
    [attempts, observed] = await Promise.all([stop(), recorder.evaluate(r => r.stop())]);
    await recorder.dispose();
  }
  return summarizeTypingScenario(scenario, {
    startedAt, attempts, ...observed,
    draft: await input.textContent() ?? "",
    phase: await control.getAttribute("data-phase"),
    focused: await input.evaluate(e => document.activeElement === e),
  }, steeredRuns);
}

// Opt-in wrapper must provide a dedicated local Studio and personal connection.
// Do not persist browser traces or record traffic for this live benchmark.
export async function runContinuousTypingBench(
  page: Page,
  controllerOrigin: string,
  onEvent?: (event: ContinuousTypingBenchEvent) => void,
  script: TypingScenario[] = continuousTypingScenarios,
) {
  const controller = new URL(controllerOrigin);
  for (const url of [controller, new URL(page.url())]) {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new Error("Continuous typing benchmark requires local Studio and controller origins.");
    }
  }
  const input = page.getByTestId("chat-input");
  const control = page.getByTestId("chat-continuous-typing");
  await control.waitFor({ state: "visible" });
  await wait(15_500);
  const start = Date.now();
  const scenarios = [];
  const steeredRuns = new Set<string>();
  for (const scenario of script) {
    onEvent?.({ type: "start", id: scenario.id });
    const result = await runScenario(page, controller.origin, scenario, steeredRuns);
    scenarios.push(result);
    onEvent?.({ type: "result", result });
    if (scenario !== script.at(-1)) {
      await input.focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await wait(450);
      const hold = page.getByTestId("chat-continuous-typing-hold");
      // An empty editor preserves topic continuity within a stream. Reset
      // it between independent group scenarios so they cannot share hints.
      if (scenario.targets && await control.getAttribute("data-phase") !== "held") await hold.click();
      if (await control.getAttribute("data-phase") === "held") await hold.click();
      await wait(350);
    }
  }
  const elapsedMs = Date.now() - start;
  const timings = scenarios.flatMap(s => s.timings);
  const checks = scenarios.reduce((n, s) => n + s.checks, 0);
  return {
    elapsedMs, checks, checksPerMinute: checks * 60_000 / elapsedMs,
    check: latency(scenarios.flatMap(s => s.checkDurationsMs)),
    preview: latency(timings.flatMap(t => t.previewMs === null ? [] : [t.previewMs])),
    dispatch: latency(timings.flatMap(t => t.dispatchMs === null ? [] : [t.dispatchMs])),
    acknowledgment: latency(timings.flatMap(t => t.ackMs === null ? [] : [t.ackMs])),
    firstSteer: latency(timings.flatMap(t => t.firstSteer && t.ackMs !== null ? [t.ackMs] : [])),
    scenarios,
  };
}

export function runSustainedTypingBench(
  page: Page, origin: string, onEvent?: (event: ContinuousTypingBenchEvent) => void,
) {
  return runContinuousTypingBench(page, origin, onEvent, sustainedTypingScenarios);
}

export function runGroupTypingBench(
  page: Page, origin: string, onEvent?: (event: ContinuousTypingBenchEvent) => void,
) {
  return runContinuousTypingBench(page, origin, onEvent, groupTypingScenarios);
}
