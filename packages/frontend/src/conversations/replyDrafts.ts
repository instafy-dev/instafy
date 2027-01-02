import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePrefersReducedMotion } from "../components/OctoMark";
import type { ControllerEventPayload } from "../services/runtimeController/runs";
import type { ChatMessage } from "../screens/studio/types";
import { getControllerConversationNoticeKind, readChatRunStopNotice } from "../screens/studio/components/controllerConversationNotice";
import { draftCodeStart, isPendingDraftMarker } from "../screens/studio/components/chatMessageDialect";
import { getMessageType } from "../screens/studio/components/chatMessageMetadata";

/**
 * The assistant's reply while the model writes it: the `run.reply_draft` events on
 * /events. Nothing here is stored or sent anywhere. A draft shows in its
 * turn's row, in its reply's place ({@link placeReplyDrafts}), and the reply
 * the job persists replaces it there, in the same render that adds it, so the
 * text stays where it is.
 */
export const REPLY_DRAFT_EVENT_KIND = "run.reply_draft";
export const REPLY_DRAFT_ID_PREFIX = "reply-draft:";

export type ReplyDraft = {
  /** The controller's id of the conversation. */
  conversationId: string;
  jobId: string;
  runId: string | null;
  canceled?: boolean;
  attempt: number;
  segment: number;
  seq: number;
  text: string;
  /** A transient activity label. Never part of the assistant answer. */
  progressNote?: string;
  /** When this segment's first draft arrived: the draft's place in the transcript. */
  startedAt: number;
  /** When the latest draft arrived. */
  updatedAt: number;
};

/** Grace for missing/inactive run snapshots; an explicit terminal event clears drafts immediately. */
export const REPLY_DRAFT_RUN_ENDED_GRACE_MS = 30_000;
/** A job's drafts are forgotten this long after its last one. */
const REPLY_DRAFT_RETENTION_MS = 10 * 60_000;
/** Message types a persisted reply can have: the completion's message, or its failure. */
const REPLY_MESSAGE_TYPES = new Set(["", "message", "text", "assistant_message", "error"]);

const drafts = new Map<string, ReplyDraft>();
const endedRuns = new Set<string>();
const listeners = new Set<() => void>();
const EMPTY: readonly ReplyDraft[] = Object.freeze([]);
let snapshots = new Map<string, readonly ReplyDraft[]>();

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The draft a `run.reply_draft` event carries, or null for anything malformed. */
export function parseReplyDraftEvent(event: ControllerEventPayload, now = Date.now()): ReplyDraft | null {
  if (event.kind !== REPLY_DRAFT_EVENT_KIND) return null;
  const data = event.data ?? null;
  if (!data) return null;
  const conversationId = readString(event.conversation_id) ?? readString(data.conversationId);
  const jobId = readString(data.jobId) ?? readString(event.job_id);
  const attempt = readCount(data.attempt ?? 0);
  const segment = readCount(data.segment);
  const seq = readCount(data.seq);
  if (!conversationId || !jobId || attempt === null || segment === null || seq === null || typeof data.text !== "string" || data.text.length > 128 * 1024) {
    return null;
  }
  const note = data.text === "" ? readString(data.progressNote) : null;
  const progressNote = note && Array.from(note).length <= 160 && !/[\r\n\u2028\u2029]/.test(note) ? note : null;
  return {
    conversationId,
    jobId,
    runId: readString(data.runId) ?? readString(event.run_id),
    attempt,
    segment,
    seq,
    text: data.text,
    ...(progressNote ? { progressNote } : {}),
    startedAt: now,
    updatedAt: now,
  };
}

function notify() {
  snapshots = new Map();
  for (const listener of listeners) listener();
}

/**
 * Keeps the latest draft of each job. One sent before the latest, which a
 * reconnect or another controller node can deliver late, changes nothing.
 */
