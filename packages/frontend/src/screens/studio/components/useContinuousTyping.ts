import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { canStoreText, hasDraftPrefix, isPlainEditorState } from "../../../conversations/chatDraft";
import type { ComposerIntent, ComposerPrediction, ComposerSegment } from "../../../services/runtimeController/composerDecision";
import { controllerClient } from "../../../sdk/instafy";
import { generateUUID } from "../../../utils/uuid";
import { resolveContinuousTypingRoute, type ContinuousTypingAgent, type ContinuousTypingRoute, type RoutingProposal } from "./continuousTypingRoute";
import type { ContinuousFollowUp, FollowUpStatus } from "./continuousTypingDelivery";
import { blocksContinuousSplit, continuousTypingIntent, dependsOnDraft } from "./continuousTypingIntent";
import { activeTopicRun, rememberTopic, routingContext, topicLifetimeMs, type Topic } from "./continuousTypingTopics";
import { extractExplicitGithubRepoReference } from "./chatGithubImportIntent";
import type { ChatInputHandle } from "./chat-input/ChatInput";
import type { ContinuousTypingControl } from "./ContinuousTypingStatus";

type Options = {
  scope: string;
  manualContext?: boolean;
  predict?: boolean;
  projectId: string | null;
  credentialId: string | null;
  controllerId: string | null;
  targets: (ContinuousTypingAgent & { runId: string | null; clientMessageId?: string | null; queued?: boolean; acknowledgedTurn?: boolean; backlog?: boolean; disabledReason?: string | null; stop?: () => void })[];
  disabledReason: string | null;
  value: string;
  editorState: string | null;
  editor: RefObject<ChatInputHandle | null>;
  followUp: (request: ContinuousFollowUp) => Promise<FollowUpStatus>;
  submit: (prefix: string, agentHandle: string, signal: AbortSignal) => Promise<boolean | { runId: string }>;
};

type Live = Options & {
  route: ContinuousTypingRoute;
  modelSplit: boolean;
  mixed: boolean;
  unresolved: boolean;
  runId: string | null;
};

// Every Auto path (including speculative checks) needs the model's intent
// for the same prefix. Never infer a missing decision from the user's words.
async function checkDraft(input: Parameters<typeof controllerClient.completions.requestComposerDecision>[0]) {
  const reply = await controllerClient.completions.requestComposerDecision({ ...input, classifyIntent: true });
  if (reply.decision !== "send") return reply;
  const { intent } = reply;
  if (intent !== "revision" && intent !== "request") return { decision: "unavailable" as const, reason: undefined };
  return { ...reply, intent };
}

type EarlyCheck = {
  snapshot: string;
  runId: string;
  agent: string;
  candidate: string;
  suffix: string;
  abort: AbortController;
  result: ReturnType<typeof checkDraft>;
};

// Bind an advisory index to the exact roster and turn that were checked.
// The scope also includes profile IDs, runtime assignments and the connection.
type RoutingCheck = {
  proposal: RoutingProposal;
  // Keep the entire classified range for invalidation. Only this confirmed
  // subrange may be previewed, delivered and removed from the editor.
  split?: { end: number; nextStart: number };
  recent?: string;
  queued?: { handle: string; clientMessageId: string };
  turns: { handle: string; runId: string | null; confirmed?: boolean }[];
};

function bindRouting(proposal: RoutingProposal, targets: Options["targets"], topics: readonly Topic[]): RoutingCheck {
  const recent = routingContext(topics, targets);
  const last = topics[0];
  const target = recent && last ? targets.find(t => t.handle === last.handle) : undefined;
  const queued = target && last.clientMessageId && target.clientMessageId !== last.clientMessageId
    ? { handle: last.handle, clientMessageId: last.clientMessageId } : undefined;
  // An earlier agent may finish while another agent is answering. Only the
  // exact acknowledged turn for that agent can become idle during a check.
  const turns = targets.map(lane => {
    const topic = topics.find(t => t.handle === lane.handle && t.expires > Date.now());
    const confirmed = !!(recent && topic && !lane.backlog && !lane.disabledReason && activeTopicRun(topic, lane));
    return { handle: lane.handle, runId: lane.runId, confirmed };
  });
  return { proposal, recent, queued, turns };
}

// The previous Auto send can start or finish while the next question is
// checked. Follow that exact receipt once. Never move a steer to another run.
function routingForTurn(
  routing: RoutingCheck, target: Options["targets"][number], intent: ComposerIntent,
): RoutingCheck | null {
  const { queued, turns } = routing;
  const turn = turns.find(t => t.handle === target.handle);
  if (!turn || target.disabledReason) return null;
  if (turn.runId === target.runId) return routing;
  const started = target.runId && target.acknowledgedTurn && queued?.handle === target.handle &&
    queued.clientMessageId === target.clientMessageId;
  const finished = !target.runId && !target.queued && !target.backlog && turn.confirmed;
  if ((!started && !finished) || intent === "revision") return null;
  return {
    ...routing, queued: undefined,
    turns: turns.map(t => t === turn ? { handle: t.handle, runId: target.runId } : t),
  };
}

type GroupCheck = Pick<EarlyCheck, "candidate" | "abort" | "result"> & {
  agent: string | null;
  runId: string | null;
  routing?: RoutingCheck;
};

function sameProposal(proposal: RoutingProposal, plan: ContinuousTypingRoute, allowAppend = false) {
  return plan.kind === "consult" && plan.start === proposal.start &&
    ((plan.end === proposal.end && plan.requiresSplit === proposal.requiresSplit) ||
      (allowAppend && proposal.nextStart === null && plan.end > proposal.end)) &&
    plan.nextStart === proposal.nextStart && plan.defaultCandidate === proposal.defaultCandidate &&
    plan.candidates.length === proposal.candidates.length &&
    plan.candidates.every((label, index) => label === proposal.candidates[index]);
}

function acceptRoutingCut(
  routing: RoutingCheck, agent: string, candidate: string, prefix: string,
  targets: Options["targets"], lastRecipient: string | null,
): RoutingCheck | null {
  const { proposal } = routing;
  if (prefix === candidate) return proposal.requiresSplit ? null : routing;
  if (proposal.nextStart !== null || !candidate.startsWith(prefix) || prefix.trim().length < 4 ||
      prefix.trimEnd() !== prefix || !/\s/u.test(candidate.charAt(prefix.length))) return null;
  const rest = candidate.slice(prefix.length).trimStart();
  if (!rest) return null;
  // A later task must never lend its specialty to the first one.
  const alone = resolveContinuousTypingRoute(prefix, targets, lastRecipient, "assisted");
  if (alone.kind === "hold" || alone.kind === "wait" || alone.nextStart !== null ||
      (alone.kind === "consult" ? alone.requiresSplit : alone.agentHandle !== agent)) return null;
  return { ...routing, split: {
    end: proposal.start + prefix.length, nextStart: proposal.start + candidate.length - rest.length,
  } };
}

type Continuation = {
  snapshot: string;
  segments: ComposerSegment[];
  prediction?: ComposerPrediction;
  turns: RoutingCheck["turns"];
  candidates: string[];
  defaultCandidate?: number;
};

function remainingRequests(
  check: RoutingCheck | undefined, segments: ComposerSegment[] | undefined, snapshot: string, prefix: string,
  prediction: ComposerPrediction | undefined, targets: Options["targets"],
): Continuation | undefined {
  if ((!check && targets.length !== 1) || check?.proposal.nextStart != null || (!segments?.length && !prediction)) return;
  const rest = snapshot.slice(prefix.length).trimStart();
  if (!rest || (segments?.length && !rest.startsWith(segments[0].prefix))) return;
  return {
    snapshot: rest, segments: segments ?? [], prediction,
    turns: check?.turns ?? targets.map(({ handle, runId }) => ({ handle, runId })),
    candidates: check?.proposal.candidates ?? [], defaultCandidate: check?.proposal.defaultCandidate,
  };
}

type Stage =
  | { phase: "idle"; reviewTail?: string; offer?: Continuation; provisional?: Continuation; reconsider?: { snapshot: string; rejected: string } }
  | { phase: "sent"; prefix: string; consumed: string; next?: Continuation }
  | { phase: "held"; message?: string; manual?: boolean; cancelled?: boolean }
  | { phase: "checking"; snapshot: string; agent: string | null; leading: string; candidate: string; suffix: string; canExpand?: boolean; early?: EarlyCheck; routing?: RoutingCheck; predict?: boolean; checkSplit?: boolean; wholeTail?: boolean; rejected?: string }
  | { phase: "confirming"; snapshot: string; agent: string; intent: ComposerIntent; prefix: string }
  | { phase: "pending"; snapshot: string; agent: string; intent: ComposerIntent; prefix: string; quietUntil: number; routing?: RoutingCheck; modelSplit?: boolean; next?: Continuation; predicted?: boolean; wholeTail?: boolean; verification?: Continuation }
  | { phase: "sending"; prefix: string; agent: string; runId: string | null; startedAt: number };

const idle = { phase: "idle" } as const;
const unavailable: Record<string, string> = {
  credential_required: "Choose a personal AI connection to check drafts.",
  credential_rejected: "Reconnect your personal AI to check drafts.",
  insufficient_credits: "Not enough credits to check drafts.",
  rate_limited: "Draft checks are temporarily limited. Try again shortly.",
};
const uncertain = "Delivery unconfirmed. Check the chat before sending again.";
const sentenceEnd = /[.!?…。！？]\s*$/;
const clarificationMs = 900;
const checkIntervalMs = 2100;
const predictionIntervalMs = 1500;
const maxChecksPerMinute = 30;
const backgroundLimit = 20;
const minuteMs = 60_100;
const minIntervalMs = 600;
const quietMs = 1550;
const reviewMs = 400;
const correctionMs = 10_000;
const contextLimit = 400;

