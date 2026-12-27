import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { canStoreText, hasDraftPrefix, isPlainEditorState } from "../../../conversations/chatDraft";
import { controllerClient } from "../../../sdk/instafy";
import { generateUUID } from "../../../utils/uuid";
import { resolveContinuousTypingRoute, type ContinuousTypingAgent, type ContinuousTypingRoute } from "./continuousTypingRoute";
import type { ContinuousFollowUp, FollowUpStatus } from "./continuousTypingDelivery";
import { blocksContinuousSplit, continuousTypingIntent, shouldSteerContinuousTyping } from "./continuousTypingIntent";
import { extractExplicitGithubRepoReference } from "./chatGithubImportIntent";
import type { ChatInputHandle } from "./chat-input/ChatInput";
import type { ContinuousTypingControl } from "./ContinuousTypingStatus";

type Options = {
  scope: string;
  projectId: string | null;
  credentialId: string | null;
  controllerId: string | null;
  targets: (ContinuousTypingAgent & { runId: string | null; queued?: boolean; acknowledgedTurn?: boolean; backlog?: boolean; disabledReason?: string | null; stop?: () => void })[];
  disabledReason: string | null;
  value: string;
  editorState: string | null;
  editor: RefObject<ChatInputHandle | null>;
  followUp: (request: ContinuousFollowUp) => Promise<FollowUpStatus>;
  submit: (prefix: string, agentHandle: string, signal: AbortSignal) => Promise<boolean | { runId: string }>;
};

type Live = Options & {
  route: ContinuousTypingRoute;
  runId: string | null;
};

type EarlyCheck = {
  snapshot: string;
  runId: string;
  agent: string;
  candidate: string;
  suffix: string;
  abort: AbortController;
  result: ReturnType<typeof controllerClient.completions.requestComposerDecision>;
};

