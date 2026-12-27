import { shouldSuppressAgentEvaluationRunPresence } from "../../../conversations/groupParticipation";
import {
  earlierTurnWaitingLine,
  firstOwnTurnNotStarted,
  nextWaitingTurn,
  waitsForEarlierTurn,
} from "../../../conversations/messageTurns";
import {
  newestTurnEngineStartingLine,
  newestWaitingTurnEngine,
  readControllerStampedTurnEngine,
  resolveRetryingStatusPresentation,
  type TurnEngineViewer,
} from "../../../conversations/runFailurePresentation";
import { isRunActivelyProgressing } from "../../../conversations/runLiveness";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import type { ChatMessage } from "../types";
import type { RunRecord } from "../../../types";
import { extractRunIdFromMetadata } from "./chatAssistantIdentity";
import {
  extractAgentJobId,
  newestTurnMessages,
  readPendingHandBack,
  readRowStop,
  readTurnJobIds,
  runMatchesThreadJobId,
} from "./chatMessagePresentation";
import {
  isCompactionStatusText,
  resolveAssistantStatusHeadline,
} from "./assistantStatusHeuristics";
import { getMessageType } from "./chatMessageMetadata";
import { THINKING_LINE } from "./turnActivity";
import { isAutomaticRetryPending } from "./automaticRetryFold";
import { browserRequestFromMessage, browserRequestKey } from "./browserRequest";
import { routedBrowserWaitingKeys } from "./routedBrowserFold";
import {
  coerceThreadMessages,
  isFinalAgentOutcomeMessage,
  resolveThreadRunStatusFromMessages,
} from "./threadPreviewHelpers";

export type TypingIndicatorPhase = "typing" | "finalizing" | "thinking" | "waiting" | "compacting";
export type TypingIndicatorState = { phase: TypingIndicatorPhase; label: string | null };

export const COMPACTION_STATUS_LABEL = "Re-organizing my thoughts";

/**
 * Keep queued and approval-blocked lanes distinct from actual execution. What
 * the queued ones wait for (`waits`, resolveTypingTurnLines) follows their
 * count. A start of the space's machine (`starting`, the waiting copy) takes
 * the count's place, unless those lines speak for every queued turn: then none
 * of them waits for that machine.
 */
export function resolveMultiAgentTypingStatus(
  agents: readonly { displayName: string; status: RunRecord["status"] }[],
  { waits = [], starting = null }: {
    waits?: readonly { displayName: string; line: string; turns: number }[];
    starting?: { label: string; ariaLabel: string } | null;
  } = {},
): { phase: TypingIndicatorPhase; label: string; ariaLabel: string } {
  const working = agents.filter(agent => agent.status === "in_progress");
  const queued = agents.filter(agent => agent.status === "queued");
  const approval = agents.filter(agent => agent.status === "awaiting_approval");
  const lines = waits.map(wait => wait.line);
  const ariaLines = waits.map(wait => `${wait.displayName}: ${wait.line}`);
  const spokenFor = waits.reduce((turns, wait) => turns + wait.turns, 0);
  if (starting && (waits.length === 0 || spokenFor < queued.length)) {
    return {
      phase: "waiting",
      label: [starting.label, ...lines].join(" · "),
      // Its own spoken words name every agent, those with a line too.
      ariaLabel: waits.length === 0 ? starting.ariaLabel : [starting.label, ...ariaLines].join("; "),
    };
  }
  const groups = ([[working, "working"], [queued, "queued"], [approval, "waiting for approval"]] as const)
    .filter(([entries]) => entries.length);
  return {
    phase: working.length ? "thinking" : "waiting",
    label: [...groups.map(([entries, label]) => `${entries.length} ${label}`), ...lines].join(" · "),
    ariaLabel: [
      ...groups.map(([entries, label]) =>
        `${entries.map(agent => agent.displayName).join(", ")} ${entries.length === 1 ? "is" : "are"} ${label}`),
      ...ariaLines,
    ].join("; "),
  };
}

/** What one of the chat's turns says in the typing row before its first step. */
export type TypingTurnLine = {
  /** The turn's run; null until the page has it, while its prompt says what runs the turn. */
  run: RunRecord | null;
  line: string;
  /** How many of the chat's queued turns the line speaks for: this one, and the others that wait as it does. */
  turns: number;
  /** While the turn waits for a computer: the turn engine whose note goes under the row, and the turn's person. */
  waitingEngine: ReturnType<typeof newestWaitingTurnEngine>;
};