// Only use complete words from the snapshot as evidence for a new thought.
// A sentence break can supply one boundary. With short fragments, wait for
// a few words of context even if the classifier proposes an earlier cut.
function hasContinuation(text: string, sentence: boolean) {
  const [first, second, third] = text.trim().split(/\s+/u, 3);
  return !!third || (first.length >= 4 && (sentence || !!second));
}

// An earlier ending is a scheduling hint only. A new check must still
// establish an independent boundary and choose its own recipient.
type Sampling = "initial" | "sampled" | { end: string };

function wordSampleAt(body: string, started: number, starts: readonly number[], sampling: Sampling, predict: boolean) {
  const previous = starts.at(-1) ?? 0;
  // Punctuation can justify *checking* earlier. Only the model can decide
  // whether the following words are a new thought or supporting detail.
  const end = body.search(/[\p{Sentence_Terminal}…]\s/u);
  if (end >= 0 && !hasContinuation(body.slice(end + 1), true)) return Infinity;
  // Spread the second half of the background allowance over the time
  // left until a slot opens. Otherwise long streams hit a silent gap.
  if (starts.length >= backgroundLimit) return Infinity;
  const spacing = starts.length < backgroundLimit / 2 ? 0 :
    (starts[0] + minuteMs - previous) / (backgroundLimit - starts.length + 1);
  // A complete request grew while the model was deciding. Its approval
  // has expired, but we can ask about the extension at the next word break.
  if (typeof sampling === "object") {
    if (predict && !sentenceEnd.test(sampling.end) &&
        body.slice(sampling.end.length).trim().split(/\s+/u, 3).length < 3) return Infinity;
    return previous + Math.max(minIntervalMs, spacing);
  }
  // Time spent typing during inference counts towards the interval.
  // A forecast needs time to arrive while the user is still typing. Start
  // with a few complete words, then reuse the same rolling allowance.
  const interval = predict ? predictionIntervalMs : checkIntervalMs;
  const initialDelay = predict ? interval : 2 * interval;
  const earliest = sampling === "sampled" || end >= 0 ? 0 : started + initialDelay;
  return Math.max(earliest, previous + Math.max(interval, spacing));
}

const openQualifier = /\s(?:but|except|unless|without|with|for|before|until|only if|instead of)$/i;
// Offer one clear action at a time even if a slow check left several complete
// requests in the buffer. The model still decides whether that first part is
// independent, with the remaining words as lookahead.
const verbs = [
  "add", "build", "change", "check", "choose", "compare", "create", "describe", "explain", "find",
  "give", "list", "make", "pick", "rank", "show", "suggest", "tell", "write",
];

// "then" can start inference while the next word is being written.
// The verb must be complete before we commit to that cut.
function actionBoundary(body: string, allowPartial: boolean): number | null {
  const match = /\s+then(?:\s+(\S*)|$)/i.exec(body);
  if (!match) return null;
  // A long buffer is safe to split only when at least the next instruction
  // fits in the lookahead window. Keep longer continuous prose intact.
  if (body.length - match.index > contextLimit &&
      actionBoundary(body.slice(match.index, match.index + contextLimit).trimStart(), false) === null) return null;
  // A change of mind while the original is still editable belongs with it.
  // Let the classifier see both versions and decide when the revision ends.
  if (dependsOnDraft(body.slice(match.index))) return null;
  const word = (match[1] ?? "").toLowerCase();
  const typing = match.index + match[0].length === body.length;
  const action = typing ? allowPartial && verbs.some(verb => verb.startsWith(word)) : verbs.includes(word);
  return action ? match.index : null;
}

function lookahead(body: string, start: number) {
  const suffix = body.slice(start, start + contextLimit);
  const next = suffix.trimStart();
  if (!/^then\s/i.test(next)) return suffix;
  // The model only needs the adjacent action to decide the proposed cut.
  // Local cancellation, qualification and recipient checks see the full text.
  const second = actionBoundary(next, false);
  return second === null ? suffix : suffix.slice(0, suffix.length - next.length + second);
}

