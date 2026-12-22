import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type JSX,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  getBuiltInAssistantDisplayName,
  getDefaultAssistantHandle,
  isReservedBuiltInAgentHandle,
  listBuiltInAssistantHandles,
} from "../../../assistants/localBuiltInAssistantCatalog";
import type { StatusIntent } from "../../../status/useStatus";
import type { RunRecord } from "../../../types";
import {
  type ControllerAgentProfile,
  controllerClient,
} from "../../../sdk/instafy";
import {
  AssistantAvatarPopover,
  type AgentProfileCardProps,
} from "./AssistantAvatarPopover";
import {
  type AssistantAgentIdentity,
  type AssistantAvatarRenderOptions,
  extractAgentIdentityFromMetadata,
  extractRunIdFromMetadata,
  resolveObservedAgentIdentity,
} from "./chatAssistantIdentity";
import type { QueuedChatSendItem } from "./chatSendQueueStorage";
import {
  type AgentDefaultAi,
  type AgentMachines,
  agentRunsOnInstafyAi,
  resolveAgentTurnMachine,
} from "./agentMachine";
import type { RuntimeMenuOption } from "../../../runtime/useRuntimeMenu";
import { formatRuntimeResourcesSummary } from "./chatRuntimeResources";
import { resolveAiFace } from "../../../utils/aiFace";
import { isRecord } from "../../../utils/isRecord";

const { enabled: runtimeControllerEnabled } = controllerClient.core;
const { list: listMyAgents } = controllerClient.agents;

type ShowStatus = (message: string, intent: StatusIntent, durationMs?: number) => void;
type CardMachine = Pick<
  RuntimeMenuOption,
  "id" | "isAuto" | "isPrivateSelfHosted" | "label" | "resources" | "runsItsAgents" | "state"
>;

// A tab remount refreshes the roster. Remember only the identity needed to
// lay out a solo transcript, never a profile for editing or sending.
let lastSoloOcto: { scopeKey: string; id: string } | null = null;

