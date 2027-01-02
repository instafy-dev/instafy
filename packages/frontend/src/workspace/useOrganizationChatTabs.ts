import { useEffect, useMemo, useState } from "react";
import type { ConversationState } from "../conversations/conversationState";
import { hasVisibleAssistantMessageForRun, readGroupParticipationAgentEvaluation } from "../conversations/groupParticipation";
import { waitsForEarlierTurn } from "../conversations/messageTurns";
import { isRunActivelyProgressing } from "../conversations/runLiveness";
import type { RunRecord } from "../types";
import type { ProjectListItem } from "../projects/useProjects";
import type { WorkspaceTabState } from "./workspaceTabFactories";

export type OrganizationChatReference = {
  id: string;
  projectId: string;
  orgKey: string;
  conversationId: string;
  controllerId?: string;
  title: string;
  preview: boolean;
  viewTabId?: string;
  badge?: string | null;
};
export type OrganizationChatTab = OrganizationChatReference & {
  spaceName: string;
  dirty?: boolean;
  running?: boolean;
  /** A browser prompt of the person's waits in this chat (never kept). */
  attention?: boolean;
};
type State = Record<string, OrganizationChatReference[]>;
const key = (userId: string) => `instafy:organization-chat-tabs:v1:${userId}`;
export const organizationChatId = (projectId: string, conversationId: string) => JSON.stringify([projectId, conversationId]);

function read(userId: string | null): State {
  if (!userId) return {};
  try {
    const input: unknown = JSON.parse(sessionStorage.getItem(key(userId)) ?? "null");
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const result: State = {};
    for (const [projectId, values] of Object.entries(input)) {
      if (!Array.isArray(values)) continue;
      const seen = new Set<string>();
      result[projectId] = values.slice(0, 100).flatMap(value => {
        if (!value || typeof value !== "object" || value.projectId !== projectId ||
          typeof value.conversationId !== "string" || !value.conversationId ||
          typeof value.orgKey !== "string" || typeof value.title !== "string" || seen.has(value.conversationId)) return [];
        seen.add(value.conversationId);
        return [{ id: organizationChatId(projectId, value.conversationId), projectId, orgKey: value.orgKey,
          conversationId: value.conversationId, title: value.title.slice(0, 500), preview: value.preview === true,
          ...(typeof value.controllerId === "string" ? { controllerId: value.controllerId } : {}),
          ...(typeof value.viewTabId === "string" ? { viewTabId: value.viewTabId } : {}),
        }];
      });
    }
    return result;
  } catch { return {}; }
}

/** Navigation references only. Chat content, drafts and resource views retain their existing owners. */
export function useOrganizationChatTabs({ userId, orgKey, projects, projectId, ready, tabs, conversations, runs, activeTab }: {
  userId: string | null;
  orgKey: string;
  projects: readonly Pick<ProjectListItem, "id" | "name" | "orgId">[];
  projectId: string | null;
  ready: boolean;
  tabs: readonly WorkspaceTabState[];
  conversations: readonly ConversationState[];
  runs?: Readonly<Record<string, RunRecord>> | null;
  activeTab: WorkspaceTabState | null;
}) {
  const [snapshot, setSnapshot] = useState(() => ({ userId, state: read(userId) }));
  // Account changes must never paint the preceding user's labels, even for one render.
  const state = useMemo(() => snapshot.userId === userId ? snapshot.state : read(userId), [snapshot, userId]);
  const project = projects.find(item => item.id === projectId);
  const known = useMemo(() => new Map(conversations.filter(chat => chat.lifecycleStatus !== "deleted" && chat.lifecycleStatus !== "hidden")
    .map(chat => [chat.localId, chat])), [conversations]);
  const currentState = useMemo(() => {
    if (!userId || !ready || !project || !projectId) return state;
    const saved = state[projectId];
    const previous = new Map(saved?.map(tab => [tab.conversationId, tab]));
    const next: OrganizationChatReference[] = [];
    for (const tab of tabs) {
      if (tab.kind !== "conversation") continue;
      const chat = known.get(tab.conversationId);
      if (!chat) continue;
      const owned = activeTab?.workspaceOwner;
      const isActive = owned?.userId === userId && owned.projectId === projectId && owned.conversationId === chat.localId;
      const viewTabId = isActive ? activeTab?.id
        : activeTab?.kind === "conversation" && activeTab.conversationId === chat.localId ? undefined : previous.get(chat.localId)?.viewTabId;
      const tabOrg = project.orgId ?? "personal";
      const controllerId = chat.controllerId ?? undefined;
      const preview = tab.preview === true;
      // Drafts and streamed messages change the conversation, but should not
      // serialize and save the navigation state of every space on each edit.
      const prior = saved?.[next.length];
      if (prior && prior.conversationId === chat.localId && prior.orgKey === tabOrg && prior.controllerId === controllerId &&
          prior.title === chat.title && prior.preview === preview && prior.viewTabId === viewTabId && prior.badge === tab.badge) {
        next.push(prior);
      } else {
        next.push({ id: organizationChatId(projectId, chat.localId), projectId, orgKey: tabOrg,
          conversationId: chat.localId, controllerId, title: chat.title, preview, viewTabId, badge: tab.badge });
      }
    }
    if (saved && saved.length === next.length && next.every((tab, i) => tab === saved[i])) return state;
    return { ...state, [projectId]: next };
  }, [activeTab, known, project, projectId, ready, state, tabs, userId]);
  useEffect(() => {
    if (snapshot.userId === userId && snapshot.state === currentState) return;
    setSnapshot({ userId, state: currentState });
  }, [currentState, snapshot, userId]);
  useEffect(() => {
    if (!userId) return;
    try { sessionStorage.setItem(key(userId), JSON.stringify(currentState)); } catch { /* session memory still works */ }
  }, [currentState, userId]);

  // The tab bar shows the open space's chats only. Another space's chats stay
  // remembered here and come back with their space, but never sit beside this
  // one's: after a switch the bar read like one list of two spaces' chats.
  const visible = useMemo(() => {
    const space = projects.find(item => item.id === projectId && (item.orgId ?? "personal") === orgKey);
    if (!space || !projectId) return [];
    const now = Date.now();
    // A turn behind another is shown by that one, and counts for itself once that one ended.
    const live = Object.values(runs ?? {}).filter(run => (!run.projectId || run.projectId === projectId) &&
      run.runType === "prompt" && run.status !== "awaiting_approval" &&
      !waitsForEarlierTurn(run, runs) && isRunActivelyProgressing(run, now, runs));
    // As in the chat itself, an agent that may stay silent shows no sign until it speaks, nor
    // does a run whose metadata, which would say so, has not arrived.
    const replying = (chat: ConversationState) => live.some(run => run.conversationId === chat.controllerId &&
      ((Boolean(run.metadata) && !readGroupParticipationAgentEvaluation(run.metadata)) ||
        hasVisibleAssistantMessageForRun(chat.messages, run.id)));
    return (currentState[projectId] ?? [])
      .filter(tab => tab.orgKey === orgKey)
      .map(tab => {
        // Keep draft status out of saved references and scope it to the loaded space.
        const chat = ready ? known.get(tab.conversationId) : undefined;
        return { ...tab, spaceName: space.name, running: Boolean(chat?.controllerId && replying(chat)),
          dirty: Boolean(chat?.draft.trim() || chat?.nextDraft?.trim()) };
      });
  }, [currentState, known, orgKey, projectId, projects, ready, runs]);
  return { tabs: visible };
}