/**
 * What the chat's turns say in the typing row before their first step: the
 * earlier turn one waits for, whatever its AI (docs/Local-Engine-Turns.md
 * 11.22), or, for a turn a turn engine runs, its wait for a computer and its
 * start there (5.3, 5.7), worded for whoever views it. A turn no machine has
 * taken yet has no row of its own, so nothing else says what it waits for.
 *
 * With one agent it is the chat's newest turn. While that one waits for turns
 * its agent hasn't started either, it is the first of those: what that one
 * waits for holds up both. With several, the row counts every turn
 * (resolveMultiAgentTypingStatus) and at most two queued ones add their line.
 * A turn at work is only counted: its start, on one computer, would seem to
 * speak for every agent.
 * - A turn that waits for a computer, by its own run's stamp. Each names its
 *   own person's computer, so one of them is worded: the viewer's own first,
 *   which they can do something for, then the newest.
 * - The next turn to start behind an earlier one, unless a turn is queued for
 *   any other reason, which this line would seem to give as well.
 */
export function resolveTypingTurnLines({ activeRuns, conversationMessages, runs, runtimes, severalAgents, viewer }: {
  /** The turns the row speaks for ({@link countsInTypingRow}), newest first. */
  activeRuns: readonly RunRecord[];
  conversationMessages: readonly ChatMessage[];
  /** Every run the page has, which tells whether an earlier turn has ended. */
  runs: Readonly<Record<string, RunRecord>> | null | undefined;
  runtimes: readonly ControllerRuntimeStatusEntry[];
  /** The row speaks for more than one agent (resolveTypingAgentLanes). */
  severalAgents: boolean;
  viewer: TurnEngineViewer;
}): TypingTurnLine[] {
  const waitingEngineOf = (run: RunRecord | null) => newestWaitingTurnEngine({ conversationMessages, run, viewer });
  const linesOf = (run: RunRecord | null, turns = 1): TypingTurnLine[] => {
    const earlierTurn = earlierTurnWaitingLine(run, runs);
    if (earlierTurn) {
      // Whatever runs it, it needs no computer until that turn has ended.
      return [{ run, line: earlierTurn, turns, waitingEngine: null }];
    }
    const line = newestTurnEngineStartingLine({ conversationMessages, run, viewer, runtimes });
    return line ? [{ run, line, turns, waitingEngine: waitingEngineOf(run) }] : [];
  };
  if (!severalAgents) {
    const newest = activeRuns[0] ?? null;
    return linesOf(firstOwnTurnNotStarted(newest, runs) ?? newest);
  }
  // The newest first. A message queues its turns at one moment, so between
  // those their ids decide: a refresh, which can list them in another order,
  // never changes which one is worded.
  const queuedAtMs = (run: RunRecord) => Date.parse(run.createdAt ?? "") || 0;
  const queued = activeRuns
    .filter((run) => run.status === "queued")
    .sort((left, right) => queuedAtMs(right) - queuedAtMs(left) || left.id.localeCompare(right.id));
  const behind = queued.filter((run) => waitsForEarlierTurn(run, runs));
  const forComputer = queued.filter((run) => !behind.includes(run) && waitingEngineOf(run) !== null);
  const own = forComputer.find((run) => waitingEngineOf(run)?.owner?.isViewer);
  const next = forComputer.length + behind.length === queued.length ? nextWaitingTurn(behind) : null;
  return [
    ...(forComputer.length > 0 ? linesOf(own ?? forComputer[0]!, forComputer.length) : []),
    ...(next ? linesOf(next, behind.length) : []),
  ];
}

/**
 * What the typing row says for one agent, from the send until the turn's own
 * line takes over at its first step: one word however long that takes,
 * "Thinking…", or "Starting…" while the space's machine has to start first.
 * The model reasoning or drafting, or the runtime retrying its request, is the
 * turn still on that word. A setup names its work, unless the turn needs
 * approval, a context rewrite or a workspace. `waiting` is the waiting copy
 * (`resolveAgentWaitingActivityCopy`): that word, or the runtime-busy notice.
 */
export function resolveSingleAgentTypingStatus(input: {
  state: TypingIndicatorState | null;
  runStatus: RunRecord["status"] | null;
  agentName: string;
  waiting: { label: string; ariaLabel: string };
  progressLabel?: string | null;
}): { label: string; ariaLabel: string } {
  const { state, waiting } = input;
  if (input.runStatus === "awaiting_approval" && state?.label) {
    return { label: state.label, ariaLabel: `${input.agentName} status: ${state.label}` };
  }
  if (state?.phase === "compacting") {
    return { label: COMPACTION_STATUS_LABEL, ariaLabel: `${input.agentName} is reorganizing context` };
  }
  if (input.progressLabel && waiting.label === THINKING_LINE) {
    return { label: input.progressLabel, ariaLabel: `${input.agentName} status: ${input.progressLabel}` };
  }
  return { label: waiting.label, ariaLabel: waiting.ariaLabel };
}