function manualDraftReason(value: string, editorState: string | null) {
  if (!value.trim()) return null;
  if (value.length > 2000 || !canStoreText(value) || !isPlainEditorState(editorState) ||
      /[\r\n`]|^\s*\/|\b(?:delete|deploy|publish|purchase|transfer|approve|password|passphrase|secret|token|otp)\b/i.test(value) ||
      extractExplicitGithubRepoReference(value)) {
    return "Send this draft manually.";
  }
  return null;
}

// Continue evaluating a stable beginning while later keystrokes arrive. If
// those keystrokes qualify the instruction, require a fresh decision instead.
function stillReady(value: string, prefix: string, snapshot: string, split: "model" | "local" | null, mixed: boolean, joint = false) {
  if (!hasDraftPrefix(value, prefix) || blocksContinuousSplit(value, prefix, actionBoundary(value, false) === prefix.length)) return false;
  const tail = value.slice(prefix.length).trimStart();
  // A final preposition may belong to a complete question. Let the joint
  // classifier judge it in context, never a speculative local cut.
  if (/\s(?:also|and|then)$/i.test(prefix) || (openQualifier.test(prefix) && (!joint || split === "local"))) return false;
  if (/^(?:[,;:]|(?:but|except|unless|only|before|actually|wait|instead|don't|do not|without|if|until|on|with|for|in|by|to)\b)/i.test(tail)) return false;
  // An unpunctuated end can still gain a constraint while the model is
  // deciding. Require it to have seen at least the first word of the next
  // thought, or wait for a new snapshot including those edits.
  if (!tail) return value === snapshot;
  // An apparent second request can become a revision during review.
  if ((split !== "local" || /^then\s/i.test(tail)) && dependsOnDraft(tail)) return false;
  const seen = snapshot.slice(prefix.length).trimStart();
  // A second specialty can appear during inference or preview. Require
  // enough evidence on both sides in the original snapshot, even then.
  if (mixed && !sentenceEnd.test(prefix) &&
      (prefix.trim().split(/\s+/u).length < 3 || seen.trimEnd().split(/\s+/u).length < 3)) return false;
  if (split === "model" && !sentenceEnd.test(seen) && !hasContinuation(seen, sentenceEnd.test(prefix))) return false;
  // A speculative "th" might grow into "the", "that", or a qualifier.
  // Never reuse it without seeing the full connector and delimited verb.
  if (/^th$/i.test(seen)) return actionBoundary(value, false) === prefix.length;
  // An early check can see just "then ". Wait for a complete following
  // verb and its delimiter, even if the previous thought was punctuated.
  if (/^then(?:\s+\S*)?$/i.test(seen) && actionBoundary(value, false) !== prefix.length) return false;
  if (sentenceEnd.test(prefix) || split) return true;
  // A space typed during the check can confirm the model saw the entire
  // next word. An extra letter instead (e.g. "the" becoming "then") cannot.
  const confirmed = /\s/.test(tail.charAt(seen.length)) ? seen + " " : seen;
  // A complete following word can still be part of the same noun phrase
  // ("a one line description"). Require an independent request cue too.
  if (/^(?:then|also|next)\s/i.test(confirmed)) return true;
  const action = /^(?:(?:and|please|can you|could you|would you)\s+)?([a-z]+)\s/i.exec(confirmed);
  return !!action && verbs.includes(action[1].toLowerCase());
}

function canDeliver(current: Live, agent: string, prefix: string, snapshot: string) {
  const { route, value } = current;
  // Appending letters to the last checked word changes the evidence for a split.
  if (current.modelSplit && !hasDraftPrefix(value, snapshot)) return false;
  if (route.kind !== "route" || route.agentHandle !== agent || prefix.length <= route.start ||
      prefix.length > route.end || !value.startsWith(snapshot)) return false;
  // The model can choose the recipient of an already isolated request.
  // Use exactly the same boundary checks during preview and delivery.
  const split = current.modelSplit ? "model" :
    route.nextStart !== null && route.end === prefix.length && snapshot.slice(route.nextStart).trim() ? "local" : null;
  if (!stillReady(value, prefix, snapshot, split, current.mixed, route.source === "model")) return false;
  // A shorter model cut cannot borrow a recipient from later words.
  if (route.source !== "intent") return true;
  const alone = resolveContinuousTypingRoute(prefix, current.targets);
  return alone.kind === "route" && alone.agentHandle === agent;
}

// Matching a few more typed letters shortens the hint. Only an exact match
// in the live editor may take the ordinary preview path.
function matchPrediction(offer: Continuation, live: Live) {
  const { prediction, snapshot, turns } = offer;
  const { targets, value, route } = live;
  if (!live.predict || !prediction || offer.segments.length || !value.startsWith(snapshot) ||
      turns.length !== targets.length || turns.some((turn, i) => turn.handle !== targets[i].handle ||
        turn.runId !== targets[i].runId) || (route.kind !== "consult" && route.kind !== "route") ||
      route.start !== 0 || route.nextStart !== null) return null;
  const expected = snapshot.trimEnd() + prediction.insert;
  if (!expected.startsWith(value) || expected.trimEnd() !== expected ||
      manualDraftReason(expected, null) || continuousTypingIntent(expected) === "cancel") return null;
  return { value, remainder: expected.slice(value.length) };
}

function sameTurns(proposal: Continuation, targets: Options["targets"], verifyingFor?: string) {
  return proposal.turns.length === targets.length && proposal.turns.every((turn, i) => {
    const target = targets[i];
    if (turn.handle !== target.handle) return false;
    if (turn.runId === target.runId) return true;
    // A split verdict is already bound to one recipient. An acknowledged
    // turn finishing elsewhere cannot change that recipient or the cut.
    return !!verifyingFor && turn.handle !== verifyingFor && !!turn.confirmed && !target.runId &&
      !target.queued && !target.backlog && !target.disabledReason;
  });
}

// A batch is advisory. Re-enter the ordinary preview path one message at a
// time, only after the previous receipt and the matching editor update.
function previewContinuation(
  batch: Continuation, live: Live, lastRecipient: string | null, quietUntil: number,
): Stage | null {
  const { snapshot, segments, turns } = batch;
  const { route, targets, value } = live;
  const [item, ...remaining] = segments;
  if (!item && matchPrediction(batch, live)) return { phase: "idle", offer: batch };
  if (!item || item.intent !== "request" || !value.startsWith(snapshot) ||
      turns.length !== targets.length || turns.some((t, i) => t.handle !== targets[i].handle)) return null;
  const target = targets[item.recipient];
  if (!target || target.disabledReason || target.runId !== turns[item.recipient]?.runId) return null;
  const agent = target.handle;
  const prefix = item.prefix;
  if ((route.kind !== "consult" && route.kind !== "route") || route.start !== 0 || route.nextStart !== null ||
      !snapshot.startsWith(prefix) || prefix.trim().length < 4) return null;
  const rest = snapshot.slice(prefix.length).trimStart();
  const modelSplit = !!rest;
  if (value !== snapshot && (!modelSplit || !/\s$/u.test(snapshot))) return null;
  const next = (remaining.length || batch.prediction) && rest ? { ...batch, snapshot: rest, segments: remaining } : undefined;
  const pending = { phase: "pending", prefix, intent: item.intent, agent, snapshot, quietUntil, modelSplit, next } as const;
  if (route.kind === "route") {
    if ((route.source !== "intent" && route.source !== "single") ||
        !canDeliver({ ...live, modelSplit }, agent, prefix, snapshot)) return null;
    return pending;
  }
  if (route.defaultCandidate !== batch.defaultCandidate || route.candidates.length !== batch.candidates.length ||
      route.candidates.some((label, index) => label !== batch.candidates[index])) return null;
  const routing = acceptRoutingCut({ proposal: route, turns }, agent, snapshot.trimEnd(), prefix, targets, lastRecipient);
  if (!routing || !stillReady(value, prefix, snapshot, modelSplit ? "model" : null, live.mixed, true)) return null;
  return { ...pending, routing };
}

async function deliver(
  options: Live, agentHandle: string, prefix: string, intent: ComposerIntent, signal: AbortSignal,
): Promise<string | null | { runId: string } | { clientMessageId: string }> {
  const { runId, controllerId } = options;
  const backlog = options.targets.find(t => t.handle === agentHandle)?.backlog;
  if (!runId && !backlog) {
    const receipt = await options.submit(prefix, agentHandle, signal);
    return receipt === true ? null : receipt || uncertain;
  }
  if (!controllerId || !agentHandle) return "Wait for the chat to sync.";
  // A queued predecessor must run first, even if this message revises it.
  const mode = runId && !backlog && intent === "revision" ? "steer" : "queue";
  const request: ContinuousFollowUp = {
    mode,
    conversationId: controllerId,
    expectedRunId: runId,
    clientMessageId: generateUUID(),
    content: prefix,
    targetAgentHandle: agentHandle,
    signal,
  };
  // Only reconcile the same delivery. A second ordinary send could start a
  // duplicate job or target a different turn after an ambiguous response.
  for (let attempt = 0; attempt < 9 && !signal.aborted; attempt++) {
    const started = Date.now();
    const status = await options.followUp(request);
    if (status === "accepted") {
      return mode === "steer" && runId ? { runId } : { clientMessageId: request.clientMessageId };
    }
    if (status === "unavailable") return "Message not accepted. Review the chat and queue before retrying.";
    if (status !== "pending" || attempt === 8) break;
    // A slow response already includes time for the agent to accept the input.
    const backoff = 600 - (Date.now() - started);
    if (backoff > 0) await new Promise(resolve => setTimeout(resolve, backoff));
  }
  return uncertain;
}

export function useContinuousTyping(options: Options) {
  const { scope, projectId, credentialId, value, editorState, editor, targets } = options;
  const [enabledScope, setEnabledScope] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>(idle);
  const [composing, setComposing] = useState(false);
  const active = enabledScope === scope;
  const lastChecked = useRef("");
  const typedFrom = useRef<string | null>(null);
  const firstEditAt = useRef<number | null>(null);
  const lastEditAt = useRef(0);
  const checkStarts = useRef<number[]>([]);
  const lastBoundary = useRef("");
  const retriedCheck = useRef(false);
  const sampling = useRef<Sampling>("initial");
  const typingGap = useRef(0);
  const recent = useRef("");
  const tailReviewed = useRef(false);
  const recentRun = useRef<string | null>(null);
  // Unlike the short editing window above, a confirmed topic survives the
  // editor emptying between two questions in this continuous typing session.
  const topics = useRef<Topic[]>([]);
  const recentQueue = useRef<{ id: string; previous?: Topic } | null>(null);
  const topicTimer = useRef<number | undefined>(undefined);
  const clearTopics = useCallback(() => {
    window.clearTimeout(topicTimer.current);
    topics.current = [];
    recentQueue.current = null;
  }, []);
  const correction = useRef<{ body: string; expires: number; timer: number } | null>(null);
  const clearCorrection = useCallback(() => {
    if (correction.current) window.clearTimeout(correction.current.timer);
    correction.current = null;
  }, []);
  const previewStarted = useRef(0);
  const [lastRecipient, setLastRecipient] = useState<string | null>(null);
  const cancelling = active && !composing && value.length <= 2000 && continuousTypingIntent(value) === "cancel";
  const armed = useRef(false);
  const pauseAfterDelivery = useRef(false);
  const delivery = useRef<AbortController | null>(null);
  const draftRun = useRef<{ handle: string; id: string } | null>(null);
  const early = useRef<EarlyCheck | null>(null);
  const groupCheck = useRef<GroupCheck | null>(null);
  const discardEarly = useCallback(() => {
    early.current?.abort.abort();
    early.current = null;
  }, []);
  const draftReason = active ? manualDraftReason(value, editorState) : null;
  let plan = resolveContinuousTypingRoute(active && !draftReason ? value : "", targets, lastRecipient, "assisted");
  const mixed = plan.kind === "consult" && !!plan.requiresSplit;
  const routing = (stage.phase === "checking" || stage.phase === "pending") ? stage.routing : undefined;
  // A group check taken at a word break can still identify an earlier
  // request as typing continues. A whole-draft approval cannot grow with it.
  const canAppend = (stage.phase === "checking" || (stage.phase === "pending" && !!(routing?.split || stage.modelSplit))) &&
    (/\s$/u.test(stage.snapshot) || (stage.phase === "checking" && stage.predict === true)) &&
    value.startsWith(stage.snapshot) && value.length > stage.snapshot.length;
  // The next thought may briefly be unresolved mid-word. Retain the
  // check but suspend delivery until the live route is valid again.
  const unresolved = canAppend && plan.kind === "wait" && !draftReason && !value.includes("@");
  if (unresolved) plan = resolveContinuousTypingRoute(stage.snapshot, targets, lastRecipient, "assisted");
  // Appending a second specialty can turn a known route into a group
  // question. Keep checking the original words only. canDeliver still
  // requires a proven cut and the same recipient for the isolated prefix.
  if (canAppend && !routing && stage.agent && plan.kind === "consult" && plan.nextStart === null) {
    const original = resolveContinuousTypingRoute(stage.snapshot, targets, lastRecipient, "assisted");
    if (original.kind === "route" && original.source === "intent" && original.nextStart === null &&
        original.agentHandle === stage.agent) plan = original;
  }
  const matchingPlan = !routing || sameProposal(routing.proposal, plan, canAppend);
  const selectedTurn = stage.phase === "pending" && matchingPlan
    ? routing?.turns.find(turn => turn.handle === stage.agent) : undefined;
  const route: ContinuousTypingRoute = selectedTurn && routing
    ? { kind: "route", source: "model", agentHandle: selectedTurn.handle, start: routing.proposal.start,
        end: routing.proposal.end, nextStart: routing.proposal.nextStart, ...routing.split }
    : plan;
  const target = route.kind === "route" ? targets.find(t => t.handle === route.agentHandle) : null;
  const runId = target?.runId ?? null;
  const disabledReason = options.disabledReason || draftReason || target?.disabledReason || null;
  // An independent request can join the durable queue behind a known
  // run immediately. A revision still waits for that exact run to start.
  const queued = !!target?.queued;
  const awaitingStart = queued && (!runId || stage.phase !== "pending" || stage.intent !== "request");
  const current: Live = {
    ...options, runId, route, mixed, unresolved,
    modelSplit: !!routing?.split || (stage.phase === "pending" && !!stage.modelSplit),
    disabledReason: disabledReason || (awaitingStart ? "Waiting for the agent to start…" : null),
  };
  const latest = useRef(current);
  useLayoutEffect(() => {
    // Restoring a draft can produce the same suffix as a suggestion. Only a
    // typing or Tab event from the immediately preceding value counts.
    const previous = latest.current.value;
    if (previous !== value && typedFrom.current !== previous) {
      // The final keystroke can precede the previous request's receipt.
      // Carry it across only the exact removal performed by consumePrefix.
      const removed = stage.phase === "sent" && stage.next?.prediction ? stage.consumed : null;
      typedFrom.current = removed && previous === removed + value && typedFrom.current?.startsWith(removed)
        ? typedFrom.current.slice(removed.length) : null;
    }
    latest.current = current;
  });

  // Give the model the same bounded context for any wording. In a group,
  // an older topic is relevant only while that agent's exact turn is active.
  const priorRequest = useCallback((agent: string) => {
    const target = latest.current.targets.find(t => t.handle === agent);
    if (agent === lastRecipient) {
      if (target?.runId && recentRun.current && target.runId !== recentRun.current) return undefined;
      if (recent.current) return recent.current;
      const previous = correction.current;
      if (previous && previous.expires > Date.now()) return previous.body;
    }
    const topic = topics.current.find(t => t.handle === agent && t.expires > Date.now());
    return topic && target && activeTopicRun(topic, target) ? topic.excerpt : undefined;
  }, [lastRecipient]);

  // Give an incomplete follow-up time to develop before prompting for a name.
  const [clarify, setClarify] = useState(false);
  useEffect(() => {
    setClarify(false);
    if (!active || route.kind !== "hold" || disabledReason || composing) return;
    const timer = setTimeout(() => setClarify(true), clarificationMs);
    return () => clearTimeout(timer);
  }, [active, composing, disabledReason, route.kind, value]);
  // Only keep acknowledged text from the same uninterrupted stream. Never
  // read chat history or carry this context across sessions, holds or chats.
  useLayoutEffect(() => {
    if (!active || stage.phase === "held") {
      recent.current = "";
      recentRun.current = null;
      clearTopics();
      clearCorrection();
    }
  }, [active, clearCorrection, clearTopics, stage]);
  // Count only time spent showing this exact text and recipient. A positive
  // confirmation keeps the same preview on screen without restarting it.
  const preview = stage.phase === "pending" ? stage : null;
  useLayoutEffect(() => {
    previewStarted.current = Date.now();
  }, [preview?.agent, preview?.prefix, preview?.snapshot]);
  useLayoutEffect(() => {
    if (!value.trim()) recent.current = "";
  }, [value]);
  useLayoutEffect(() => {
    setEnabledScope(null);
    typedFrom.current = null;
    setStage(idle);
    setComposing(false);
    setLastRecipient(null);
    lastBoundary.current = "";
    sampling.current = "initial";
    typingGap.current = 0;
    lastEditAt.current = 0;
    armed.current = false;
    lastChecked.current = "";
    firstEditAt.current = null;
    retriedCheck.current = false;
    return () => {
      discardEarly();
      clearCorrection();
      clearTopics();
      delivery.current?.abort();
      delivery.current = null;
    };
  }, [clearCorrection, clearTopics, discardEarly, scope]);

  // A new local chat receives its first controller ID on send. Once bound,
  // losing or replacing that identity invalidates any outstanding delivery.
  const boundChat = useRef(options.controllerId);
  useLayoutEffect(() => {
    if (boundChat.current && boundChat.current !== options.controllerId) {
      armed.current = false;
      delivery.current?.abort();
      setEnabledScope(null);
    }
    boundChat.current = options.controllerId;
  }, [options.controllerId]);

  const hold = useCallback(() => {
    if (!active) return;
    armed.current = false;
    discardEarly();
    if (delivery.current) pauseAfterDelivery.current = true;
    else setStage(previous => previous.phase === "held" ? previous : { phase: "held" });
  }, [active, discardEarly]);

  // Cancelling a worker reply or queue edit can leave its text in this
  // editor. Only an explicit resume may turn it into an ordinary chat.
  const manualDraft = !!options.manualContext && !!value.trim();
  useLayoutEffect(() => {
    if (!active || !manualDraft || stage.phase === "held") return;
    armed.current = false;
    discardEarly();
    if (delivery.current) pauseAfterDelivery.current = true;
    else setStage({ phase: "held", manual: true });
  }, [active, discardEarly, manualDraft, stage.phase]);

  // A local cancellation is authoritative even when a check is in flight.
  // Never claim an already submitted request has been recalled.
  useLayoutEffect(() => {
    if (!cancelling || !armed.current || stage.phase === "held") return;
    armed.current = false;
    if (delivery.current) {
      pauseAfterDelivery.current = true;
    } else {
      setStage({ phase: "held", cancelled: true });
    }
  }, [cancelling, stage.phase]);

  useLayoutEffect(() => {
    if (!value) {
      sampling.current = "initial";
      armed.current = false;
      firstEditAt.current = null;
      if (stage.phase === "held" && stage.manual) setStage(idle);
    }
  }, [value, stage]);

  useEffect(() => {
    if (!active) return;
    const onVisibility = () => { if (document.hidden) hold(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", hold);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", hold);
    };
  }, [active, hold]);

  // Changes after a snapshot must not restart its request or countdown.
  const snapshotValid = !("snapshot" in stage) ||
    (matchingPlan && (!("wholeTail" in stage) || !stage.wholeTail || value === stage.snapshot) &&
      (stage.phase !== "pending" || !stage.predicted || (options.predict && value === stage.snapshot)) &&
      (stage.agent === target?.handle || (stage.agent === null && !!routing)) && value.startsWith(stage.snapshot) &&
      (stage.phase !== "pending" || canDeliver(current, stage.agent, stage.prefix, stage.snapshot)));
  const draft = stage.phase === "idle" || stage.phase === "confirming" ? value : null;
  const previewRunId = stage.phase === "pending" ? runId : null;
  const deferDelivery = stage.phase === "pending" && (awaitingStart || unresolved);
  const verification = preview?.verification;
  const eligible = active && !disabledReason && !composing && !cancelling && snapshotValid &&
    (!verification || sameTurns(verification, targets, preview?.agent)) && (!!target || route.kind === "consult") && !!value.trim();
  const offer = stage.phase === "idle" ? stage.offer : undefined;
  const prediction = offer && eligible && armed.current ? matchPrediction(offer, current) : null;
  const dismissPrediction = useCallback(() => {
    setStage(previous => previous.phase === "idle" && previous.offer ? idle : previous);
  }, []);
  useLayoutEffect(() => {
    if (offer && !prediction) dismissPrediction();
  }, [offer, prediction, dismissPrediction]);

  // A group route is deliberately unresolved through "then @sa…". Use that
  // time to check only the preceding words, never the second recipient's text.
  // This is advisory. Only the normal, fully resolved route can use the result.
  const proposal = active && !disabledReason && !cancelling && !composing && !verification && targets.length > 1 &&
    stage.phase !== "held" && stage.phase !== "sending" ? /^(.*?) +then(?: |$)/i.exec(value)?.[1] : null;
  useEffect(() => {
    if (!proposal || !projectId || !credentialId || !armed.current || document.hidden ||
        latest.current.value.trimEnd() !== proposal + " then" || !editor.current?.canSendPrefix(latest.current.value)) return;
    const targets = latest.current.targets;
    const route = resolveContinuousTypingRoute(proposal, targets, lastRecipient, "assisted");
    if ((route.kind !== "route" && route.kind !== "consult") || route.nextStart !== null) return;
    const candidate = proposal.slice(route.start);
    if (candidate.length < 4 || openQualifier.test(candidate) || blocksContinuousSplit(proposal, proposal)) return;
    const now = Date.now();
    const starts = checkStarts.current.filter(at => now - at < minuteMs);
    if (starts.length >= backgroundLimit || now - (starts.at(-1) ?? 0) < minIntervalMs) return;
    checkStarts.current = [...starts, now];
    const abort = new AbortController();
    const agent = route.kind === "route" ? route.agentHandle : null;
    const routing = route.kind === "consult" ? bindRouting(route, targets, topics.current) : undefined;
    const runId = targets.find(t => t.handle === agent)?.runId ?? null;
    const result = checkDraft({
      projectId, credentialId, prefix: candidate, suffix: "", wholeRequest: true,
      candidates: routing?.proposal.candidates, defaultCandidate: routing?.proposal.defaultCandidate,
      recent: agent ? priorRequest(agent) : routing?.recent,
      signal: abort.signal,
    }).catch(() => ({ decision: "wait" as const }));
    groupCheck.current = { agent, runId, routing, candidate, abort, result };
    return () => {
      abort.abort();
      groupCheck.current = null;
    };
  }, [credentialId, editor, lastRecipient, priorRequest, projectId, proposal, scope]);

  // A slow steer can take several seconds. Check at most one independent
  // follow-up while we wait, without including the unacknowledged message.
  // This is advisory only. No preview, delivery or removal before receipt.
  useEffect(() => {
    if (stage.phase !== "sending") return;
    const rest = value.slice(stage.prefix.length + 1);
    if (!eligible || !projectId || !credentialId || targets.length !== 1 || queued ||
        !runId || stage.runId !== runId || stage.agent !== target?.handle ||
        !value.startsWith(stage.prefix + " ") || !/^\S/.test(rest) || rest.includes("@") ||
        manualDraftReason(rest, null) || continuousTypingIntent(rest)) {
      discardEarly();
      return;
    }
    if (early.current && !rest.startsWith(early.current.snapshot)) discardEarly();
    if (early.current || !armed.current || rest.trim().length < 8) return;
    const cut = actionBoundary(rest, false);
    const candidate = rest.slice(0, cut ?? rest.length).trimEnd();
    if (candidate.length < 4 || openQualifier.test(candidate)) return;
    const now = Date.now();
    const starts = checkStarts.current.filter(at => now - at < minuteMs);
    if (starts.length >= backgroundLimit) return;
    const deadline = Math.max(stage.startedAt + minIntervalMs, (starts.at(-1) ?? 0) + minIntervalMs,
      cut === null ? lastEditAt.current + 400 : now);
    const timer = setTimeout(() => {
      if (!armed.current || !delivery.current || document.hidden || !editor.current?.canSendPrefix(value)) return;
      const abort = new AbortController();
      const suffix = lookahead(rest, candidate.length);
      checkStarts.current = [...starts, Date.now()];
      const result = checkDraft({
        projectId, credentialId, prefix: candidate, suffix, recent: priorRequest(stage.agent), signal: abort.signal,
      }).catch(() => ({ decision: "wait" as const }));
      early.current = { agent: stage.agent, runId, snapshot: rest, candidate, suffix, abort, result };
    }, deadline - now);
    return () => clearTimeout(timer);
  }, [credentialId, discardEarly, editor, eligible, priorRequest, projectId, queued, runId, stage, target?.handle, targets.length, value]);

  // A provisional cut never starts a delivery timer. Use this sampling slot
  // for one short verdict about the actual new words, without a Tab hint.
  useEffect(() => {
    if (!verification || !preview || !eligible || manualDraft || !projectId || !credentialId) return;
    const { prefix, agent, snapshot } = preview;
    const { candidates, defaultCandidate, segments } = verification;
    const recipient = candidates.length ? segments[0].recipient : undefined;
    const abort = new AbortController();
    const timeout = setTimeout(() => {
      abort.abort();
      setStage({ phase: "held", message: "Draft check timed out." });
    }, 10500);
    void checkDraft({
      projectId, credentialId, prefix: snapshot.trimEnd(), suffix: "", wholeRequest: false,
      candidates: candidates.length ? candidates : undefined, defaultCandidate,
      confirmPrefix: prefix, confirmRecipient: recipient, signal: abort.signal,
      recent: candidates.length ? routingContext(topics.current, latest.current.targets) : priorRequest(agent),
    }).then(reply => {
      if (abort.signal.aborted) return;
      if (reply.decision === "unavailable") {
        setStage({ phase: "held", message: unavailable[reply.reason ?? ""] ?? "Draft check unavailable." });
      } else if (reply.decision === "send" && reply.intent === "request" && reply.prefix === prefix &&
          reply.recipient === recipient && canDeliver(latest.current, agent, prefix, snapshot)) {
        setStage({ ...preview, verification: undefined });
      } else if (reply.decision === "wait" && latest.current.value === snapshot) {
        // A veto applies to the proposed cut. The settled draft may have a
        // different boundary or one complete request with a new constraint.
        lastChecked.current = "";
        setStage({ phase: "idle", reconsider: { snapshot, rejected: prefix } });
      } else {
        setStage(idle);
      }
    }).catch(() => {
      if (!abort.signal.aborted) setStage({ phase: "held", message: "Draft check failed." });
    });
    return () => { abort.abort(); clearTimeout(timeout); };
  }, [credentialId, eligible, manualDraft, preview, priorRequest, projectId, verification]);

  // The final decision does not request suggestions. Toggling autocomplete
  // while it is in flight must not abort and restart the same check.
  const allowPrediction = !(stage.phase === "checking" && stage.wholeTail) && !!options.predict;
  useEffect(() => {
    if (!active || manualDraft || cancelling || stage.phase === "sending" || stage.phase === "held") return;
    if (stage.phase === "sent") {
      // A receipt shouldn't stall a follow-up that is already being typed.
      const timer = setTimeout(() => {
        const live = latest.current;
        const next = stage.next && armed.current && !document.hidden && !composing &&
          !live.disabledReason && live.scope === scope && editor.current?.canSendPrefix(live.value)
          ? previewContinuation(stage.next, live, lastRecipient, lastEditAt.current + quietMs)
          : null;
        setStage(next ?? idle);
      }, latest.current.value.trim() ? 0 : 450);
      return () => clearTimeout(timer);
    }
    if (!eligible || !projectId || !credentialId) {
      discardEarly();
      lastChecked.current = "";
      setStage(idle);
      return;
    }
    if (stage.phase === "idle") {
      if (stage.offer && draft) {
        const live = latest.current;
        const match = matchPrediction(stage.offer, live);
        const { snapshot, prediction } = stage.offer;
        if (match?.remainder) {
          // Leave ghost text out of the editor and every delivery. If the
          // user pauses partway through it, check their actual words again.
          lastChecked.current = snapshot;
          if (draft === snapshot) return;
          const timer = setTimeout(() => setStage(idle), Math.max(0, lastEditAt.current + 650 - Date.now()));
          return () => clearTimeout(timer);
        }
        const from = typedFrom.current;
        const recipient = prediction?.recipient ?? (live.targets.length === 1 ? 0 : undefined);
        if (match && prediction?.intent === "request" && recipient !== undefined &&
            from?.startsWith(snapshot) && from.length < draft.length && draft.startsWith(from) &&
            !document.hidden && armed.current && editor.current?.canSendPrefix(draft)) {
          const pending = previewContinuation({
            ...stage.offer, snapshot: draft, prediction: undefined,
            segments: [{ prefix: draft, recipient, intent: "request" }],
          }, live, lastRecipient, lastEditAt.current + quietMs);
          if (pending?.phase === "pending") {
            lastChecked.current = draft;
            setStage({ ...pending, predicted: true });
            return;
          }
        }
        // A different ending or a display-only hint still needs its own check.
        setStage(idle);
        return;
      }
      const prepared = early.current;
      if (prepared) {
        early.current = null;
        const { runId: preparedRun, agent, snapshot, candidate, suffix } = prepared;
        const current = latest.current;
        if (armed.current && current.runId === preparedRun && current.route.kind === "route" &&
            current.route.agentHandle === agent && draft?.startsWith(snapshot) && editor.current?.canSendPrefix(draft)) {
          lastChecked.current = snapshot;
          firstEditAt.current = null;
          setStage({ phase: "checking", agent, snapshot, candidate, suffix, leading: "", early: prepared });
          return;
        }
        prepared.abort.abort();
      }
      if (!draft || !armed.current || draft.trim().length < 4) return;
      const wholeTail = stage.reviewTail === draft;
      if (!wholeTail && draft === lastChecked.current) return;
      const { route } = latest.current;
      if (route.kind !== "route" && route.kind !== "consult") return;
      const leading = draft.slice(0, route.start);
      const body = draft.slice(route.start, route.nextStart === null ? undefined : route.end);
      if (body.trim().length < 4) return;
      // In group chats "then" may introduce another @recipient. Wait for
      // the next token so we don't check the same request twice as they type.
      if (latest.current.targets.length > 1 && route.nextStart === null && /\sthen\s*$/i.test(body)) return;
      // An unfinished qualifier is still useful for autocomplete.
      const hasConnector = /[.!?;…]|\s(?:then|also|and)\s/i.test(body);
      if (!allowPrediction && route.kind !== "consult" && openQualifier.test(body.trimEnd()) && !hasConnector) return;
      const now = Date.now();
      firstEditAt.current ??= now;
      // Start a check as the user pauses, but keep the longer quiet window
      // before delivery. A slow typist should not trigger a call per letter.
      const gap = typingGap.current || 180;
      const settledAt = lastEditAt.current + (sentenceEnd.test(draft) ? 160 : Math.min(650, Math.max(230, Math.ceil(gap * 1.8))));
      const starts = checkStarts.current.filter(at => now - at < minuteMs);
      const linked = recent.current && /^(?:then|also|next)\s/i.test(body) && !hasConnector;
      // In an established single-agent stream, start two keys earlier on a
      // plausible "then". Exclude common introductions to "the" and charge
      // this to the smaller background budget. The cut is still provisional.
      const probe = linked && latest.current.targets.length === 1 && starts.length < backgroundLimit &&
        /^then(?: +\S+){4,} th$/i.test(body) && !/\b(?:of|for|in|on|to|with|by|at|about|and|or) th$/i.test(body);
      // The joint classifier chooses its own boundary from complete words.
      const boundary = route.kind === "consult" ? null : actionBoundary(body, true) ?? (probe ? body.length - 3 : null);
      const split = boundary !== null || route.nextStart !== null;
      const candidate = split ? body.slice(0, boundary ?? body.length).trimEnd() : "";
      // If the model deferred on a partial verb, recheck once when the
      // word is confirmed instead of waiting for another background sample.
      const partial = boundary !== null && actionBoundary(body, false) === null;
      if (split && blocksContinuousSplit(draft, leading + candidate, boundary !== null && !partial)) return;
      const boundaryKey = split ? (partial ? "partial:" : "full:") + leading + candidate : "";
      const freshBoundary = split && lastBoundary.current !== boundaryKey;

      // Pace background sampling, reserving room for pauses and clear cuts.
      // All checks, including retries, share the same sliding minute budget.
      const budgetAt = starts.length >= maxChecksPerMinute ? starts[0] + minuteMs : now;
      const previous = starts.at(-1) ?? 0;
      // At high typing speeds, a blind check can still be in flight when
      // the first real boundary arrives. Give the user time to reach it.
      // A stream of linked requests already has a natural cue for the
      // next cut. Sampling halfway through every short follow-up competes
      // with the check at that cue. Keep a fallback for long passages.
      const sampleState = typeof sampling.current === "object" && !hasDraftPrefix(draft, sampling.current.end)
        ? "sampled" : sampling.current;
      const sampled = sampleState !== "initial";
      const group = latest.current.targets.length > 1;
      const extra = linked ? 3 * checkIntervalMs : sampled || (gap < 100 && !hasConnector) ? checkIntervalMs : 0;
      const movingPrefix = body.replace(/\S+$/, "").trimEnd().replace(/\s+(?:then|also|and)$/i, "");
      const rejected = stage.reconsider?.snapshot === draft ? stage.reconsider.rejected : undefined;
      const forecast = allowPrediction && !leading && !split && !rejected;
      const provisional = !leading && !split && stage.provisional && draft.startsWith(stage.provisional.snapshot)
        ? stage.provisional : undefined;
      // When the real words already satisfy the ordinary split guards, the
      // compact verdict can use this break without waiting for another hint.
      const readyToConfirm = provisional && typeof sampleState === "object" &&
        sameTurns(provisional, latest.current.targets) &&
        stillReady(draft, sampleState.end, draft, "model", latest.current.mixed, true);
      const sampleAt = group || forecast || provisional
        ? wordSampleAt(body, firstEditAt.current, starts, sampleState, forecast && !readyToConfirm)
        : Math.max(previous + checkIntervalMs, firstEditAt.current + checkIntervalMs + extra);
      const sample = starts.length < backgroundLimit && Math.max(now, sampleAt) - lastEditAt.current < 200 &&
        ((!sampled && !group && !forecast) || /\s$/.test(body)) && !/\s(?:t|th|the|then)$/i.test(body) &&
        (!forecast || sampled || body.trim().split(/\s+/u, 3).length === 3) &&
        /\s\S/.test(movingPrefix.trim()) && !blocksContinuousSplit(movingPrefix, movingPrefix);
      const deadline = Math.max(budgetAt, previous + minIntervalMs,
        wholeTail ? lastEditAt.current + quietMs : rejected ? settledAt : freshBoundary ? now : sample ? Math.min(sampleAt, settledAt) : settledAt);
      const timer = setTimeout(() => {
        if (!armed.current || document.hidden || !editor.current?.canSendPrefix(draft)) return;
        if (wholeTail) {
          if (tailReviewed.current || !recent.current || starts.length >= backgroundLimit ||
              latest.current.value !== draft || latest.current.mixed) return;
          tailReviewed.current = true;
        }
        // While typing, show the model the word under the caret for context
        // without ever offering that partial word as a cut. Recheck the
        // complete draft once after a pause even if nothing else is typed.
        const moving = route.nextStart === null && Date.now() < settledAt && !sentenceEnd.test(draft);
        // Keep a trailing connector with the word being written. Otherwise
        // the model can attach "then" to the end of the previous request.
        const prefix = split ? candidate : moving && route.kind !== "consult" && !forecast ? movingPrefix : body.trimEnd();
        // On a deferred cut or a turn ending during review, the same
        // proposal can have a second independent thought behind it now.
        // Include that evidence once. Never cross a recipient boundary.
        const single = latest.current.targets.length === 1 && route.nextStart === null;
        const fullSuffix = body.slice(prefix.length, prefix.length + contextLimit);
        // A group sample at a word break already contains the full draft.
        // A trailing space alone is not extra context for a second check.
        const completeGroup = (group || allowPrediction) && !split && prefix === body.trimEnd();
        // Prioritize one cut when typing outruns a forecast or a whole
        // sampling interval was missed. After a pause, still offer a hint
        // but let the model focus on the first unanswered request.
        const pastEnd = typeof sampleState === "object" && !!body.slice(sampleState.end.length).trim();
        const checkSplit = forecast && sampled &&
          (!moving || pastEnd || now - previous >= 2 * predictionIntervalMs);
        const suffix = route.kind === "consult" || completeGroup ? "" :
          split && !freshBoundary && single ? fullSuffix : lookahead(body, prefix.length);
        firstEditAt.current = null;
        checkStarts.current = [...starts, Date.now()];
        lastBoundary.current = boundaryKey;
        sampling.current = "sampled";
        lastChecked.current = !moving || split || completeGroup ? draft : "";
        if (provisional && sameTurns(provisional, latest.current.targets)) {
          const pending = previewContinuation({ ...provisional, snapshot: draft }, latest.current, lastRecipient, 0);
          if (pending?.phase === "pending" && pending.modelSplit) {
            lastChecked.current = draft;
            setStage({ ...pending, verification: provisional });
            return;
          }
        }
        setStage({
          phase: "checking", snapshot: draft, agent: route.kind === "route" ? route.agentHandle : null, leading, candidate: prefix,
          wholeTail, predict: !wholeTail && forecast && (!checkSplit || !moving) && !suffix && draft.trimEnd() === prefix,
          checkSplit: !!rejected || checkSplit, rejected,
          routing: route.kind === "consult" ? bindRouting(route, latest.current.targets, topics.current) : undefined,
          suffix, canExpand: single && freshBoundary && suffix.length < fullSuffix.length,
        });
      }, deadline - now);
      return () => clearTimeout(timer);
    }

    if (stage.phase === "checking") {
      const abort = stage.early?.abort ?? new AbortController();
      const { snapshot, candidate: prefix, suffix, leading, agent, routing } = stage;
      const timeout = setTimeout(() => {
        abort.abort();
        setStage({ phase: "held", message: "Draft check timed out." });
      }, 10500);
      const quietUntil = lastEditAt.current + quietMs;
      const checkedRunId = stage.early?.runId ?? latest.current.runId;
      const prior = groupCheck.current;
      const prepared = prior?.agent === agent && prior.runId === checkedRunId && prior.candidate === prefix && !suffix &&
        (!routing || prior.routing && prior.routing.recent === routing.recent &&
          sameProposal(prior.routing.proposal, { ...routing.proposal, nextStart: null }) &&
          prior.routing.turns.every((t, i) => t.handle === routing.turns[i]?.handle && t.runId === routing.turns[i].runId))
        ? prior.result : null;
      // Speculation is single-use. In particular a short cut that omitted a
      // qualifier must never be reused after the next address is confirmed.
      if (prepared) groupCheck.current = null;
      // Include the roster even when the first specialist is already known.
      // Its identity stays fixed. An explicit address or a local split only
      // authorizes the ordinary single request check.
      const { route, targets } = latest.current;
      const proposal = !prepared && !suffix && agent && route.kind === "route" &&
        route.source === "intent" && route.nextStart === null && snapshot.trimEnd() === leading + prefix
        ? resolveContinuousTypingRoute(snapshot, targets, lastRecipient, "batch") : null;
      const group = routing ?? (proposal?.kind === "consult" ? bindRouting(proposal, targets, topics.current) : undefined);
      const predict = allowPrediction && stage.predict && !prepared &&
        (group ? group.proposal.nextStart === null : targets.length === 1);
      const joint = !stage.wholeTail && group?.proposal.nextStart === null && !suffix;
      const request = stage.early?.result ?? prepared ?? checkDraft({
        projectId, credentialId, prefix, suffix,
        predict: predict || undefined,
        multiRequest: joint && !stage.checkSplit || undefined,
        candidates: group?.proposal.candidates, defaultCandidate: group?.proposal.defaultCandidate,
        wholeRequest: group ? !!stage.wholeTail || group.proposal.nextStart !== null : !suffix && route.kind === "route" &&
          route.nextStart !== null && route.end === leading.length + prefix.length || undefined,
        recent: agent ? priorRequest(agent) : routing?.recent,
        signal: abort.signal,
      });
      void request.then(reply => {
        if (abort.signal.aborted) return;
        if (reply.decision === "unavailable" && reply.reason === "proxy_unavailable" &&
            latest.current.value !== snapshot && !retriedCheck.current) {
          // A slow check timed out while the user was still typing. Allow one
          // check of the newer draft. Never retry a message delivery here.
          retriedCheck.current = true;
          setStage(idle);
          return;
        }
        retriedCheck.current = false;
        if (stage.rejected && reply.decision === "send" && reply.prefix === stage.rejected) {
          setStage(idle);
          return;
        }
        const hint = predict && latest.current.predict && "prediction" in reply ? reply.prediction : undefined;
        // A joint check can defer the last thought while looking for a split.
        // After an acknowledged prefix and a real pause, ask once whether
        // the unchanged remainder is one complete request. Never retry a send.
        if (reply.decision === "wait" && !hint && joint && !prepared && !stage.rejected &&
            !group.proposal.requiresSplit && !leading && recent.current &&
            !tailReviewed.current && !openQualifier.test(prefix) && latest.current.value === snapshot) {
          setStage({ phase: "idle", reviewTail: snapshot });
          return;
        }
        if (stage.wholeTail && (latest.current.value !== snapshot ||
            (reply.decision === "send" && reply.prefix !== prefix))) {
          setStage(idle);
          return;
        }
        if (reply.decision === "wait" && hint) {
          const end = snapshot.trimEnd() + hint.insert;
          if (hint.intent === "request") sampling.current = { end };
          const offer = remainingRequests(group, undefined, snapshot, "", hint, targets);
          if (offer && matchPrediction(offer, latest.current)) {
            setStage({ phase: "idle", offer });
            return;
          }
          // A forecast may arrive after the user has typed the whole ending
          // and moved on. Confirm against those real words, never the hint.
          const recipient = group ? hint.recipient : 0;
          const live = latest.current;
          if (offer && hint.intent === "request" && recipient !== undefined && targets[recipient] &&
              (!agent || targets[recipient].handle === agent) && live.value.startsWith(snapshot) &&
              live.value.startsWith(end) && /\s/u.test(live.value.charAt(end.length)) &&
              sameTurns(offer, live.targets) && typedFrom.current !== null) {
            setStage({ phase: "idle", provisional: {
              ...offer, snapshot: end, prediction: undefined, segments: [{ prefix: end, intent: "request", recipient }],
            } });
            return;
          }
        }
        // A known recipient can still have two independent questions. Only a
        // cut inside the checked candidate can use the model's split rules.
        // A suffix or words typed after the check cannot authorize a split.
        const modelSplit = reply.decision === "send" && prefix.startsWith(reply.prefix) &&
          /^\s+\S+\s+\S+\s+\S+/u.test(prefix.slice(reply.prefix.length));
        // The user can reach the next question before this response. Retain
        // only an exact request. Revisions and unseen words cannot authorize
        // delivery. The next sample must check the actual continuation.
        const provisional = (handle: string): Stage => {
          const live = latest.current;
          if (reply.decision !== "send" || reply.intent !== "request" || leading || suffix ||
              prepared || stage.early || snapshot.includes("@") || !live.value.startsWith(snapshot) ||
              live.value.length <= snapshot.length || !prefix.startsWith(reply.prefix) ||
              !/\s/u.test(live.value.charAt(reply.prefix.length)) ||
              (group ? group.proposal.nextStart !== null : targets.length !== 1)) return idle;
          const recipient = group ? reply.recipient : 0;
          if (recipient === undefined || targets[recipient]?.handle !== handle) return idle;
          const cut: Continuation = {
            snapshot, segments: [{ prefix: reply.prefix, recipient, intent: "request" }],
            turns: group?.turns ?? [{ handle, runId: checkedRunId }],
            candidates: group?.proposal.candidates ?? [], defaultCandidate: group?.proposal.defaultCandidate,
          };
          if (!sameTurns(cut, live.targets)) return idle;
          sampling.current = { end: reply.prefix };
          return { phase: "idle", provisional: cut };
        };
        if (reply.decision === "unavailable") {
          setStage({ phase: "held", message: unavailable[reply.reason ?? ""] ?? "Draft check unavailable." });
        } else if (routing && agent === null) {
          const live = latest.current;
          const index = reply.decision === "send" ? reply.recipient : undefined;
          const chosen = index !== undefined && Number.isInteger(index) ? routing.turns[index] : undefined;
          const target = live.targets.find(t => t.handle === chosen?.handle);
          const selected = reply.decision === "send" ? reply.prefix : "";
          const checked = target && reply.decision === "send" && routingForTurn(routing, target, reply.intent);
          const earlierCut = !!selected && selected.length < prefix.length && /\s$/u.test(snapshot);
          const qualified = live.value.startsWith(snapshot) && sameProposal(routing.proposal, live.route, earlierCut);
          const accepted = qualified && chosen && checked &&
            acceptRoutingCut(checked, chosen.handle, prefix, selected, live.targets, lastRecipient);
          const split = accepted && accepted.split ? "model" : routing.proposal.nextStart !== null ? "local" : null;
          if (reply.decision === "send" && chosen && accepted && stillReady(live.value, leading + selected, snapshot, split, live.mixed, true)) {
            const next = accepted.split && reply.intent === "request"
              ? remainingRequests(accepted, reply.additional, snapshot, leading + selected, hint, targets)
              : undefined;
            setStage({ phase: "pending", agent: chosen.handle, intent: reply.intent, prefix: leading + selected, snapshot, quietUntil, routing: accepted, next, wholeTail: stage.wholeTail });
          } else {
            if (checked && selected === prefix && live.value.length > snapshot.length &&
                live.value.startsWith(snapshot) && sameProposal(routing.proposal, live.route, true)) {
              sampling.current = { end: snapshot.trimEnd() };
            }
            if (qualified && (reply.decision === "clarify" ||
                (routing.proposal.requiresSplit && reply.decision === "send" && !accepted))) setClarify(true);
            if (prepared && reply.decision === "wait") {
              lastBoundary.current = "";
              lastChecked.current = "";
            }
            if (qualified && chosen && !checked) {
              setStage({ phase: "held", message: target?.disabledReason ?? "The agent’s turn changed. Review before resuming." });
            } else setStage(chosen && checked ? provisional(chosen.handle) : idle);
          }
        } else if (agent === null) {
          setStage(idle);
        } else if (group && (reply.decision === "clarify" || (reply.decision === "send" &&
            reply.recipient !== undefined && group.turns[reply.recipient]?.handle !== agent))) {
          setStage(latest.current.value === snapshot
            ? { phase: "held", message: "Recipient unclear. Review before resuming." } : idle);
        } else if (reply.decision === "send" && reply.intent === "revision" && checkedRunId !== latest.current.runId) {
          setStage({ phase: "held", message: "The agent’s turn changed. Review before resuming." });
        } else if (reply.decision === "send" && /^ th$/i.test(suffix) && reply.prefix !== prefix) {
          setStage(idle);
        } else if (reply.decision === "send" && canDeliver({ ...latest.current, modelSplit }, agent, leading + reply.prefix, snapshot)) {
          const next = modelSplit && reply.intent === "request"
            ? remainingRequests(group, reply.additional, snapshot, leading + reply.prefix, hint, targets) : undefined;
          setStage({ phase: "pending", agent, intent: reply.intent, prefix: leading + reply.prefix, snapshot, quietUntil, modelSplit, next, wholeTail: stage.wholeTail });
        } else if (reply.decision === "send" && (
          actionBoundary(snapshot, true) === leading.length + reply.prefix.length ||
          (/^ th$/i.test(suffix) && reply.prefix === prefix &&
            actionBoundary(latest.current.value, true) === leading.length + reply.prefix.length)
        )) {
          // A fast model can finish before the user finishes the verb. Keep
          // the approval private until the editor confirms the boundary.
          setStage({ phase: "confirming", agent, intent: reply.intent, prefix: leading + reply.prefix, snapshot });
        } else {
          if (reply.decision === "send" && reply.prefix === prefix && (predict || latest.current.targets.length > 1) &&
              latest.current.value.startsWith(snapshot) && latest.current.value.length > snapshot.length &&
              snapshot.trimEnd() === leading + prefix) {
            // A known specialist's approval can expire just like a joint
            // decision. Recheck the new words without reusing the approval.
            sampling.current = { end: snapshot.trimEnd() };
          } else if (prepared) {
            // One fresh check against the resolved boundary. Do not retry
            // confirmed refusals indefinitely or include the other draft.
            lastBoundary.current = "";
            lastChecked.current = "";
          } else if (reply.decision === "wait" && (stage.early || stage.canExpand)) {
            // A dependent follow-up or abbreviated lookahead can be
            // rechecked once with the newly available context.
            lastChecked.current = "";
          }
          setStage(provisional(agent));
        }
      }).catch(() => {
        if (!abort.signal.aborted) setStage({ phase: "held", message: "Draft check failed." });
      });
      return () => { clearTimeout(timeout); abort.abort(); };
    }

    if (stage.phase === "confirming") {
      const { agent, prefix, snapshot } = stage;
      if (canDeliver(latest.current, agent, prefix, snapshot)) {
        setStage({ phase: "pending", agent, intent: stage.intent, prefix, snapshot, quietUntil: 0 });
      } else if (actionBoundary(latest.current.value, true) !== prefix.length ||
                 actionBoundary(latest.current.value, false) !== null) {
        setStage(idle);
      }
      return;
    }

    if (stage.phase !== "pending" || stage.verification || deferDelivery) return;
    const { prefix, snapshot, agent, quietUntil } = stage;
    // The classification time counts toward the pause. Even a slow response
    // must leave a visible opportunity to cancel after the highlight appears.
    const continued = !!snapshot.slice(prefix.length).trim();
    const sendAt = Math.max(previewStarted.current + reviewMs, continued ? 0 : quietUntil);
    const timer = setTimeout(async () => {
      const current = latest.current;
      if (!armed.current || current.scope !== scope || current.disabledReason || current.unresolved ||
          document.hidden || current.runId !== previewRunId || !canDeliver(current, agent, prefix, snapshot) ||
          !editor.current?.canSendPrefix(prefix)) {
        hold();
        return;
      }
      const abort = new AbortController();
      delivery.current = abort;
      setStage({ phase: "sending", prefix, agent, runId: current.runId, startedAt: Date.now() });
      pauseAfterDelivery.current = false;
      // The ordinary submit path can wait on runtime provisioning and has
      // no cancellation API. Stop waiting without replaying it or letting a
      // late response clear a newer draft.
      const timeout = setTimeout(() => abort.abort(), 15000);
      const receipt = await Promise.race([
        deliver(current, agent, prefix, stage.intent, abort.signal).catch(() => uncertain),
        new Promise<string>(resolve => abort.signal.addEventListener("abort", () => resolve(uncertain), { once: true })),
      ]);
      clearTimeout(timeout);
      if (delivery.current !== abort) return;
      delivery.current = null;
      lastChecked.current = "";
      lastBoundary.current = "";
      const error = typeof receipt === "string" ? receipt : null;
      // A regular send can start our next turn before its event reaches
      // Studio. Only its receipt may bind the remaining draft to that turn.
      if (!current.runId) {
        draftRun.current = receipt && typeof receipt === "object" && "runId" in receipt ? { handle: agent, id: receipt.runId } : null;
      }
      setLastRecipient(error ? null : agent);
      // A connector between two named requests belongs to neither message.
      // Consume it only if the editor still has the original recipient boundary.
      const { route } = current;
      const consume = route.kind === "route" && route.nextStart !== null && prefix.length === route.end &&
        latest.current.value.startsWith(current.value)
        ? current.value.slice(0, route.nextStart)
        : stage.next && latest.current.value.startsWith(snapshot) ? snapshot.slice(0, -stage.next.snapshot.length) : prefix;
      if (error || !editor.current?.consumePrefix(consume)) {
        discardEarly();
        armed.current = false;
        setStage({ phase: "held", message: error ?? "Sent. Draft changed during delivery. Review before resuming." });
      } else if (pauseAfterDelivery.current) {
        discardEarly();
        setStage({ phase: "held", cancelled: continuousTypingIntent(latest.current.value) === "cancel" });
      } else {
        const body = route.kind === "route" ? prefix.slice(route.start) : prefix;
        const queuedId = receipt && typeof receipt === "object" && "clientMessageId" in receipt ? receipt.clientMessageId : null;
        recentQueue.current = queuedId ? {
          id: queuedId,
          previous: topics.current.find(t => t.handle === agent && t.runId && t.runId === current.runId),
        } : null;
        if (current.targets.length > 1) {
          // A tail typed during review or delivery is already in motion.
          // Pace its next word break from the last check, not the receipt.
          // An empty editor resets the sampling window in the layout effect.
          sampling.current = "sampled";
          topics.current = rememberTopic(topics.current, agent, body, typeof receipt === "object" ? receipt : null);
          window.clearTimeout(topicTimer.current);
          topicTimer.current = window.setTimeout(clearTopics, topicLifetimeMs);
        }
        // One confirmed request is enough to resolve an immediate follow-up.
        // Do not resend a growing transcript on every boundary.
        recentRun.current = receipt && typeof receipt === "object" && "runId" in receipt ? receipt.runId : null;
        recent.current = body.length <= contextLimit ? body : "";
        tailReviewed.current = false;
        clearCorrection();
        if (body.length <= contextLimit) {
          correction.current = { body, expires: Date.now() + correctionMs, timer: window.setTimeout(clearCorrection, correctionMs) };
        }
        // A newly started run is eligible only by its exact receipt. A
        // different run, or a stale view of an idle lane, needs a new check.
        let next = stage.next;
        if (next && snapshot.startsWith(consume) && snapshot.slice(consume.length).trimStart() === next.snapshot &&
            latest.current.value.startsWith(snapshot)) {
          const runId = recentRun.current;
          const { turns, segments } = next;
          if (runId) {
            next = { ...next, turns: turns.map(turn => turn.handle === agent ? { ...turn, runId } : turn) };
          } else if (!current.runId) {
            // A bare success cannot prove this lane is still idle.
            const reuse = segments.findIndex(item => turns[item.recipient]?.handle === agent);
            if (reuse === 0) next = undefined;
            else if (reuse > 0) next = { ...next, segments: segments.slice(0, reuse), prediction: undefined };
            else if (next.prediction && turns[next.prediction.recipient ?? 0]?.handle === agent) {
              next = { ...next, prediction: { insert: next.prediction.insert } };
            }
          }
        } else next = undefined;
        setStage({ phase: "sent", prefix, consumed: consume, next });
      }
    }, sendAt - Date.now());
    return () => clearTimeout(timer);
  }, [active, cancelling, clearCorrection, clearTopics, composing, credentialId, deferDelivery, discardEarly, draft, editor, eligible, hold, lastRecipient, manualDraft, allowPrediction, previewRunId, priorRequest, projectId, scope, stage]);

  // Invalidate a preview when a run ends. An in-flight check only classifies
  // text and can finish normally before previewing it in the same idle chat.
  // Never retarget a correction to another active run.
  const previousRun = useRef(runId);
  const previousQueued = useRef(queued);
  useLayoutEffect(() => {
    // Keep a draft bound even during the debounce and while the preceding
    // steer awaits receipt. A run can disappear briefly between two jobs.
    const bound = draftRun.current;
    const matchesReceipt = target?.acknowledgedTurn ||
      (!!bound && bound.handle === target?.handle && bound.id === runId);
    if (!active || !value.trim() || stage.phase === "held" || (stage.phase === "sending" && !stage.runId)) {
      draftRun.current = null;
    } else if (armed.current && target && runId) {
      if (!matchesReceipt && bound?.handle === target.handle && bound.id !== runId) hold();
      draftRun.current = { handle: target.handle, id: runId };
    }
    if (selectedTurn && selectedTurn.runId !== target?.runId) {
      const checked = target && stage.phase === "pending" && stage.routing &&
        routingForTurn(stage.routing, target, stage.intent);
      if (checked && stage.phase === "pending") setStage({ ...stage, routing: checked });
      else hold();
    } else if (!selectedTurn && previousRun.current !== runId && "snapshot" in stage &&
        target?.handle === stage.agent && (!matchesReceipt || ("intent" in stage && stage.intent === "revision"))) {
      if (runId || previousQueued.current) hold();
      else if (stage.phase === "pending") {
        lastChecked.current = "";
        setStage(idle);
      }
    }
    previousRun.current = runId;
    previousQueued.current = queued;
  }, [active, hold, queued, runId, selectedTurn, stage, target, value]);

  // Only an explicit click may stop a delivered job. A local cancellation
  // never interrupts unrelated work or suggests it can undo prior effects.
  const stoppable = stage.phase === "held" && stage.cancelled && cancelling && !options.disabledReason &&
    !value.includes("@") && targets.find(t => t.handle === lastRecipient && t.runId && t.stop);
  const control: ContinuousTypingControl = {
    enabled: active,
    recipient: targets.length > 1 && "agent" in stage ? stage.agent : null,
    disabledReason: current.disabledReason,
    phase: stage.phase === "confirming" ? "checking" : stage.phase,
    prefix: stage.phase !== "confirming" && "prefix" in stage ? stage.prefix : null,
    resumeBlocked: cancelling || !!options.manualContext,
    message: stage.phase === "held" && cancelling && !stage.message
      ? (lastRecipient ? "Paused. Earlier messages were sent. Edit or clear this draft before resuming." : "Paused. Edit or clear this draft before resuming.")
      : stage.phase === "held" ? stage.message
      : clarify && (route.kind === "hold" || route.kind === "consult")
        ? `Which agent should take this? Try ${targets.slice(0, 2).map(t => "@" + t.handle).join(" or ")}.` : null,
    stop: stoppable && stoppable.stop ? {
      handle: stoppable.handle,
      onStop: () => {
        void stoppable.stop?.();
        editor.current?.focus();
      },
    } : undefined,
    onCorrectLast: active && lastRecipient && !value && !disabledReason && !composing && stage.phase !== "sending"
      ? () => {
          if (latest.current.value || latest.current.scope !== scope || delivery.current) return;
          armed.current = false;
          lastChecked.current = "";
          setStage(idle);
          editor.current?.acceptGhostSuggestion((targets.length > 1 ? "@" + lastRecipient + " " : "") + "No, I meant ");
        }
      : undefined,
    onToggle: () => {
      if (delivery.current) return;
      setLastRecipient(null);
      if (active) {
        setEnabledScope(null);
        armed.current = false;
      } else if (!disabledReason) {
        setEnabledScope(scope);
        setStage(value.trim() ? { phase: "held" } : idle);
        lastChecked.current = "";
        editor.current?.focus();
      }
    },
    onToggleHold: () => {
      if (options.manualContext) return;
      if (stage.phase !== "held") return hold();
      if (cancelling) return editor.current?.focus();
      lastChecked.current = "";
      lastEditAt.current = Date.now();
      firstEditAt.current = lastEditAt.current;
      typingGap.current = 0;
      armed.current = true;
      setStage(idle);
      editor.current?.focus();
    },
  };
  return {
    control,
    prediction: prediction?.remainder ? prediction : null,
    dismissPrediction,
    sending: stage.phase === "sending",
    hold,
    // A canceled request must not describe the active job. A successful
    // manual steer now belongs to the exact turn that acknowledged it.
    resolveQueuedMessage: (id: string, runId: string | null) => {
      const last = recentQueue.current?.id === id ? recentQueue.current : null;
      const topic = topics.current.find(t => t.clientMessageId === id);
      if (topic) {
        const previous = last?.previous;
        const replacement = runId ? { ...topic, clientMessageId: undefined, runId }
          : previous && previous.expires > Date.now() ? previous : null;
        topics.current = topics.current.flatMap(t => t !== topic ? [t] : replacement ? [replacement] : []);
      }
      if (!last) return;
      recentQueue.current = null;
      recentRun.current = runId;
      if (!runId) {
        recent.current = "";
        clearCorrection();
      }
    },
    onTyping: () => {
      typedFrom.current = value;
      if (!active || options.manualContext || stage.phase === "held") return;
      armed.current = true;
      const now = Date.now();
      const elapsed = now - lastEditAt.current;
      if (elapsed > 500) typingGap.current = 0;
      // Studio can report both keydown and input for one physical key.
      else if (elapsed >= 20) typingGap.current = typingGap.current ? typingGap.current * 0.7 + elapsed * 0.3 : elapsed;
      lastEditAt.current = now;
      firstEditAt.current ??= now;
    },
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
    beforeManualSubmit: (fromComposer = true, manualTargets?: string[]) => {
      if (delivery.current) return false;
      if (!active) return true;
      // Enter commits the whole draft. The submit flow must pin one enabled
      // recipient before it may queue, steer or dispatch an unnamed group send.
      const routeOne = fromComposer && targets.length > 1 && !!value.trim() &&
        !draftReason && !options.manualContext && !/[@＠﹫]/u.test(value) &&
        !!manualTargets?.length && manualTargets.every(handle => targets.some(t => t.handle === handle));
      if (!routeOne) {
        const manualRoute = draftReason && fromComposer && targets.length > 1 && value.length <= 2000
          ? resolveContinuousTypingRoute(value, targets) : route;
        const mismatch = manualTargets && (manualTargets.length !== 1 ||
          manualTargets[0] !== (manualRoute.kind === "route" ? manualRoute.agentHandle : targets[0]?.handle));
        if (fromComposer && value.trim() && (mismatch || (targets.length > 1 &&
            (manualRoute.kind !== "route" || manualRoute.source !== "mention" || manualRoute.nextStart !== null)))) {
          armed.current = false;
          setStage({ phase: "held", manual: true, message: "Name one @agent to send this draft." });
          editor.current?.focus();
          return false;
        }
      }
      setLastRecipient(null);
      clearTopics();
      armed.current = false;
      lastChecked.current = value;
      // Keep any surviving text on hold instead of dispatching it twice.
      // Clearing the submitted text re-arms Auto for the next draft.
      setStage(value.trim() ? { phase: "held", manual: true } : idle);
      return routeOne ? "routeOne" as const : true;
    },
  };
}
