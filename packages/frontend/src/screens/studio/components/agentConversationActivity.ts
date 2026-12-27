import type { ConversationState } from "../../../conversations/conversationState";
import { isSilentRun } from "../../../conversations/groupParticipation";
import { isRunActivelyProgressing } from "../../../conversations/runLiveness";
import type { RunRecord } from "../../../types";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";

/**
 * Where one agent interacts, derived ONLY from data the viewer already holds:
 * the project conversation list and the project-wide runs feed. Both are
 * filtered server-side to what the requesting user may see (private
 * conversations are withheld per subscriber), so a profile built from them is
 * scoped to the viewer's visibility by construction — no extra gating here.
 *
 * Participation signals, in the order they were persisted: a live or recent
 * run attributed to the agent (`run.metadata.agent`), a thread it owns, an
 * explicit invitation from the current user, or a thread it delegated. Exact
 * profile IDs only match exact persisted IDs; handle-only invitation and
 * legacy metadata matching is used when the profile ID is unknown. The
 * default assistant's `assistantEnabled` toggle is deliberately NOT a signal:
 * it defaults to true on every conversation, so it asserts availability, not
 * interaction — the runs feed already lists everywhere the assistant actually
 * spoke. Nor is a run in which it only read an ordinary message and said
 * nothing (`isSilentRun`).
 */

export interface AgentConversationActivityEntry {
  localId: string;
  title: string;
  isPrivate: boolean;
  /** An actively-progressing run by this agent in that conversation. */
  workingNow: boolean;
}

export interface AgentConversationActivity {
  entries: AgentConversationActivityEntry[];
  /** Qualifying conversations beyond the row cap. */
  overflowCount: number;
}

export const AGENT_ACTIVITY_MAX_ROWS = 5;

/** Lifecycles the viewer has hidden or deleted stay off their profile view. */
const LISTABLE_LIFECYCLES = new Set(["active", "archived"]);

function normalizeHandle(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  return withoutAt.toLowerCase();
}

function parseTimestamp(value: string | null | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

export function deriveAgentConversationActivity({
  agentHandle,
  agentId,
  conversations,
  runs,
  now = Date.now(),
}: {
  agentHandle: string;
  agentId?: string | null;
  conversations: ConversationState[];
  runs: Record<string, RunRecord>;
  now?: number;
}): AgentConversationActivity {
  const handle = normalizeHandle(agentHandle);
  const id = agentId?.trim() || null;
  if (!handle && !id) {
    return { entries: [], overflowCount: 0 };
  }

  const runActivityByConversationId = new Map<
    string,
    { active: boolean; lastAt: number }
  >();
  for (const run of Object.values(runs)) {
    if (!run.conversationId) continue;
    const identity = extractAgentIdentityFromMetadata(run.metadata);
    if (id ? identity?.id !== id : identity?.handle !== handle) continue;
    const chat = conversations.find((entry) => entry.controllerId === run.conversationId);
    if (isSilentRun(run, chat?.messages ?? [])) continue;
    const lastAt =
      parseTimestamp(run.updatedAt) || parseTimestamp(run.createdAt);
    const active = isRunActivelyProgressing(run, now, runs);
    const existing = runActivityByConversationId.get(run.conversationId);
    if (existing) {
      existing.active = existing.active || active;
      existing.lastAt = Math.max(existing.lastAt, lastAt);
    } else {
      runActivityByConversationId.set(run.conversationId, { active, lastAt });
    }
  }

  const candidates: Array<AgentConversationActivityEntry & { sortAt: number }> =
    [];
  for (const conversation of conversations) {
    if (!LISTABLE_LIFECYCLES.has(conversation.lifecycleStatus)) continue;
    const runActivity = conversation.controllerId
      ? (runActivityByConversationId.get(conversation.controllerId) ?? null)
      : null;
    const participates =
      runActivity !== null ||
      (id
        ? conversation.ownerAgent?.id === id || conversation.delegatedByAgentId === id
        : normalizeHandle(conversation.ownerAgent?.handle) === handle ||
          conversation.extraAgentHandles.some((entry) => normalizeHandle(entry) === handle));
    if (!participates) continue;
    candidates.push({
      localId: conversation.localId,
      title: conversation.title.trim() || "New conversation",
      isPrivate: conversation.visibility === "private",
      workingNow: runActivity?.active ?? false,
      sortAt: Math.max(runActivity?.lastAt ?? 0, conversation.createdAt || 0),
    });
  }

  candidates.sort(
    (a, b) =>
      Number(b.workingNow) - Number(a.workingNow) || b.sortAt - a.sortAt,
  );
  const entries = candidates
    .slice(0, AGENT_ACTIVITY_MAX_ROWS)
    .map(({ localId, title, isPrivate, workingNow }) => ({
      localId,
      title,
      isPrivate,
      workingNow,
    }));
  return {
    entries,
    overflowCount: Math.max(0, candidates.length - entries.length),
  };
}