export function resolveTypingIndicatorState(
  messages: ChatMessage[],
  fallback: TypingIndicatorState | null = null,
  activeRun?: RunRecord | null,
): TypingIndicatorState {
  // A queued lane has not started producing progress. In particular, a
  // completed sibling's last status must not replace its waiting state.
  if (activeRun?.status === "queued" || activeRun?.status === "awaiting_approval") {
    return fallback ?? { phase: "waiting", label: null };
  }
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  const startIndex = lastUserIndex;

  for (let index = messages.length - 1; index > startIndex; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") {
      continue;
    }
    if (activeRun) {
      const runId = extractRunIdFromMetadata(message.metadata);
      const jobId = extractAgentJobId(message);
      const activeJobId = activeRun.metadata?.jobId ?? activeRun.metadata?.job_id;
      // Exact execution identity, never an agent handle (handles are reused).
      if (runId && runId !== activeRun.id) continue;
      if (jobId && activeJobId && jobId !== activeJobId) continue;
      if (!runId && (!jobId || jobId !== activeJobId)) continue;
    }
    // A reply ends its turn: any reasoning title before it is history, not
    // what the agent is doing now, even while the run record catches up.
    if (isFinalAgentOutcomeMessage(message)) {
      break;
    }
    const type = getMessageType(message);
    if (type !== "reasoning" && type !== "status") {
      continue;
    }
    // Only the headline goes in the one-line status row. A reasoning summary
    // body stays behind "Agent thinking" instead of leaking in here.
    const normalized = resolveAssistantStatusHeadline(message.content);
    if (!normalized) {
      continue;
    }
    // A retry reads as calm progress, as in the job-thread preview. The raw
    // cause (a 429 while Codex waits, say) stays on the stored message.
    const retryingPresentation = resolveRetryingStatusPresentation({
      metadata: message.metadata,
      content: normalized,
    });
    if (retryingPresentation) {
      return { phase: "thinking", label: retryingPresentation.displayText };
    }
    if (isCompactionStatusText(normalized)) {
      return { phase: "compacting", label: COMPACTION_STATUS_LABEL };
    }
    const lowered = normalized.toLowerCase();
    if (lowered === "completed") {
      continue;
    }

    const phase = lowered.includes("response summary")
      ? "finalizing"
      : lowered.includes("drafting response")
        ? "typing"
        : "thinking";

    // Octo's notes and reasoning titles are free text the model writes after
    // reading pages, so they never become the row's words (docs/Chat-Activity.md):
    // the row says what phase the run is in ("Thinking…") and the notes stay in
    // the turn's Details.
    return { phase, label: null };
  }

  if (fallback) {
    return fallback;
  }
  return { phase: "typing", label: null };
}

function readJobThreadMessages(message: ChatMessage): ChatMessage[] {
  const metadata = message.metadata;
  return coerceThreadMessages(
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)["threadMessages"]
      : null,
  );
}

function isJobThreadRow(message: ChatMessage): boolean {
  return (getMessageType(message) ?? "").trim().toLowerCase() === "agent_job_thread";
}

/** Where a turn's row stands: its newest turn's run, as the row shows it (newestTurnMessages). */
function readJobThreadRunPhase(row: ChatMessage, threadMessages: ChatMessage[]) {
  return resolveThreadRunStatusFromMessages(newestTurnMessages(threadMessages, readTurnJobIds(row))).phase;
}

/**
 * The runs the typing row speaks for: as isAssistantTyping does, they leave
 * out a silent skill-mode evaluation until it says something. Counted here,
 * such a run kept a reply from covering its own turn.
 */
function resolveTypingRuns(activeRuns: readonly RunRecord[], messages: readonly ChatMessage[]): RunRecord[] {
  return activeRuns.filter(
    (run) => !shouldSuppressAgentEvaluationRunPresence({ runId: run.id, runMetadata: run.metadata, messages }),
  );
}

/**
 * Whether the typing row counts one of its chat's turns: any that is live
 * (runLiveness), and one that waits for its person's computer, however long
 * that takes. A plan's limit or a computer that is off can hold such a turn for
 * hours, nothing gives it up (docs/Local-Engine-Turns.md 11.7), and it has no
 * row of its own to say so. Never a silent evaluation, until it speaks.
 */
