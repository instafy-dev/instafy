import type { RunRecord } from "../types";
import { isRecord } from "../utils/isRecord";

/**
 * The key, on a run's metadata, of the runs and the agents whose turns it
 * waits for. Only the controller writes it (RC/message_turns.rs).
 */
export const MESSAGE_TURNS_KEY = "takesTurns";

const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "awaiting_approval"]);

type RunsById<Fields extends keyof RunRecord> =
  | Readonly<Record<string, Pick<RunRecord, Fields>>>
  | null
  | undefined;

/**
 * The runs and agents a queued turn waits for (docs/Local-Engine-Turns.md
 * 11.22): its own agent's earlier turns, when the message reached that agent
 * busy (D61), then the earlier turns of its message, in the order the message
 * names them, since a message that names several agents runs their turns one
 * after another. Empty for a run that is not queued, and for one that waits
 * for none or carries no version 1 stamp.
 */
function earlierTurns(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
): Array<{ runId: string; agent: string }> {
  if (!run || run.status !== "queued") {
    return [];
  }
  const stamp = isRecord(run.metadata) ? run.metadata[MESSAGE_TURNS_KEY] : null;
  if (!isRecord(stamp) || stamp["version"] !== 1 || !Array.isArray(stamp["after"])) {
    return [];
  }
  const turns: Array<{ runId: string; agent: string }> = [];
  for (const entry of stamp["after"]) {
    const runId = isRecord(entry) && typeof entry["runId"] === "string" ? entry["runId"] : "";
    const agent = isRecord(entry) && typeof entry["agent"] === "string" ? entry["agent"].trim() : "";
    if (runId && agent) {
      turns.push({ runId, agent });
    }
  }
  return turns;
}

/**
 * The agent whose turn a queued turn waits for: of the earlier turns it waits
 * for ({@link earlierTurns}) whose runs the page has, the last that has not
 * ended. Null once they have all ended, when the page has none of their runs,
 * and for a turn that waits for none.
 */
function earlierTurnAgent(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
  runs: RunsById<"status">,
): string | null {
  const turns = earlierTurns(run);
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const earlier = runs?.[turn.runId];
    if (earlier && ACTIVE_RUN_STATUSES.has(earlier.status)) {
      return turn.agent;
    }
  }
  return null;
}

/**
 * When the last of the earlier turns a queued turn waited for ended, as epoch
 * ms: the latest update of their runs, once none of them is still running.
 * Zero when the turn waits for none, the page has none of their runs, or one
 * of them is still running. A turn's own wait starts no earlier.
 */
export function earlierTurnEndedAtMs(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
  runs: RunsById<"status" | "updatedAt">,
): number {
  let endedAt = 0;
  for (const turn of earlierTurns(run)) {
    const earlier = runs?.[turn.runId];
    if (!earlier) {
      continue;
    }
    if (ACTIVE_RUN_STATUSES.has(earlier.status)) {
      return 0;
    }
    const updatedAt = Date.parse(earlier.updatedAt ?? "");
    if (Number.isFinite(updatedAt)) {
      endedAt = Math.max(endedAt, updatedAt);
    }
  }
  return endedAt;
}

/**
 * Whether a queued turn waits for an earlier turn ({@link earlierTurns}) that
 * has not ended: it is not stuck, however long that turn takes.
 */
export function waitsForEarlierTurn(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
  runs: RunsById<"status">,
): boolean {
  return earlierTurnAgent(run, runs) !== null;
}

/**
 * Of queued turns that wait for earlier ones ({@link waitsForEarlierTurn}),
 * the next to start: one that waits for none of the others. Each of a
 * message's turns can wait for every one before it, so the line of a later one
 * ({@link earlierTurnWaitingLine}) names an agent that is itself still waiting.
 */
export function nextWaitingTurn<Run extends Pick<RunRecord, "id" | "status" | "metadata">>(
  waiting: readonly Run[],
): Run | null {
  const waitingIds = new Set(waiting.map((run) => run.id));
  return waiting.find((run) => !earlierTurns(run).some((turn) => waitingIds.has(turn.runId))) ?? null;
}

/** The handle of the agent whose turn a run is, as the controller stamps it. */
function runAgentHandle(run: Pick<RunRecord, "metadata"> | null | undefined): string | null {
  const agent = isRecord(run?.metadata) ? run.metadata["agent"] : null;
  const handle = isRecord(agent) && typeof agent["handle"] === "string" ? agent["handle"] : "";
  return handle.trim().replace(/^@/, "").trim().toLowerCase() || null;
}

/**
 * The first of its own agent's turns that a busy agent's later turn (D61)
 * waits for, while the agent has started none of them: what that one waits
 * for, such as its person's computer, is what holds up both. Null once the
 * agent is at work on one of them, and for a turn that waits for none of its
 * agent's.
 */
export function firstOwnTurnNotStarted<Run extends Pick<RunRecord, "status">>(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
  runs: Readonly<Record<string, Run>> | null | undefined,
): Run | null {
  const handle = runAgentHandle(run);
  // In the order the agent takes them.
  const own = earlierTurns(run)
    .filter((turn) => turn.agent.toLowerCase() === handle)
    .map((turn) => runs?.[turn.runId])
    .filter((earlier): earlier is Run => Boolean(earlier && ACTIVE_RUN_STATUSES.has(earlier.status)));
  return own.every((earlier) => earlier.status === "queued") ? own[0] ?? null : null;
}

/**
 * What a queued turn reads while it waits for an earlier turn
 * ({@link waitsForEarlierTurn}), or null, so the turn then reads what it
 * would otherwise. A turn that waits for its own agent's earlier one, as the
 * part of a message that found its agent busy does (D61), says so.
 */
export function earlierTurnWaitingLine(
  run: Pick<RunRecord, "status" | "metadata"> | null | undefined,
  runs: RunsById<"status">,
): string | null {
  const agent = earlierTurnAgent(run, runs);
  if (!agent) {
    return null;
  }
  return agent.toLowerCase() === runAgentHandle(run)
    ? `Waiting for @${agent}'s earlier turn to finish…`
    : `Waiting for @${agent} to finish…`;
}
