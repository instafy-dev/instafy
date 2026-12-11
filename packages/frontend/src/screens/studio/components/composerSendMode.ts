import { shouldSuppressAgentEvaluationRunPresence } from "../../../conversations/groupParticipation";
import { waitsForEarlierTurn } from "../../../conversations/messageTurns";
import { readControllerStampedTurnEngine } from "../../../conversations/runFailurePresentation";
import type { RunRecord } from "../../../types";
import { isRecord } from "../../../utils/isRecord";
import type { ChatMessage } from "../types";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";

/**
 * Whether a run takes a steer, words added while it runs. A turn engine's
 * turn, such as a Claude Code turn on its person's computer, takes none
 * (docs/Local-Engine-Turns.md 2.8): the composer sends or queues a message to
 * its agent instead of offering Steer, which would only be refused. Stop still
 * reaches such a turn.
 */
export function runTakesSteering(run: Pick<RunRecord, "metadata">): boolean {
  return readControllerStampedTurnEngine(run.metadata) === null;
}

export function resolveSteerableComposerRuns<T extends Pick<RunRecord, "id" | "metadata">>(
  runs: readonly T[],
  messages: readonly ChatMessage[],
): T[] {
  return runs.filter(
    (run) =>
      !shouldSuppressAgentEvaluationRunPresence({
        runId: run.id,
        runMetadata: run.metadata,
        messages,
      }),
  );
}

/**
 * Whether the composer's Enter steers the running turn or sends. It steers
 * only when every agent the message names is at work: a message that also
 * names an idle agent is sent, so that agent starts now while the busy
 * one's part waits for its turn (docs/Local-Engine-Turns.md 11.22, D61). A
 * steer would hand the whole message to one running turn.
 */
export function resolveComposerPrimaryActionMode({
  isAssistantActive,
  targetAgentHandles,
  activeAgentHandles,
}: {
  isAssistantActive: boolean;
  targetAgentHandles: string[];
  activeAgentHandles: ReadonlySet<string>;
}): "send" | "steer" {
  if (!isAssistantActive || targetAgentHandles.length === 0) {
    return "send";
  }
  if (activeAgentHandles.size === 0) {
    return "steer";
  }
  return targetAgentHandles.every((handle) => activeAgentHandles.has(handle))
    ? "steer"
    : "send";
}

/**
 * Whether a message waits whole in the send queue rather than going out now,
 * while a turn of the chat runs (docs/Local-Engine-Turns.md 11.22, D61). It
 * waits when every agent it names is at work, when the page cannot tell
 * which agents are, and when a message queued before it names one of its
 * agents, which it must not go ahead of. A message that also names an idle
 * agent goes out: that agent starts now, and the controller has each busy
 * agent's part wait for the turns that agent already has.
 */
export function messageWaitsForBusyAgents({
  isAssistantActive,
  targetAgentHandles,
  activeAgentHandles,
  queuedAgentHandles,
}: {
  isAssistantActive: boolean;
  targetAgentHandles: readonly string[];
  activeAgentHandles: ReadonlySet<string>;
  queuedAgentHandles: ReadonlySet<string>;
}): boolean {
  if (!isAssistantActive) {
    return false;
  }
  if (activeAgentHandles.size === 0 || targetAgentHandles.length === 0) {
    return true;
  }
  const busy = targetAgentHandles.filter((handle) => activeAgentHandles.has(handle));
  if (busy.length === 0) {
    return false;
  }
  if (busy.length === targetAgentHandles.length) {
    return true;
  }
  return targetAgentHandles.some((handle) => queuedAgentHandles.has(handle));
}

/**
 * The running turn a steer of the composer's message goes into: the one run
 * of the agents it names that takes steering, or, with no agent of any run
 * known, the one such run. A turn that waits for an earlier one has not
 * started and takes no steer, so while a busy agent's part of a later message
 * waits behind its running turn (docs/Local-Engine-Turns.md 11.22, D61), the
 * running turn is the one steered. Null when none, or several, could be meant.
 */
export function resolveSteerTargetRun<T extends Pick<RunRecord, "status" | "metadata">>({
  steeringRuns,
  targetAgentHandles,
  steerableAgentHandles,
  runs,
}: {
  steeringRuns: readonly T[];
  targetAgentHandles: readonly string[];
  steerableAgentHandles: ReadonlySet<string>;
  runs: Readonly<Record<string, Pick<RunRecord, "status">>> | null | undefined;
}): T | null {
  const matching = steeringRuns.filter((run) => {
    if (waitsForEarlierTurn(run, runs)) {
      return false;
    }
    if (steerableAgentHandles.size === 0) {
      return true;
    }
    const metadata = run.metadata && isRecord(run.metadata) ? run.metadata : null;
    const identity = extractAgentIdentityFromMetadata(metadata);
    return Boolean(identity && targetAgentHandles.includes(identity.handle));
  });
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

export function resolveExpectedSteerJobId(
  run: { id: string; metadata: Record<string, unknown> | null } | null,
  messages: ReadonlyArray<{
    role: "assistant" | "user";
    metadata?: Record<string, unknown> | null;
  }> = [],
): string | null {
  if (!run) {
    return null;
  }

  const normalizeUuid = (candidate: unknown): string | null => {
    if (typeof candidate !== "string") {
      return null;
    }
    const normalized = candidate.trim().toLowerCase();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      normalized,
    )
      ? normalized
      : null;
  };

  const jobIds = new Set<string>();
  for (const candidate of run.metadata
    ? [run.metadata.jobId, run.metadata.job_id, run.metadata.jobID]
    : []) {
    const jobId = normalizeUuid(candidate);
    if (jobId) {
      jobIds.add(jobId);
    }
  }

  // Run snapshots predate agent jobs and do not always carry the job UUID,
  // notably after a workspace reconnect. Conversation-message upserts do:
  // their normalized metadata includes both the authoritative runId and jobId.
  // Accept that fallback only when every message for this exact active run
  // agrees on one job, preserving the controller's exact-job CAS guarantee.
  const runId = run.id.trim();
  if (!runId) {
    return null;
  }
  for (const message of messages) {
    // Human message metadata is client-authored. Only assistant rows can carry
    // the controller-authored run/job linkage used for this exact-job fence.
    if (message.role !== "assistant") {
      continue;
    }
    const metadata = message.metadata;
    if (!metadata) {
      continue;
    }
    // mapControllerMessageToChat injects the controller row's runId at the
    // top level. Nested details are runtime-authored and are not routing
    // authority, so never use them to select a steer target.
    const messageRunIdCandidates = [metadata.runId, metadata.run_id];
    const belongsToRun = messageRunIdCandidates.some(
      (candidate) => typeof candidate === "string" && candidate.trim() === runId,
    );
    if (!belongsToRun) {
      continue;
    }
    const messageJobIdCandidates = [metadata.jobId, metadata.job_id, metadata.jobID];
    for (const candidate of messageJobIdCandidates) {
      const jobId = normalizeUuid(candidate);
      if (jobId) {
        jobIds.add(jobId);
      }
    }
  }
  return jobIds.size === 1 ? Array.from(jobIds)[0] : null;
}

export function requireExpectedJobForSteer(
  candidateMode: "send" | "steer",
  expectedActiveJobId: string | null,
): "send" | "steer" {
  return candidateMode === "steer" && expectedActiveJobId ? "steer" : "send";
}