type Stage =
  | { phase: "idle" | "sent"; prefix?: string }
  | { phase: "held"; message?: string; manual?: boolean; cancelled?: boolean }
  | { phase: "checking"; snapshot: string; agent: string; leading: string; candidate: string; suffix: string; canExpand?: boolean; early?: EarlyCheck }
  | { phase: "confirming"; snapshot: string; agent: string; prefix: string }
  | { phase: "pending"; snapshot: string; agent: string; prefix: string; quietUntil: number }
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
const maxChecksPerMinute = 30;
const backgroundLimit = 20;
const minuteMs = 60_100;
const minIntervalMs = 600;
const quietMs = 1550;
const reviewMs = 400;
const correctionMs = 10_000;
const contextLimit = 400;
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
  if (shouldSteerContinuousTyping(body.slice(match.index))) return null;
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
function stillReady(value: string, prefix: string, snapshot: string, addressedSplit: boolean) {
  if (!hasDraftPrefix(value, prefix) || blocksContinuousSplit(value, prefix, actionBoundary(value, false) === prefix.length)) return false;
  const tail = value.slice(prefix.length).trimStart();
  if (/\s(?:also|and|then)$/i.test(prefix) || openQualifier.test(prefix)) return false;
  if (/^(?:[,;:]|(?:but|except|unless|only|before|actually|wait|instead|don't|do not|without|if|until|on|with|for|in|by|to)\b)/i.test(tail)) return false;
  // An unpunctuated end can still gain a constraint while the model is
  // deciding. Require it to have seen at least the first word of the next
  // thought, or wait for a new snapshot including those edits.
  if (!tail) return value === snapshot;
  if (/^then\s/i.test(tail) && shouldSteerContinuousTyping(tail)) return false;
  const seen = snapshot.slice(prefix.length).trimStart();
  // A speculative "th" might grow into "the", "that", or a qualifier.
  // Never reuse it without seeing the full connector and delimited verb.
  if (/^th$/i.test(seen)) return actionBoundary(value, false) === prefix.length;
  // An early check can see just "then ". Wait for a complete following
  // verb and its delimiter, even if the previous thought was punctuated.
  if (/^then(?:\s+\S*)?$/i.test(seen) && actionBoundary(value, false) !== prefix.length) return false;
  if (sentenceEnd.test(prefix) || addressedSplit) return true;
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
  if (route.kind !== "route" || route.agentHandle !== agent || prefix.length <= route.start ||
      prefix.length > route.end || !value.startsWith(snapshot)) return false;
  const addressedSplit = route.nextStart !== null && route.end === prefix.length &&
    !!snapshot.slice(route.nextStart).trim();
  if (!stillReady(value, prefix, snapshot, addressedSplit)) return false;
  // A shorter model cut cannot borrow a recipient from later words.
  if (route.source !== "intent") return true;
  const alone = resolveContinuousTypingRoute(prefix, current.targets);
  return alone.kind === "route" && alone.agentHandle === agent;
}

async function deliver(options: Live, agentHandle: string, prefix: string, signal: AbortSignal): Promise<string | null | { runId: string }> {
  const { runId, controllerId } = options;
  const backlog = options.targets.find(t => t.handle === agentHandle)?.backlog;
  if (!runId && !backlog) {
    const receipt = await options.submit(prefix, agentHandle, signal);
    return receipt === true ? null : receipt || uncertain;
  }
  if (!controllerId || !agentHandle) return "Wait for the chat to sync.";
  const body = options.route.kind === "route" ? prefix.slice(options.route.start) : prefix;
  const mode = runId && !backlog && shouldSteerContinuousTyping(body) ? "steer" : "queue";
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
    if (status === "accepted") return null;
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
  const firstEditAt = useRef<number | null>(null);
  const lastEditAt = useRef(0);
  const checkStarts = useRef<number[]>([]);
  const lastBoundary = useRef("");
  const retriedCheck = useRef(false);
  const sampled = useRef(false);
  const typingGap = useRef(0);
  const recent = useRef("");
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
  const groupCheck = useRef<Pick<EarlyCheck, "agent" | "candidate" | "abort" | "result"> | null>(null);
  const discardEarly = useCallback(() => {
    early.current?.abort.abort();
    early.current = null;
  }, []);
  const draftReason = active ? manualDraftReason(value, editorState) : null;
  const route = resolveContinuousTypingRoute(active && !draftReason ? value : "", targets, lastRecipient);
  const target = route.kind === "route" ? targets.find(t => t.handle === route.agentHandle) : null;
  const runId = target?.runId ?? null;
  const disabledReason = options.disabledReason || draftReason || target?.disabledReason || null;
  // A queued run with a known identity can overlap a draft check. It
  // cannot receive a steer until Studio has observed that same run start.
  const queued = !!target?.queued;
  const current: Live = {
    ...options, runId, route,
    disabledReason: disabledReason || (queued ? "Waiting for the agent to start…" : null),
  };
  const latest = useRef(current);
  useLayoutEffect(() => { latest.current = current; });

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
      clearCorrection();
    }
    if (stage.phase === "pending") previewStarted.current = Date.now();
  }, [active, clearCorrection, stage]);
  useLayoutEffect(() => {
    if (!value.trim()) recent.current = "";
  }, [value]);
  useLayoutEffect(() => {
    setEnabledScope(null);
    setStage(idle);
    setComposing(false);
    setLastRecipient(null);
    lastBoundary.current = "";
    sampled.current = false;
    typingGap.current = 0;
    lastEditAt.current = 0;
    armed.current = false;
    lastChecked.current = "";
    firstEditAt.current = null;
    retriedCheck.current = false;
    return () => {
      discardEarly();
      clearCorrection();
      delivery.current?.abort();
      delivery.current = null;
    };
  }, [clearCorrection, discardEarly, scope]);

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
      sampled.current = false;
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
    (stage.agent === target?.handle && value.startsWith(stage.snapshot) &&
      (stage.phase !== "pending" || canDeliver(current, stage.agent, stage.prefix, stage.snapshot)));
  const draft = stage.phase === "idle" || stage.phase === "confirming" ? value : null;
  const previewRunId = stage.phase === "pending" ? runId : null;
  const waitingForRun = stage.phase === "pending" && queued;
  const eligible = active && !disabledReason && !composing && !cancelling && snapshotValid && !!target && !!value.trim();

  // A group route is deliberately unresolved through "then @sa…". Use that
  // time to check only the preceding words, never the second recipient's text.
  // This is advisory. Only the normal, fully resolved route can use the result.
  const proposal = active && !disabledReason && !cancelling && !composing && targets.length > 1 &&
    stage.phase !== "held" && stage.phase !== "sending" ? /^(.*?) +then(?: |$)/i.exec(value)?.[1] : null;
  useEffect(() => {
    if (!proposal || !projectId || !credentialId || !armed.current || document.hidden ||
        latest.current.value.trimEnd() !== proposal + " then" || !editor.current?.canSendPrefix(latest.current.value)) return;
    const route = resolveContinuousTypingRoute(proposal, latest.current.targets, lastRecipient);
    if (route.kind !== "route" || route.nextStart !== null) return;
    const candidate = proposal.slice(route.start);
    if (candidate.length < 4 || openQualifier.test(candidate) || blocksContinuousSplit(proposal, proposal)) return;
    const now = Date.now();
    const starts = checkStarts.current.filter(at => now - at < minuteMs);
    if (starts.length >= backgroundLimit || now - (starts.at(-1) ?? 0) < minIntervalMs) return;
    checkStarts.current = [...starts, now];
    const abort = new AbortController();
    const result = controllerClient.completions.requestComposerDecision({
      projectId, credentialId, prefix: candidate, suffix: "", wholeRequest: true,
      recent: route.agentHandle === lastRecipient ? recent.current || undefined : undefined,
      signal: abort.signal,
    }).catch(() => ({ decision: "wait" as const }));
    groupCheck.current = { agent: route.agentHandle, candidate, abort, result };
    return () => {
      abort.abort();
      groupCheck.current = null;
    };
  }, [credentialId, editor, lastRecipient, projectId, proposal, scope]);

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
      const result = controllerClient.completions.requestComposerDecision({
        projectId, credentialId, prefix: candidate, suffix, signal: abort.signal,
      }).catch(() => ({ decision: "wait" as const }));
      early.current = { agent: stage.agent, runId, snapshot: rest, candidate, suffix, abort, result };
    }, deadline - now);
    return () => clearTimeout(timer);
  }, [credentialId, discardEarly, editor, eligible, projectId, queued, runId, stage, target?.handle, targets.length, value]);

  useEffect(() => {
    if (!active || cancelling || stage.phase === "sending" || stage.phase === "held") return;
    if (stage.phase === "sent") {
      // A receipt shouldn't stall a follow-up that is already being typed.
      const timer = setTimeout(() => setStage(idle), latest.current.value.trim() ? 0 : 450);
      return () => clearTimeout(timer);
    }
    if (!eligible || !projectId || !credentialId) {
      discardEarly();
      lastChecked.current = "";
      setStage(idle);
      return;
    }
    if (stage.phase === "idle") {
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
      if (!draft || !armed.current || draft === lastChecked.current || draft.trim().length < 4) return;
      const { route } = latest.current;
      if (route.kind !== "route") return;
      const leading = draft.slice(0, route.start);
      const body = draft.slice(route.start, route.nextStart === null ? undefined : route.end);
      if (body.trim().length < 4) return;
      // In group chats "then" may introduce another @recipient. Wait for
      // the next token so we don't check the same request twice as they type.
      if (latest.current.targets.length > 1 && route.nextStart === null && /\sthen\s*$/i.test(body)) return;
      // Don't spend a check on a lone unfinished qualifier. Earlier requests
      // in the same stream may still have an independent boundary.
      const hasConnector = /[.!?;…]|\s(?:then|also|and)\s/i.test(body);
      if (openQualifier.test(body.trimEnd()) && !hasConnector) return;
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
      const boundary = actionBoundary(body, true) ?? (probe ? body.length - 3 : null);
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
      const extra = linked || latest.current.targets.length > 1 ? 3 * checkIntervalMs : sampled.current || (gap < 100 && !hasConnector) ? checkIntervalMs : 0;
      const movingPrefix = body.replace(/\S+$/, "").trimEnd().replace(/\s+(?:then|also|and)$/i, "");
      const sampleAt = Math.max(previous + checkIntervalMs, firstEditAt.current + checkIntervalMs + extra);
      const sample = starts.length < backgroundLimit && Math.max(now, sampleAt) - lastEditAt.current < 200 &&
        (!sampled.current || /\s$/.test(body)) && !/\s(?:t|th|the|then)$/i.test(body) &&
        /\s\S/.test(movingPrefix.trim()) && !blocksContinuousSplit(movingPrefix, movingPrefix);
      const deadline = Math.max(budgetAt, previous + minIntervalMs,
        freshBoundary ? now : sample ? Math.min(sampleAt, settledAt) : settledAt);
      const timer = setTimeout(() => {
        if (!armed.current || document.hidden || !editor.current?.canSendPrefix(draft)) return;
        // While typing, show the model the word under the caret for context
        // without ever offering that partial word as a cut. Recheck the
        // complete draft once after a pause even if nothing else is typed.
        const moving = route.nextStart === null && Date.now() < settledAt && !sentenceEnd.test(draft);
        // Keep a trailing connector with the word being written. Otherwise
        // the model can attach "then" to the end of the previous request.
        const prefix = split ? candidate : moving ? movingPrefix : body.trimEnd();
        // On a deferred cut or a turn ending during review, the same
        // proposal can have a second independent thought behind it now.
        // Include that evidence once. Never cross a recipient boundary.
        const single = latest.current.targets.length === 1 && route.nextStart === null;
        const fullSuffix = body.slice(prefix.length, prefix.length + contextLimit);
        const suffix = split && !freshBoundary && single ? fullSuffix : lookahead(body, prefix.length);
        firstEditAt.current = null;
        checkStarts.current = [...starts, Date.now()];
        lastBoundary.current = boundaryKey;
        sampled.current = true;
        lastChecked.current = !moving || split ? draft : "";
        setStage({
          phase: "checking", snapshot: draft, agent: route.agentHandle, leading, candidate: prefix,
          suffix, canExpand: single && freshBoundary && suffix.length < fullSuffix.length,
        });
      }, deadline - now);
      return () => clearTimeout(timer);
    }

    if (stage.phase === "checking") {
      const abort = stage.early?.abort ?? new AbortController();
      const { snapshot, candidate: prefix, suffix, leading, agent } = stage;
      const timeout = setTimeout(() => {
        abort.abort();
        setStage({ phase: "held", message: "Draft check timed out. Turn on Auto-send to retry." });
      }, 10500);
      const quietUntil = lastEditAt.current + quietMs;
      // Clearing a delivered line can leave an immediate correction like
      // "no I meant Tokyo" without a referent. Only restore the last
      // acknowledgment for an explicit correction to that same recipient.
      const previous = correction.current;
      const context = recent.current || (previous && previous.expires > Date.now() &&
        shouldSteerContinuousTyping(prefix) ? previous.body : undefined);
      const prior = groupCheck.current;
      const prepared = prior?.agent === agent && prior.candidate === prefix && !suffix ? prior.result : null;
      // Speculation is single-use. In particular a short cut that omitted a
      // qualifier must never be reused after the next address is confirmed.
      if (prepared) groupCheck.current = null;
      const request = stage.early?.result ?? prepared ?? controllerClient.completions.requestComposerDecision({
        projectId, credentialId, prefix, suffix,
        wholeRequest: !suffix && latest.current.route.kind === "route" &&
          latest.current.route.nextStart !== null && latest.current.route.end === leading.length + prefix.length || undefined,
        recent: agent === lastRecipient ? context : undefined,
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
        if (reply.decision === "unavailable") {
          setStage({ phase: "held", message: unavailable[reply.reason ?? ""] ?? "Draft check unavailable. Turn on Auto-send to retry." });
        } else if (reply.decision === "send" && /^ th$/i.test(suffix) && reply.prefix !== prefix) {
          setStage(idle);
        } else if (reply.decision === "send" && canDeliver(latest.current, agent, leading + reply.prefix, snapshot)) {
          setStage({ phase: "pending", agent, prefix: leading + reply.prefix, snapshot, quietUntil });
        } else if (reply.decision === "send" && (
          actionBoundary(snapshot, true) === leading.length + reply.prefix.length ||
          (/^ th$/i.test(suffix) && reply.prefix === prefix &&
            actionBoundary(latest.current.value, true) === leading.length + reply.prefix.length)
        )) {
          // A fast model can finish before the user finishes the verb. Keep
          // the approval private until the editor confirms the boundary.
          setStage({ phase: "confirming", agent, prefix: leading + reply.prefix, snapshot });
        } else {
          // A dependent follow-up may need the now-confirmed context.
          // An abbreviated lookahead gets one more chance only if we can
          // supply additional words from this same single-agent buffer.
          if (prepared) {
            // One fresh check against the resolved boundary. Do not retry
            // confirmed refusals indefinitely or include the other draft.
            lastBoundary.current = "";
            lastChecked.current = "";
          } else if (reply.decision === "wait" && (stage.early || stage.canExpand)) lastChecked.current = "";
          setStage(idle);
        }
      }).catch(() => {
        if (!abort.signal.aborted) setStage({ phase: "held", message: "Draft check failed. Turn on Auto-send to retry." });
      });
      return () => { clearTimeout(timeout); abort.abort(); };
    }

    if (stage.phase === "confirming") {
      const { agent, prefix, snapshot } = stage;
      if (canDeliver(latest.current, agent, prefix, snapshot)) {
        setStage({ phase: "pending", agent, prefix, snapshot, quietUntil: 0 });
      } else if (actionBoundary(latest.current.value, true) !== prefix.length ||
                 actionBoundary(latest.current.value, false) !== null) {
        setStage(idle);
      }
      return;
    }

    if (stage.phase !== "pending" || waitingForRun) return;
    const { prefix, snapshot, agent, quietUntil } = stage;
    // The classification time counts toward the pause. Even a slow response
    // must leave a visible opportunity to cancel after the highlight appears.
    const continued = !!snapshot.slice(prefix.length).trim();
    const sendAt = Math.max(previewStarted.current + reviewMs, continued ? 0 : quietUntil);
    const timer = setTimeout(async () => {
      const current = latest.current;
      if (!armed.current || current.scope !== scope || current.disabledReason ||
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
        deliver(current, agent, prefix, abort.signal).catch(() => uncertain),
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
        draftRun.current = receipt && typeof receipt === "object" ? { handle: agent, id: receipt.runId } : null;
      }
      setLastRecipient(error ? null : agent);
      // A connector between two named requests belongs to neither message.
      // Consume it only if the editor still has the original recipient boundary.
      const { route } = current;
      const consume = route.kind === "route" && route.nextStart !== null && prefix.length === route.end &&
        latest.current.value.startsWith(current.value)
        ? current.value.slice(0, route.nextStart) : prefix;
      if (error || !editor.current?.consumePrefix(consume)) {
        discardEarly();
        armed.current = false;
        setStage({ phase: "held", message: error ?? "Sent. Draft changed during delivery. Review before resuming." });
      } else if (pauseAfterDelivery.current) {
        discardEarly();
        setStage({ phase: "held", cancelled: continuousTypingIntent(latest.current.value) === "cancel" });
      } else {
        const body = route.kind === "route" ? prefix.slice(route.start) : prefix;
        // One confirmed request is enough to resolve an immediate follow-up.
        // Do not resend a growing transcript on every boundary.
        recent.current = body.length <= contextLimit ? body : "";
        clearCorrection();
        if (body.length <= contextLimit) {
          correction.current = { body, expires: Date.now() + correctionMs, timer: window.setTimeout(clearCorrection, correctionMs) };
        }
        setStage({ phase: "sent", prefix });
      }
    }, sendAt - Date.now());
    return () => clearTimeout(timer);
  }, [active, cancelling, clearCorrection, credentialId, discardEarly, draft, editor, eligible, hold, lastRecipient, previewRunId, projectId, scope, stage, waitingForRun]);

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
    if (!matchesReceipt && previousRun.current !== runId && "snapshot" in stage &&
        target?.handle === stage.agent) {
      if (runId || previousQueued.current) hold();
      else if (stage.phase === "pending") {
        lastChecked.current = "";
        setStage(idle);
      }
    }
    previousRun.current = runId;
    previousQueued.current = queued;
  }, [active, hold, queued, runId, stage, target, value]);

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
    message: stage.phase === "held" && stage.cancelled
      ? (lastRecipient ? "Paused. Earlier messages were sent. Edit or clear this draft before resuming." : "Paused. Edit or clear this draft before resuming.")
      : stage.phase === "held" ? stage.message
      : clarify && route.kind === "hold" ? "Who should handle this? Start with one enabled @agent." : null,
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
        setStage(value.trim() ? { phase: "held", message: "Turn on Auto-send to include this draft." } : idle);
        lastChecked.current = "";
        editor.current?.focus();
      }
    },
    onToggleHold: () => {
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
    sending: stage.phase === "sending",
    hold,
    onTyping: () => {
      if (!active || stage.phase === "held") return;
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
      if (active) {
        // The ordinary submit path can broadcast an unaddressed follow-up or
        // use an older sticky mention. Don't silently change recipients on Enter.
        const manualRoute = draftReason && fromComposer && targets.length > 1 && value.length <= 2000
          ? resolveContinuousTypingRoute(value, targets) : route;
        const mismatch = manualTargets && (manualTargets.length !== 1 ||
          manualTargets[0] !== (manualRoute.kind === "route" ? manualRoute.agentHandle : targets[0]?.handle));
        if (fromComposer && value.trim() && (mismatch || (targets.length > 1 &&
            (manualRoute.kind !== "route" || manualRoute.source !== "mention" || manualRoute.nextStart !== null)))) {
          armed.current = false;
          setStage({ phase: "held", manual: true, message: "Start one request with @agent or leave Continuous typing to send manually." });
          editor.current?.focus();
          return false;
        }
        setLastRecipient(null);
        armed.current = false;
        lastChecked.current = value;
        // A manual preflight can finish after more keystrokes have arrived.
        // Keep any surviving text on hold instead of dispatching it twice.
        setStage(value.trim() ? { phase: "held", manual: true } : idle);
      }
      return true;
    },
  };
}