export function applyReplyDraft(draft: ReplyDraft): void {
  if (draft.runId && endedRuns.has(draft.runId)) return;
  const current = drafts.get(draft.jobId);
  if (current?.canceled) return;
  if (current && (draft.attempt < current.attempt || (draft.attempt === current.attempt && draft.seq <= current.seq))) return;
  const startedAt = current && current.attempt === draft.attempt && current.segment === draft.segment ? current.startedAt : draft.startedAt;
  drafts.set(draft.jobId, { ...draft, startedAt });
  for (const [jobId, entry] of drafts) {
    if (draft.updatedAt - entry.updatedAt > REPLY_DRAFT_RETENTION_MS) drafts.delete(jobId);
  }
  while (drafts.size > 128) drafts.delete(drafts.keys().next().value!);
  notify();
}

export function applyReplyDraftEvent(event: ControllerEventPayload): void {
  const draft = parseReplyDraftEvent(event);
  if (draft) applyReplyDraft(draft);
}

/** Discard speculative text at the same account/project boundary as run state. */
export function clearReplyDrafts(): void {
  drafts.clear();
  endedRuns.clear();
  notify();
}

/** Terminal controller state always wins over late or reordered draft delivery. */
export function endReplyDraftRun(runId: string, status?: string): void {
  endedRuns.add(runId);
  // A cancellation can arrive before its notice. Keep the last preview in
  // the same bounded, account-scoped store until we know who stopped it.
  for (const [jobId, draft] of drafts) {
    if (draft.runId !== runId) continue;
    if (status === "canceled") drafts.set(jobId, { ...draft, canceled: true });
    else drafts.delete(jobId);
  }
  // A bounded set suffices for live transport reordering; durable messages also
  // suppress any draft they replace, including after hydration.
  if (endedRuns.size > 1024) endedRuns.delete(endedRuns.values().next().value!);
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The latest draft of each job in a conversation, oldest first. */
export function conversationReplyDrafts(conversationId: string | null): readonly ReplyDraft[] {
  return conversationSnapshots(conversationId).filter((draft) => !draft.canceled);
}

function conversationSnapshots(conversationId: string | null): readonly ReplyDraft[] {
  if (!conversationId) return EMPTY;
  const cached = snapshots.get(conversationId);
  if (cached) return cached;
  const list = [...drafts.values()]
    .filter((draft) => draft.conversationId === conversationId)
    .sort((a, b) => a.startedAt - b.startedAt);
  const snapshot = list.length > 0 ? list : EMPTY;
  snapshots.set(conversationId, snapshot);
  return snapshot;
}

/**
 * Whether the transcript already has the job's durable reply or error. The
 * thread/status row alone does not mean the reply has arrived.
 */
function transcriptCoversDraft(messages: readonly ChatMessage[], draft: ReplyDraft): boolean {
  return messages.some((message) => {
    if (message.role !== "assistant" || isReplyDraftMessage(message)) return false;
    const metadata = message.metadata ?? {};
    const matchesJob = (readString(metadata.jobId) ?? readString(metadata.job_id)) === draft.jobId;
    const matchesRun =
      draft.runId !== null && (readString(metadata.runId) ?? readString(metadata.run_id)) === draft.runId;
    if (!matchesJob && !matchesRun) return false;
    const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
    return REPLY_MESSAGE_TYPES.has(messageType);
  });
}

/**
 * The drafts to show: those with text, of an active run or a recent draft
 * whose run snapshot is missing/inactive, not covered by a durable reply.
 */
export function selectVisibleReplyDrafts(
  conversationDraftList: readonly ReplyDraft[],
  messages: readonly ChatMessage[],
  activeRunIds: ReadonlySet<string>,
  now: number,
): ReplyDraft[] {
  return conversationDraftList.filter((draft) => {
    if (draft.text.trim().length === 0) return false;
    const runActive = draft.runId !== null && activeRunIds.has(draft.runId);
    if (!runActive && now - draft.updatedAt >= REPLY_DRAFT_RUN_ENDED_GRACE_MS) return false;
    return !transcriptCoversDraft(messages, draft);
  });
}

/** A draft as the transcript row it becomes: an assistant message of the draft's job and run. */
export function replyDraftChatMessage(draft: ReplyDraft): ChatMessage {
  return {
    id: REPLY_DRAFT_ID_PREFIX + draft.jobId,
    role: "assistant",
    content: draft.text,
    timestamp: draft.startedAt,
    messageType: null,
    metadata: {
      source: "agent",
      replyDraft: true,
      jobId: draft.jobId,
      ...(draft.runId ? { runId: draft.runId } : {}),
    },
  };
}

export function isReplyDraftMessage(message: ChatMessage): boolean {
  return message.metadata?.replyDraft === true;
}

/** Metadata on a turn's row (`agent_job_thread`): the reply its model is writing. */
export const TURN_REPLY_DRAFT_METADATA_KEY = "turnReplyDraft";

/** The reply a turn's row carries while its model writes it ({@link placeReplyDrafts}). */
export function readTurnReplyDraft(metadata: Record<string, unknown> | null | undefined): string | null {
  const text = metadata?.[TURN_REPLY_DRAFT_METADATA_KEY];
  return typeof text === "string" && text.trim().length > 0 ? text : null;
}

/**
 * The transcript with each draft in its turn: a turn that shows a row (its
 * activity line) carries the draft in that row, in the place its reply takes,
 * so the turn stays one Octo row and the reply lands where its draft grew. A
 * retry that has shown nothing yet is shown by the row of the turn it tries
 * again ("Trying again…"), so its draft grows there; so does a hand-back's,
 * in the row of the browser turn it went on from. A draft whose turn has no
 * row yet is a row of its own, after the transcript.
 */
export function placeReplyDrafts(messages: ChatMessage[], drafts: readonly ChatMessage[]): ChatMessage[] {
  if (drafts.length === 0) return messages;
  const turnRowByJobId = new Map<string, number>();
  const retryRowByRunId = new Map<string, number>();
  messages.forEach((message, index) => {
    if ((getMessageType(message) ?? "").trim().toLowerCase() !== "agent_job_thread") return;
    const jobId = readString(message.metadata?.jobId);
    if (jobId) turnRowByJobId.set(jobId, index);
    // A browser turn's row whose hand-back has shown nothing yet knows that
    // turn by its run alone; once it shows something, the row's job is its.
    const handBackRunId = message.metadata?.handBackPending === true ? readString(message.metadata?.handBackRunId) : null;
    if (handBackRunId) retryRowByRunId.set(handBackRunId, index);
    if (message.metadata?.autoRetryPending !== true) return;
    const retryJobId = readString(message.metadata?.autoRetryJobId);
    const retryRunId = readString(message.metadata?.autoRetryRunId);
    if (retryJobId && !turnRowByJobId.has(retryJobId)) turnRowByJobId.set(retryJobId, index);
    if (retryRunId) retryRowByRunId.set(retryRunId, index);
  });
  const placed = [...messages];
  const ownRows: ChatMessage[] = [];
  for (const draft of drafts) {
    const jobId = readString(draft.metadata?.jobId);
    const runId = readString(draft.metadata?.runId);
    const index = (jobId === null ? undefined : turnRowByJobId.get(jobId)) ??
      (runId === null ? undefined : retryRowByRunId.get(runId));
    if (index === undefined) {
      ownRows.push(draft);
      continue;
    }
    const row = placed[index]!;
    placed[index] = { ...row, metadata: { ...(row.metadata ?? {}), [TURN_REPLY_DRAFT_METADATA_KEY]: draft.content } };
  }
  return ownRows.length > 0 ? [...placed, ...ownRows] : placed;
}

// Ordinary batches finish within the agent’s 200 ms cadence. Only give
// multi-screen bursts extra time, with a fixed deadline for each snapshot.
const LARGE_REPLY_STEPS = 12;
const DRAFT_STEP_MS = 32;
type DraftBurst = { length: number; deadline: number };
type DisplayedDraft = ReplyDraft & { due?: DraftBurst; latest?: DraftBurst };

// One snapshot can contain several screens of text. Pace only the live
// transcript, leaving the full draft available to Stop. A newly opened chat
// starts with everything already received so its scroll position is stable.
function useDisplayedDrafts(conversationId: string | null, drafts: ReplyDraft[]) {
  const previous = useRef<{ conversationId: string | null; drafts: DisplayedDraft[] }>({ conversationId, drafts });
  const reducedMotion = usePrefersReducedMotion(drafts.length > 0);
  const [tick, setTick] = useState(0);
  const shown = useMemo(() => {
    void tick;
    const last = previous.current;
    if (reducedMotion || last.conversationId !== conversationId) return drafts;
    const now = Date.now();
    return drafts.map((draft): DisplayedDraft => {
      const prior = last.drafts.find((entry) => entry.jobId === draft.jobId);
      const before = prior?.text ?? "";
      const remaining = draft.text.length - before.length;
      if (remaining <= 16 || !draft.text.startsWith(before)) return draft;
      // Finish the earlier text on time without flushing a new burst on its deadline.
      // A list can fill several screens with very few characters.
      const large = remaining >= 1024 || draft.text.slice(before.length).split("\n", LARGE_REPLY_STEPS).length === LARGE_REPLY_STEPS;
      // Spread multi-page updates over more frames instead of flashing a
      // paragraph per tick. The saved reply still takes over immediately.
      const steps = large ? Math.min(48, Math.max(LARGE_REPLY_STEPS, Math.ceil(remaining / 160))) : 5;
      const latest = prior?.latest && prior.seq === draft.seq && prior.attempt === draft.attempt
        ? prior.latest
        : { length: draft.text.length, deadline: draft.updatedAt + DRAFT_STEP_MS * steps };
      const due = prior?.due ?? latest;
      const step = ({ length, deadline }: DraftBurst) =>
        Math.ceil((length - before.length) / Math.max(1, Math.ceil((deadline - now) / DRAFT_STEP_MS)));
      // Never split the first visible batch back down to an empty code fence.
      const target = before.length + Math.max(8, step(due), step(latest), before ? 0 : draftCodeStart(draft.text));
      if (target >= draft.text.length) return draft;
      // Leave URLs whole and skip spaces inside Markdown link labels.
      const boundary = draft.text.slice(target).search(draft.text.includes("://") ? /\s/u : /[\s。！？]/u);
      if (boundary < 0) return draft;
      let end = target + boundary + 1;
      const link = draft.text.slice(end).match(/^[^\][\n]*\]\(\S+/u);
      if (link) end += link[0].length;
      return end < draft.text.length ? { ...draft, text: draft.text.slice(0, end), latest, due: end >= due.length ? latest : due } : draft;
    });
  }, [conversationId, drafts, reducedMotion, tick]);

  useLayoutEffect(() => {
    previous.current = { conversationId, drafts: shown };
    if (shown.every((draft, index) => draft === drafts[index])) return;
    const timer = setTimeout(() => setTick((value) => value + 1), DRAFT_STEP_MS);
    return () => clearTimeout(timer);
  }, [conversationId, drafts, shown]);
  return useMemo(() => shown.map(replyDraftChatMessage), [shown]);
}

/**
 * The conversation's reply drafts, for {@link placeReplyDrafts}. A draft whose
 * run is missing/inactive gets a short grace period for snapshot ordering.
 * `draftingRunActive` stays true while a run that drafted is active, also once
 * its reply landed, so the typing row does not come back under that reply.
 */
export function useReplyDraftMessages(
  conversationControllerId: string | null,
  messages: readonly ChatMessage[],
  activeRunIds: ReadonlySet<string>,
  waitingForHistory = false,
): {
  messages: ChatMessage[];
  draftingRunActive: boolean;
  progressByRun?: ReadonlyMap<string, string>;
  stoppedReplies?: ReadonlyMap<string, ReplyDraft[]>;
} {
  // Keep incoming snapshots in the store. Opening the transcript with the
  // first page also skips animating through the text received while waiting.
  const visibleId = waitingForHistory ? null : conversationControllerId;
  const list = useSyncExternalStore(
    subscribe,
    () => conversationSnapshots(visibleId),
    () => EMPTY,
  );
  // Index the notices once per transcript, across all streaming updates.
  const hasDrafts = list.length > 0;
  const stopsByJob = useMemo(() => {
    const stops = new Map<string, { id: string; runIds: string[] }>();
    if (!hasDrafts) return stops;
    for (const message of messages) {
      if (getControllerConversationNoticeKind(message) !== "run_cancellation") continue;
      const notice = readChatRunStopNotice(message);
      if (!notice.requested) continue;
      for (const job of notice.jobIds) stops.set(job, { id: message.id, runIds: notice.runIds });
    }
    return stops;
  }, [hasDrafts, messages]);
  // Bumped when a draft's grace period runs out, so the selection runs again.
  const [expiryTick, setExpiryTick] = useState(0);
  const { view, nextExpiry } = useMemo(() => {
    // The tick only asks for another selection. The time is read at each one, not at mount:
    // a transcript that changes long after a run ended (a jump to older history) must not
    // bring that run's draft back.
    void expiryTick;
    // Only the controller's human Stop may show a partial answer. A takeover,
    // a later attempt and a persisted reply must never inherit these words.
    const stoppedReplies = new Map<string, ReplyDraft[]>();
    const live = list.filter((draft) => {
      const stop = stopsByJob.get(draft.jobId);
      if (!stop || !draft.runId || !stop.runIds.includes(draft.runId)) {
        // Keep the typing row until the first block has words. Stop still gets the original text.
        return !draft.canceled && !isPendingDraftMarker(draft.text);
      }
      if (draft.text.trim() && !transcriptCoversDraft(messages, draft)) {
        stoppedReplies.set(stop.id, [...(stoppedReplies.get(stop.id) ?? []), draft]);
      }
      return false;
    });
    const progressByRun = new Map<string, string>();
    for (const draft of live) {
      if (draft.progressNote && draft.runId && activeRunIds.has(draft.runId) && !transcriptCoversDraft(messages, draft)) {
        progressByRun.set(draft.runId, draft.progressNote);
      }
    }
    const visible = selectVisibleReplyDrafts(live, messages, activeRunIds, Date.now());
    // A draft shown only for the grace period needs one more look when it runs out.
    let earliest: number | null = null;
    for (const draft of visible) {
      if (draft.runId !== null && activeRunIds.has(draft.runId)) continue;
      const expiry = draft.updatedAt + REPLY_DRAFT_RUN_ENDED_GRACE_MS;
      earliest = earliest === null ? expiry : Math.min(earliest, expiry);
    }
    return {
      view: {
        messages: visible,
        progressByRun: progressByRun.size ? progressByRun : undefined,
        stoppedReplies: stoppedReplies.size ? stoppedReplies : undefined,
        draftingRunActive: visible.length > 0 || live.some((draft) =>
          draft.text.trim().length > 0 && draft.runId !== null && activeRunIds.has(draft.runId)),
      },
      nextExpiry: earliest,
    };
  }, [activeRunIds, expiryTick, list, messages, stopsByJob]);
  useEffect(() => {
    if (nextExpiry === null) return;
    const timeoutId = window.setTimeout(
      () => setExpiryTick((tick) => tick + 1),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => window.clearTimeout(timeoutId);
  }, [nextExpiry]);
  return { ...view, messages: useDisplayedDrafts(visibleId, view.messages) };
}