export function useChatAgentRoster({
  activeConversationId,
  activeProjectId,
  agentHandles,
  assistantEnabled,
  currentUserId,
  extraAgentHandles,
  onRemoveAgentHandle,
  runs,
  setChatSendQueue,
  showStatus,
  stickyMentionedAgentByConversationRef,
}: {
  activeConversationId: string | null;
  activeProjectId: string | null;
  agentHandles: string[];
  assistantEnabled: boolean;
  currentUserId: string | null;
  extraAgentHandles: string[];
  onRemoveAgentHandle: (conversationId: string, handle: string) => void;
  runs: Record<string, RunRecord> | null | undefined;
  setChatSendQueue: Dispatch<SetStateAction<QueuedChatSendItem[]>>;
  showStatus: ShowStatus;
  stickyMentionedAgentByConversationRef: MutableRefObject<Map<string, string>>;
}) {
  const scopeKey = currentUserId && activeProjectId ? `${currentUserId}:${activeProjectId}` : null;
  const [agentResult, setAgentResult] = useState<{ scopeKey: string; agents: ControllerAgentProfile[] | null } | null>(null);
  const scopedAgents = agentResult?.scopeKey === scopeKey ? agentResult.agents : undefined;
  const availableAgents = useMemo(() => scopedAgents ?? [], [scopedAgents]);
  const availableAgentsLoaded = Boolean(scopedAgents);
  const activeScopeRef = useRef(scopeKey);
  const lastRefresh = useRef(0);
  const requestVersionRef = useRef(0);
  if (activeScopeRef.current !== scopeKey) {
    activeScopeRef.current = scopeKey;
    requestVersionRef.current += 1;
  }

  const agentByHandle = useMemo(() => {
    const lookup = new Map<string, ControllerAgentProfile>();
    for (const agent of availableAgents) {
      const handle = agent.handle?.trim().toLowerCase();
      if (!handle) {
        continue;
      }
      lookup.set(handle, agent);
    }
    return lookup;
  }, [availableAgents]);

  const mentionableAgentHandles = useMemo(() => {
    const handles = new Set<string>();
    for (const handle of agentHandles) {
      const normalized = handle.trim().toLowerCase();
      if (normalized) {
        handles.add(normalized);
      }
    }
    for (const agent of availableAgents) {
      const normalized = agent.handle?.trim().toLowerCase() ?? "";
      if (normalized) {
        handles.add(normalized);
      }
    }
    for (const handle of listBuiltInAssistantHandles()) {
      handles.add(handle);
    }
    return Array.from(handles);
  }, [agentHandles, availableAgents]);

  const availableCustomAgentHandleSet = useMemo(() => {
    const handles = new Set<string>();
    for (const agent of availableAgents) {
      const normalized = agent.handle?.trim().toLowerCase() ?? "";
      if (!normalized || isReservedBuiltInAgentHandle(normalized)) {
        continue;
      }
      handles.add(normalized);
    }
    return handles;
  }, [availableAgents]);

  const primaryAgentHandleForPopover = useMemo(() => {
    if (assistantEnabled) {
      return getDefaultAssistantHandle();
    }
    return extraAgentHandles[0] ?? null;
  }, [assistantEnabled, extraAgentHandles]);

  const runAgentIdentityByRunId = useMemo(() => {
    const lookup = new Map<string, AssistantAgentIdentity>();
    for (const run of Object.values(runs ?? {})) {
      const runId = typeof run.id === "string" ? run.id.trim() : "";
      if (!runId) {
        continue;
      }
      const metadata = isRecord(run.metadata) ? run.metadata : null;
      const identity = extractAgentIdentityFromMetadata(metadata);
      if (!identity) {
        continue;
      }
      lookup.set(runId, identity);
    }
    return lookup;
  }, [runs]);

  const runAgentHandleByRunId = useMemo(() => {
    const lookup = new Map<string, string>();
    for (const [runId, identity] of runAgentIdentityByRunId.entries()) {
      lookup.set(runId, identity.handle);
    }
    return lookup;
  }, [runAgentIdentityByRunId]);

  const refreshAvailableAgents = useCallback(
    async (options?: { silent?: boolean; ifStale?: boolean }) => {
      if (activeScopeRef.current !== scopeKey) return;
      if (options?.ifStale && Date.now() - lastRefresh.current < 30_000) return;
      lastRefresh.current = Date.now();
      const version = ++requestVersionRef.current;
      if (!runtimeControllerEnabled || !scopeKey || !activeProjectId) {
        setAgentResult(null);
        return;
      }

      const result = await listMyAgents({ projectId: activeProjectId }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false as const, agents: [], error: message };
      });
      if (activeScopeRef.current !== scopeKey || requestVersionRef.current !== version) return;

      if (result.success) {
        const octo = result.agents.find(agent => agent.handle === getDefaultAssistantHandle());
        lastSoloOcto = octo && resolveAiFace(octo).kind === "octo" ? { scopeKey, id: octo.id } : null;
        setAgentResult({ scopeKey, agents: result.agents });
        return;
      }

      // Settle the first lookup without treating failure as an empty directory
      // or dropping a previously resolved roster on refresh.
      setAgentResult(previous => previous?.scopeKey === scopeKey ? previous : { scopeKey, agents: null });
      if (!options?.silent) {
        showStatus(result.error ?? "Unable to load agents.", "error", 4500);
      }
    },
    [activeProjectId, scopeKey, showStatus],
  );

  useEffect(() => {
    void refreshAvailableAgents({ silent: true });
    return () => { requestVersionRef.current += 1; };
  }, [refreshAvailableAgents]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !activeConversationId || !availableAgentsLoaded) {
      return;
    }

    const invalidExtraHandles = extraAgentHandles
      .map((handle) => handle.trim().toLowerCase())
      .filter(
        (handle) =>
          Boolean(handle) &&
          !isReservedBuiltInAgentHandle(handle) &&
          !availableCustomAgentHandleSet.has(handle),
      );

    if (invalidExtraHandles.length === 0) {
      return;
    }

    for (const handle of invalidExtraHandles) {
      onRemoveAgentHandle(activeConversationId, handle);
    }

    const stickyHandle = stickyMentionedAgentByConversationRef.current.get(activeConversationId) ?? null;
    if (stickyHandle && !availableCustomAgentHandleSet.has(stickyHandle)) {
      stickyMentionedAgentByConversationRef.current.delete(activeConversationId);
    }

    setChatSendQueue((previous) => {
      let changed = false;
      const next = previous.map((item) => {
        const filtered = (item.targetAgentHandles ?? []).filter((handle) => {
          const normalized = handle.trim().toLowerCase();
          if (!normalized || isReservedBuiltInAgentHandle(normalized)) {
            return true;
          }
          return availableCustomAgentHandleSet.has(normalized);
        });
        if (filtered.length === (item.targetAgentHandles ?? []).length) {
          return item;
        }
        changed = true;
        return { ...item, targetAgentHandles: filtered };
      });
      return changed ? next : previous;
    });
  }, [
    activeConversationId,
    availableAgentsLoaded,
    availableCustomAgentHandleSet,
    extraAgentHandles,
    onRemoveAgentHandle,
    setChatSendQueue,
    stickyMentionedAgentByConversationRef,
  ]);

  return {
    rosterLookup: runtimeControllerEnabled && scopeKey && !availableAgentsLoaded
      ? scopedAgents === null ? "failed" as const : "waiting" as const
      : null,
    layoutOctoId: !availableAgentsLoaded && lastSoloOcto?.scopeKey === scopeKey ? lastSoloOcto.id : null,
    agentByHandle,
    availableAgents,
    mentionableAgentHandles,
    primaryAgentHandleForPopover,
    refreshAvailableAgents,
    runAgentHandleByRunId,
    runAgentIdentityByRunId,
  };
}

