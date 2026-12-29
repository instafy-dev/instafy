import { AGENT_HANDLE_REGEX } from "@instafy/sdk/agents";
import { canStoreText } from "../../../conversations/chatDraft";
import { continuousTypingFollowup, dependsOnDraft } from "./continuousTypingIntent";

export type ContinuousTypingAgent = {
  handle: string;
  displayName?: string | null;
  description?: string | null;
  bio?: string | null;
  isDefault?: boolean;
};

export type RoutingProposal = {
  kind: "consult";
  start: number;
  end: number;
  nextStart: number | null;
  candidates: string[];
  defaultCandidate?: number;
  requiresSplit?: boolean;
};

export type ContinuousTypingRoute =
  | { kind: "wait" }
  | RoutingProposal
  | { kind: "hold"; reason: "target" | "mention" | "ambiguous" }
  | {
      kind: "route";
      agentHandle: string;
      source: "single" | "mention" | "followup" | "intent" | "model";
      start: number;
      end: number;
      nextStart: number | null;
    };

const manual = { kind: "hold", reason: "mention" } as const;
const ambiguous = { kind: "hold", reason: "ambiguous" } as const;
const wait = { kind: "wait" } as const;
const target = { kind: "hold", reason: "target" } as const;

// Match a specific task to a declared specialty, never to incidental word
// overlap or a default recipient. Unsupported specialties can still be
// addressed by display name, including names with more than one word.
const specialties = [
  {
    label: "UI design and frontend",
    role: /\b(?:ui|ux|front ?end|user interface|web design(?:er)?)\b/i,
    task: /\b(?:ui|ux|front[ -]?end|user interface|css|sidebars?|navbars?|buttons?|landing pages?|color palettes?|typography)\b/i,
    object: /\b(?:colors?|layouts?|labels?)\b/i,
  },
  {
    label: "Databases, SQL, joins, record counts and deduplication",
    role: /\b(?:databases?|dba?|sql|postgres(?:ql)?|mysql|sqlite)\b/i,
    task: /\b(?:databases?|sql|postgres(?:ql)?|mysql|sqlite)\b/i,
    object: /\b(?:index(?:es)?|quer(?:y|ies))\b/i,
  },
  {
    label: "Quality assurance and testing",
    role: /\b(?:qa|quality assurance|testing|tester)\b/i,
    task: /\b(?:unit tests?|integration tests?|regression tests?|test cases?|test coverage|end-to-end tests?)\b/i,
  },
  {
    label: "Backend and API development",
    role: /\b(?:back ?end|apis?|server side)\b/i,
    task: /\b(?:back[ -]?end|api endpoints?|rest apis?|server[ -]side)\b/i,
  },
  {
    label: "Documentation",
    role: /\b(?:docs|documentation|technical writ(?:er|ing))\b/i,
    task: /\b(?:documentation|readme|user guides?)\b/i,
  },
];