export function countsInTypingRow(
  run: RunRecord,
  { messages, runs, nowMs = Date.now() }: {
    messages: readonly ChatMessage[];
    /** Every run the page has, which tells whether an earlier turn has ended. */
    runs: Readonly<Record<string, RunRecord>> | null | undefined;
    nowMs?: number;
  },
): boolean {
  if (shouldSuppressAgentEvaluationRunPresence({ runId: run.id, runMetadata: run.metadata, messages })) {
    return false;
  }
  const waitsForComputer = run.status === "queued" && readControllerStampedTurnEngine(run.metadata) !== null;
  return waitsForComputer || isRunActivelyProgressing(run, nowMs, runs);
}

/**
 * Whether the typing row speaks for a turn that only it still counts
 * ({@link countsInTypingRow}): one queued for over five minutes that waits for
 * a computer or for an earlier turn, or waited for that turn until under five
 * minutes ago (runLiveness, docs/Local-Engine-Turns.md 11.22). `rowRuns` are
 * the row's, and `liveRuns` the chat's that count for everything that waits
 * for a running reply. The row shows for such a turn with nothing else of the
 * chat running, and holds up none of that.
 */
export function hasTypingRowOnlyTurn(rowRuns: readonly RunRecord[], liveRuns: readonly RunRecord[]): boolean {
  return rowRuns.some((run) => !liveRuns.includes(run));
}

/**
 * A card the routing step posted for a message Octo sent straight to the
 * browser (`browserRequest.routed`). Its job runs no model turn: the card is
 * all that turn says (routedBrowserFold.ts).
 */
function isRoutedBrowserCard(message: ChatMessage): boolean {
  return message.role === "assistant" && browserRequestFromMessage(message)?.routed === true;
}

/**
 * The job and run ids of the turn that is over, when the newest row is its
 * end: a job thread that already holds its reply, a plain reply (a turn with
 * no tool use posts no thread), a routed card, the whole of its routing
 * turn, or a Stop, with every turn it ended. Null for anything else.
 */
function resolveTurnOutcomeIds(latestDisplayedMessage: ChatMessage): string[] | null {
  const stop = readRowStop(latestDisplayedMessage);
  if (stop) {
    return [...stop.jobIds, ...stop.runIds];
  }
  if (isJobThreadRow(latestDisplayedMessage)) {
    const threadMessages = readJobThreadMessages(latestDisplayedMessage);
    if (threadMessages.length === 0 || readJobThreadRunPhase(latestDisplayedMessage, threadMessages) !== "completed") {
      return null;
    }
  } else if (!isFinalAgentOutcomeMessage(latestDisplayedMessage) && !isRoutedBrowserCard(latestDisplayedMessage)) {
    return null;
  }
  const ids = [
    extractAgentJobId(latestDisplayedMessage),
    extractRunIdFromMetadata(latestDisplayedMessage.metadata),
  ].filter((id): id is string => Boolean(id));
  return ids.length > 0 ? ids : null;
}

function outcomeNamesRun(outcomeIds: readonly string[], run: RunRecord): boolean {
  return outcomeIds.some((id) => runMatchesThreadJobId(run, id));
}

/**
 * Whether a turn's row with no last word shows one of the turns the typing row
 * speaks for, or there is none to tell by yet. Its turn may be over without a
 * word ("Status unavailable"), or have run for so long that the chat no longer
 * counts it (runLiveness), and then says nothing of theirs.
 */
function rowShowsTypingRun(row: ChatMessage, threadMessages: ChatMessage[], typingRuns: readonly RunRecord[]): boolean {
  // A thread's row is always the chat's last. The turn of the chat itself may
  // have its row above it, and would get a second line under the thread's.
  if (typingRuns.length === 0 || typeof row.metadata?.threadLocalId === "string") {
    return true;
  }
  const ids = [
    extractAgentJobId(row),
    ...newestTurnMessages(threadMessages, readTurnJobIds(row)).map((message) => extractRunIdFromMetadata(message.metadata)),
  ].filter((id): id is string => Boolean(id));
  return typingRuns.some((run) => outcomeNamesRun(ids, run));
}

/**
 * Whether the newest row is a routed card that stands for its browser turn:
 * Studio sent the person's words on by itself, and that turn, or the
 * building turn it handed them to, has shown nothing yet (the fold's waiting
 * cards, routedBrowserFold.ts).
 */
function isRoutedCardStandingIn(card: ChatMessage, messages: readonly ChatMessage[]): boolean {
  // Read only while the typing row shows, so a turn of the chat is on its way.
  return isRoutedBrowserCard(card) && routedBrowserWaitingKeys(messages, true).has(browserRequestKey(card));
}