/**
 * An agent's profile card, and the avatar that opens it. Apart from
 * useChatAgentRoster because the card names the machine the agent's turns run
 * on, which for an agent with no AI of its own the person's default AI decides
 * (`defaultAi`), and the chat reads that only after the roster: its AI check
 * refreshes the roster's agents.
 */
export function useAgentProfileCards({
  activeProjectId,
  agentByHandle,
  availableAgents,
  defaultAi,
  machines: { currentRuntime, runtimeOptions, runtimeOptionsById },
  onOpenAgentProfileSettings,
  primaryAgentHandleForPopover,
  runAgentIdentityByRunId,
}: {
  activeProjectId: string | null;
  agentByHandle: Map<string, ControllerAgentProfile>;
  availableAgents: ControllerAgentProfile[];
  defaultAi: AgentDefaultAi | null;
  machines: AgentMachines<CardMachine>;
  onOpenAgentProfileSettings: (handle: string) => void;
  primaryAgentHandleForPopover: string | null;
  runAgentIdentityByRunId: Map<string, AssistantAgentIdentity>;
}) {
  // Handles belong to an owner, so only an exact observed ID can match an
  // editable profile in the current user's roster.
  const resolveAgentProfileCardProps = useCallback(
    (agentHandle: string, identity?: AssistantAgentIdentity | null): AgentProfileCardProps => {
      const agent = identity?.id
        ? availableAgents.find((candidate) => candidate.id === identity.id) ?? null
        : null;
      const agentAvatarSeed =
        typeof agent?.avatarSeed === "string" && agent.avatarSeed.trim().length > 0
          ? agent.avatarSeed.trim()
          : identity?.avatarSeed || agentHandle;
      const displayName =
        getBuiltInAssistantDisplayName(agentHandle) ??
        (agent?.displayName?.trim() ? agent.displayName.trim() : `@${agentHandle}`);
      // The machine the people list names for it, with that machine's own
      // load while it is up. The controller keeps the last load a machine
      // reported after it stops, so one that is off or starting shows none.
      const { machine, pinned } = agent
        ? resolveAgentTurnMachine(agent.runtimeId, agentRunsOnInstafyAi(agent, defaultAi) === true, {
            currentRuntime,
            runtimeOptions,
            runtimeOptionsById,
          })
        : { machine: null, pinned: false };
      return {
        projectId: activeProjectId,
        agentHandle,
        agentId: identity?.id ?? null,
        canEditProfile: Boolean(agent),
        agentAvatarSeed,
        displayName,
        pinnedRuntimeId: pinned ? agent?.runtimeId ?? null : null,
        runtimeLabel: agent ? machine?.label ?? "Instafy Cloud" : "Unknown",
        runtimeState: agent ? machine?.state ?? "unknown" : "unknown",
        resourcesSummary:
          machine && (machine.state === "online" || machine.state === "idle")
            ? formatRuntimeResourcesSummary(machine.resources ?? null)
            : null,
        onOpenSettings: agent ? onOpenAgentProfileSettings : undefined,
      };
    },
    [
      activeProjectId,
      availableAgents,
      currentRuntime,
      defaultAi,
      onOpenAgentProfileSettings,
      runtimeOptions,
      runtimeOptionsById,
    ],
  );

  const renderAssistantAvatar = useCallback(
    (
      metadata?: Record<string, unknown> | null,
      messageAgentIdentity?: AssistantAgentIdentity | null,
      options?: AssistantAvatarRenderOptions,
    ): JSX.Element => {
      const metadataAgentIdentity = extractAgentIdentityFromMetadata(metadata ?? null);
      const messageRunId = extractRunIdFromMetadata(metadata ?? null);
      const runAgentIdentity = messageRunId ? runAgentIdentityByRunId.get(messageRunId) ?? null : null;
      const resolvedAgentIdentity = resolveObservedAgentIdentity(messageAgentIdentity, metadataAgentIdentity, runAgentIdentity);
      const agentHandle =
        resolvedAgentIdentity?.handle ?? primaryAgentHandleForPopover ?? getDefaultAssistantHandle();
      // A row that names no AI (a system row) speaks for the conversation's
      // primary agent, which the viewer added: the viewer's own saved agent
      // with that handle (resolveViewerAgentProfile), so it wears the face the
      // roster and the typing row give it.
      const primaryAgent = resolvedAgentIdentity ? null : agentByHandle.get(agentHandle) ?? null;
      const cardProps = resolveAgentProfileCardProps(
        agentHandle,
        resolvedAgentIdentity ??
          (primaryAgent ? { handle: agentHandle, avatarSeed: primaryAgent.avatarSeed, id: primaryAgent.id } : null),
      );

      return (
        <AssistantAvatarPopover
          {...cardProps}
          metadata={metadata ?? null}
          motion={options?.motion}
          scrollReactive={options?.scrollReactive}
        />
      );
    },
    [
      agentByHandle,
      primaryAgentHandleForPopover,
      resolveAgentProfileCardProps,
      runAgentIdentityByRunId,
    ],
  );

  return { renderAssistantAvatar, resolveAgentProfileCardProps };
}