const actions = [
  "add", "build", "change", "check", "choose", "compare", "create", "describe", "design", "draft", "explain",
  "find", "fix", "give", "implement", "improve", "inspect", "list", "make", "optimize", "pick", "propose",
  "redesign", "review", "rewrite", "run", "show", "sketch", "suggest", "update", "write",
];
const greeting = /^(?:hey|hi|hello)[ ,]+/i;
const invitations = ["can you", "could you", "would you", "will you", "please"];
const neutral = /^(?:all|anyone|everyone|both|team|assistant|agent|bot|helper|expert|specialist|you|we|i|it|this|that|please|hey|hello|hi|now|also|next|then|and)$/i;
const exclusion = /\b(?:not|never|except|unless|without|instead|rather|but|or|don['’]t)\b/i;

function names(agent: ContinuousTypingAgent) {
  return [agent.handle, agent.displayName].map(label => label?.trim().toLowerCase() ?? "")
    .filter(name => name && !neutral.test(name));
}

function addressed(body: string, agents: readonly ContinuousTypingAgent[]) {
  const text = body.replace(greeting, "").toLowerCase().replace(/ +/g, " ");
  return agents.filter(agent => names(agent).some(name => {
    if (!text.startsWith(name)) return false;
    const rest = text.slice(name.length).replace(/^,/, "");
    return invitations.some(cue => rest.startsWith(" " + cue + " "));
  }));
}

// Only a leading address or a separate instruction can change the recipient.
// In particular, "… actually Sam can you …" can be a correction or a new
// request. Do not send either interpretation to the first recipient.
function hasEmbeddedAddress(body: string, agents: readonly ContinuousTypingAgent[], leading: string | null) {
  const text = body.replace(greeting, "").toLowerCase().replace(/ +/g, " ");
  const labels = agents.flatMap(names);
  for (const gap of text.matchAll(/,? /g)) {
    const after = text.slice(gap.index + gap[0].length);
    if (!invitations.some(cue => cue.startsWith(after) || after.startsWith(cue + " "))) continue;
    const before = text.slice(0, gap.index);
    if (labels.includes(before)) {
      if (leading && agents.some(agent => agent.handle.toLowerCase() !== leading && names(agent).includes(before))) return true;
      continue;
    }
    if (labels.some(name => before.endsWith(name) && /[^\p{L}\p{N}_-]/u.test(before.at(-name.length - 1) ?? ""))) {
      return true;
    }
  }
  return false;
}

function declares(agent: ContinuousTypingAgent, role: RegExp) {
  const identity = [agent.handle, agent.displayName].join(" ").replaceAll(/[-_]/g, " ");
  if (!exclusion.test(identity) && role.test(identity)) return true;
  // The profile description is free text. Use only a short role title or
  // an explicit declaration; a keyword elsewhere is insufficient.
  const description = agent.description?.trim().split(/[.!?;\n]/, 1)[0].replaceAll("-", " ");
  if (!description || exclusion.test(description)) return false;
  const title = description.replace(/^(?:(?:i am|i['’]m|an?|the|senior|lead|principal|staff) +)+/i, "");
  const claim = /^.{0,60}?\b(?:designer|developer|engineer|specialist|expert|administrator|tester|writer)\b/i.exec(title);
  if (claim && claim[0].search(role) === 0) return true;
  const specialty = /^(?:(?:i|we) +)?(?:speciali[sz]es? in|focus(?:es)? on) +(.{1,80})$/i.exec(description);
  return !!specialty && specialty[1].search(role) === 0;
}

// Descriptions can contain private instructions. Derive only known role labels
// locally. A short public bio can identify specialties outside that vocabulary.
export function candidateLabel(agent: ContinuousTypingAgent) {
  const roles = specialties.filter(({ role }) => declares(agent, role)).map(item => item.label);
  const publicFields = [agent.displayName, agent.bio].map(field => field?.trim().replace(/\s+/g, " "))
    .filter(field => field && field.toLowerCase() !== agent.handle && canStoreText(field) &&
      !/[@＠﹫`\p{Cc}\p{Cs}]|^\//u.test(field));
  return Array.from([agent.handle, ...roles, ...publicFields].filter(Boolean).join(" — ")).slice(0, 160).join("");
}

function isRequest(body: string) {
  const action = body.replace(/^(?:(?:and|then|also|now|next|please|(?:can|could|would|will) you)[ ,]+)+/i, "");
  const verb = /^([a-z]+) +\S/i.exec(action)?.[1];
  return !!verb && actions.includes(verb.toLowerCase());
}

function infer(body: string, agents: readonly ContinuousTypingAgent[]) {
  const named = addressed(body, agents);
  if (named.length) return named.length === 1 ? named[0].handle.toLowerCase() : ambiguous;
  if (!isRequest(body) || exclusion.test(body) || /\b(?:about|mentioning|named|called)\b|["“”]/i.test(body)) return target;
  const domains = specialties.filter(({ task }) => task.test(body));
  if (!domains.length) return target;
  if (domains.length !== 1) return ambiguous;
  // A test, article or other deliverable can mention a specialist's topic
  // without requesting work on it.
  const object = body.split(/ +(?:for|using|on|with) +/i, 1)[0];
  if (!domains[0].task.test(object) && !domains[0].object?.test(object)) return target;
  const matches = agents.filter(agent => declares(agent, domains[0].role));
  if (!matches.length) return target;
  return matches.length === 1 ? matches[0].handle.toLowerCase() : ambiguous;
}

// Find the first independent instruction before looking for a specialty.
// While the next instruction is incomplete, keep its text local too.
function firstInstruction(body: string, agents: readonly ContinuousTypingAgent[], reviewJoinedActions: boolean) {
  const separators = Array.from(body.matchAll(/([.!?;…。！？]) +| +(and(?: +then| +also)?|then|also|next)(?: +|$)/gi));
  let needsReview = false;
  for (const [index, match] of separators.entries()) {
    const end = match.index + (match[1]?.length ?? 0);
    const nextStart = match.index + match[0].length;
    const next = body.slice(nextStart, separators[index + 1]?.index);
    if (!next) return wait;
    if (/^(?:actually|(?:no[ ,]+)?i +meant)\b/i.test(next)) continue;
    // A revision belongs to the unsent request it modifies, regardless
    // of the separator. Keep any later, independent action isolated.
    if (dependsOnDraft(next)) continue;
    const connector = match[2]?.toLowerCase();
    // Keep an already identifiable second task out of the first check.
    // Leave uncertain sentence boundaries to the routing decision.
    const question = connector === "then" &&
      /^(?:(?:would|could|should|can) +\S+|(?:how|what|which|why|when|where|who) +(?:[\p{L}-]+ +)?(?:am|is|are|can|could|would|should|do|does|did|will)) +\S/iu.test(next);
    // Two verbs joined by "and" can describe a single deliverable. When no
    // recipient boundary is known, let the joint check see both clauses.
    const separateAction = isRequest(next) && !(reviewJoinedActions && connector === "and");
    if (question || separateAction || continuousTypingFollowup(next) || addressed(next, agents).length ||
        /^(?:(?:how|what|where|why|when|who) +(?:is|are|can|do|does|would|many|much)|(?:can|could|would) +you) +\S/i.test(next)) {
      return { kind: "split" as const, end, nextStart, needsReview };
    }
    // Keep a simple list together ("title and subtitle"). A possible
    // second action or addressee must remain private as it is typed.
    if (connector === "next" && /\b(?:the|my|our|your)$/i.test(body.slice(0, end))) continue;
    // Paired quantities may precede the request ("7 rows and 3 nulls,
    // give me ..."). Check both sides so a bare number never implies a list.
    const quantities = /(?:^| +)\d+ +[\p{L}-]+$/u.test(body.slice(0, end)) && /^\d+ +\p{L}/u.test(next);
    if (connector === "and" && (quantities || /^(?:(?:a|an|the|its) +)?[\p{L}\p{N}-]+[.!?]?$/u.test(next))) {
      const word = next.toLowerCase().replace(/ +/g, " ").replace(/,$/, "");
      if (!actions.some(action => action.startsWith(word)) && !agents.some(agent =>
        [agent.handle, agent.displayName].some(label => label?.trim().toLowerCase().startsWith(word)))) continue;
    }
    // A sentence can explain the preceding question. Keep scanning so a
    // later, independent instruction never enters the same routing check.
    if (connector === "and" || (match[1] && match[1] !== ";")) {
      // The next sentence could still be the start of "Sage, can you …".
      const fragment = next.toLowerCase().replace(/ +/g, " ").replace(/,$/, "");
      if (agents.some(agent => names(agent).some(name => name.startsWith(fragment)))) return wait;
      needsReview = true;
      continue;
    }
    return ambiguous;
  }
  return { kind: "whole" as const, needsReview };
}

function boundary(before: string) {
  const part = before.trimEnd();
  const connector = /(?:^| +)(?:and(?: +then| +also)?|then|also|next)$/i.exec(part);
  const request = part.slice(0, connector?.index ?? part.length).trimEnd();
  // "@a and @b" or "ask @b" is not a pair of instructions. A clear
  // separator is necessary but the classifier still decides completeness.
  if (!request || /^(?:please|hey|hi|hello|and|also|then|next)$/i.test(request)) return null;
  if (!connector && !/[.!?;…。！？]$/.test(request)) return null;
  return request.length;
}

/**
 * The caller supplies only the last confirmed target in this stream.
 * Slice [start, end) for classification and [0, end) for the original
 * addressed request. Only consume through nextStart on a full delivery.
 */
export function resolveContinuousTypingRoute(
  value: string,
  agents: readonly (string | ContinuousTypingAgent)[],
  recentAgentHandle?: string | null,
  mode: "local" | "assisted" | "batch" = "local",
): ContinuousTypingRoute {
  const first = value.search(/\S/);
  if (first < 0) return wait;
  const handles = agents.map(agent => (typeof agent === "string" ? agent : agent.handle).toLowerCase());
  if (!handles.length || handles.some(handle => !AGENT_HANDLE_REGEX.test(handle)) ||
      new Set(handles).size !== handles.length) return ambiguous;
  if (/[\r\n＠﹫]/.test(value)) return manual;

  let leading: string | null = null;
  let start = first;
  let end = value.trimEnd().length;
  let nextStart: number | null = null;
  let cursor = start;

  // Validate every @ before exposing any prefix. Do not ignore emails,
  // unresolved names or extra recipients later in the same editor value.
  for (const match of value.matchAll(/@([^ @]*)( *)/g)) {
    const index = match.index;
    const token = match[1];
    if (index > 0 && value[index - 1] !== " ") return manual;
    if (!/^[a-z0-9_-]*$/i.test(token)) return manual;
    const handle = token.toLowerCase();
    if (!match[2] && index + match[0].length === value.length &&
        handles.some(enabled => enabled.startsWith(handle))) return wait;
    if (!match[2] || !handles.includes(handle)) return manual;

    if (index === first) {
      leading = handle;
      start = index + match[0].length;
    } else {
      const length = boundary(value.slice(cursor, index));
      if (length === null) return ambiguous;
      if (nextStart === null) {
        nextStart = index;
        end = cursor + length;
      }
    }
    cursor = index + match[0].length;
  }

  if (end <= start) return wait;
  const profiles = agents.filter(agent => typeof agent !== "string");
  let needsReview = false;
  if (handles.length > 1 && profiles.length) {
    const text = value.slice(start, end);
    const reviewJoinedActions = mode !== "local" && !leading && nextStart === null &&
      !continuousTypingFollowup(text) && !addressed(text, profiles).length;
    const part = firstInstruction(text, profiles, reviewJoinedActions);
    if (part.kind === "wait" || part.kind === "hold") return part;
    if (part.kind === "split") {
      end = start + part.end;
      nextStart = start + part.nextStart;
    }
    // Only a group decision may interpret related prose. Never let it
    // settle conflicting addresses or override a known recipient boundary.
    needsReview = part.needsReview;
    if (needsReview && (mode === "local" || leading || value.includes("@") ||
        /\b(?:then|also|next)\b/i.test(value.slice(start, end)))) return ambiguous;
    if (hasEmbeddedAddress(value.slice(start, end), profiles, leading)) return ambiguous;
  }
  const range = { start, end, nextStart };
  if (leading) return { kind: "route", source: "mention", agentHandle: leading, ...range };
  if (handles.length === 1) return { kind: "route", source: "single", agentHandle: handles[0], ...range };

  const recent = recentAgentHandle?.toLowerCase();
  const body = value.slice(start, end);
  if (needsReview && (continuousTypingFollowup(body) || addressed(body, profiles).length)) return ambiguous;
  if (continuousTypingFollowup(body)) {
    if (!recent || !handles.includes(recent)) return target;
    return { kind: "route", source: "followup", agentHandle: recent, ...range };
  }
  if (!profiles.length) return target;
  const inferred = infer(body, profiles);
  // Different specialties may belong to separate questions. Let the model
  // find a boundary, but never deliver a conflicting range to a single agent.
  const mixed = specialties.filter(({ task }) => task.test(body)).length > 1;
  // A known specialty can still be followed by another independent task.
  // Make the roster available for that check without relaxing a named route.
  const canBatch = nextStart === null && !addressed(body, profiles).length;
  const eligible = mixed ? canBatch :
    inferred === target || (needsReview || mode === "batch" && canBatch) && typeof inferred === "string";
  if (mode !== "local" && eligible && profiles.length === handles.length &&
      profiles.length <= 12 && profiles.some(agent => agent.isDefault || agent.bio || agent.displayName || agent.description)) {
    const defaultIndex = profiles.findIndex(agent => agent.isDefault);
    if (defaultIndex >= 0 && profiles.some((agent, i) => i !== defaultIndex && agent.isDefault)) return ambiguous;
    return {
      kind: "consult", ...range, candidates: profiles.map(candidateLabel), requiresSplit: mixed,
      defaultCandidate: defaultIndex < 0 ? undefined : defaultIndex,
    };
  }
  if (needsReview) return ambiguous;
  if (typeof inferred !== "string") return inferred;
  return { kind: "route", source: "intent", agentHandle: inferred, ...range };
}