/**
 * How the newest transcript row covers the assistant typing row.
 *
 * - `live`: the row is a job thread still running. It shows the run's state
 *   itself (rail and caption), so a typing row under it would say it twice.
 *   So is a failed turn Instafy is trying again by itself whose retry has
 *   shown nothing yet: it reads "Trying again…". So is a browser turn whose
 *   hand-back has shown nothing yet: that hand-back's turn is the same row's
 *   (routedBrowserFold.ts), never a "Starting…" under it. So is a routed card whose
 *   browser turn is on its way: it is that turn's one line, "Thinking…", until
 *   the turn shows something, or until the building turn it handed the
 *   message to does (routedBrowserFold.ts), and covers the typing row as that
 *   turn's own row then does, whatever else runs; a "Starting…" under it was
 *   a second Octo for the same turn. A turn that was stopped, or went quiet
 *   without a last word, runs no more: what goes on beside it, or what Retry
 *   started, has only the typing row to say so.
 * - `answered`: the row is the turn's reply (inside its job thread, a plain
 *   reply when the turn used no tools, or a routed card) or its Stop, and
 *   every run still marked active is that turn's own run, whose record has not
 *   caught up yet.
 *   A typing row here would say "Thinking…" (or the turn's last reasoning
 *   title) under the finished answer, and then drop out seconds later.
 * - `none`: anything else, including a different run starting after the reply.
 *
 * `activeRuns` may hold silent skill-mode evaluations; they are left out here
 * as isAssistantTyping leaves them out.
 */
export type JobThreadTypingCoverage = "none" | "live" | "answered";

export function resolveJobThreadTypingCoverage(
  latestDisplayedMessage: ChatMessage | null | undefined,
  activeRuns: readonly RunRecord[],
  messages: readonly ChatMessage[],
): JobThreadTypingCoverage {
  if (!latestDisplayedMessage) {
    return "none";
  }
  const typingRuns = resolveTypingRuns(activeRuns, messages);
  if (isJobThreadRow(latestDisplayedMessage) && !readRowStop(latestDisplayedMessage)) {
    if (isAutomaticRetryPending(latestDisplayedMessage) || readPendingHandBack(latestDisplayedMessage)) {
      return "live";
    }
    const threadMessages = readJobThreadMessages(latestDisplayedMessage);
    if (threadMessages.length === 0) {
      return "none";
    }
    if (readJobThreadRunPhase(latestDisplayedMessage, threadMessages) !== "completed") {
      return rowShowsTypingRun(latestDisplayedMessage, threadMessages, typingRuns) ? "live" : "none";
    }
  }
  if (isRoutedCardStandingIn(latestDisplayedMessage, messages)) {
    return "live";
  }
  const outcomeIds = resolveTurnOutcomeIds(latestDisplayedMessage);
  return outcomeIds && typingRuns.length > 0 && typingRuns.every((run) => outcomeNamesRun(outcomeIds, run))
    ? "answered"
    : "none";
}

/**
 * Whether the newest row is the end of a run the typing row speaks for. The
 * typing row's hidden spacer holds the place of a reply still on its way; when
 * the row it is anchored to is that reply already, the spacer only shifts the
 * chat twice (in, then out after twelve seconds) under a finished answer.
 */
export function isTranscriptTailActiveTurnOutcome(
  latestDisplayedMessage: ChatMessage | null | undefined,
  activeRuns: readonly RunRecord[],
  messages: readonly ChatMessage[],
): boolean {
  const outcomeIds = latestDisplayedMessage ? resolveTurnOutcomeIds(latestDisplayedMessage) : null;
  return (
    outcomeIds !== null && resolveTypingRuns(activeRuns, messages).some((run) => outcomeNamesRun(outcomeIds, run))
  );
}

/**
 * Identifies the newest transcript content for the typing row, which drops its
 * placeholder as soon as this changes. A job thread keeps one row id while its
 * reply lands inside it, so the key also names the thread's newest message.
 */
export function resolveTranscriptTailKey(latestDisplayedMessage: ChatMessage | null | undefined): string | null {
  if (!latestDisplayedMessage) {
    return null;
  }
  if (!isJobThreadRow(latestDisplayedMessage)) {
    return latestDisplayedMessage.id;
  }
  const newest = readJobThreadMessages(latestDisplayedMessage).at(-1);
  return newest ? `${latestDisplayedMessage.id}:${newest.id}` : latestDisplayedMessage.id;
}
