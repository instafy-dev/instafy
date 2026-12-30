import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Xmark } from "iconoir-react";
import {
  Button as AriaButton,
  DialogTrigger,
  MenuTrigger,
} from "react-aria-components";
import {
  agentRunsOnInstafyAi,
  resolveInstafyAiMachine,
  resolveOwnMachine,
  type AgentDefaultAi,
} from "./agentMachine";
import { AgentProfilePopoverCard } from "./AssistantAvatarPopover";
import { ChatMessageAvatar } from "./ChatMessageAvatar";
import { formatRuntimeResourcesSummary } from "./chatRuntimeResources";
import { getBuiltInAssistantDisplayName } from "../../../assistants/localBuiltInAssistantCatalog";
import { SettingsShell } from "./SettingsShell";
import { formatAiAccessibleName } from "../../../components/AiTag";
import { Button } from "../../../components/Button";
import { Text } from "../../../components/Text";
import {
  StudioMenu,
  StudioMenuItem,
} from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { RuntimeMenuPanel } from "../../../runtime/components/RuntimeMenuPanel";
import {
  useRuntimeMenuOptions,
  type RuntimeMenuOption,
} from "../../../runtime/useRuntimeMenu";
import { useProject } from "../../../projects/useProject";
import { useProjects } from "../../../projects/useProjects";
import { useAuth } from "../../../providers/AuthProvider";
import { useProjectAiPolicy } from "./useProjectAiPolicy";
import {
  listMyAgents,
  updateMyAgent,
  type ControllerAgentProfile,
} from "../../../services/runtimeController/agents";
import { getCredentialRequirements } from "../../../services/runtimeController/credentials";
import {
  useMachinesPanelFocus,
  setMachinesPanelFocus,
} from "./machinesPanelStore";

/**
 * The canonical machines surface: every runtime this workspace can reach, with
 * status, size, CPU/RAM history, and lifecycle controls — reusing the same
 * RuntimeMenuPanel machinery the runtime selector uses, at page width. Reached
 * from the left rail and deep-linked from the conversation panel's machine
 * links (the focused machine scrolls into view and flashes).
 *
 * Also the home of per-agent runtime PINNING. The default is unpinned — agents
 * ride the workspace's shared machine, and that stays the norm. Pinning is the
 * deliberate exception (native/local work, isolation, a differently-sized box),
 * so its controls live here where machines are the subject: assign an agent to
 * a machine, or unpin it back to shared. A pin holds while its machine is up or
 * starting. While that one is off, the agent runs where the unpinned ones do,
 * so the page shows it there and says why.
 */

const READY_STATES = new Set(["ready", "online", "healthy"]);

function AssignAgentMenu({
  machine,
  candidates,
  disabledReason,
  onAssign,
}: {
  machine: RuntimeMenuOption;
  candidates: ControllerAgentProfile[];
  disabledReason: string | null;
  onAssign: (agentId: string) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  if (candidates.length === 0) return null;
  return (
    <MenuTrigger isOpen={open} onOpenChange={setOpen}>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        preset="inline"
        tone="neutral"
        isDisabled={disabledReason != null}
        aria-label={`Pin an agent to ${machine.label}`}
        aria-haspopup="menu"
        title={
          disabledReason ??
          "Pinned agents run on this machine while it is on. While it is off, they run where your unpinned agents do."
        }
        data-testid={`machines-assign-agent-${machine.id ?? "unknown"}`}
        onPress={() => {
          if (!open) setOpen(true);
        }}
      >
        <Plus className="h-3 w-3" aria-hidden="true" />
        Pin agent
      </Button>
      <StudioPopover
        triggerRef={triggerRef}
        isNonModal
        placement="bottom start"
        layout="menu"
      >
        <StudioMenu
          aria-label={`Pin an agent to ${machine.label}`}
          onAction={(key) => {
            onAssign(String(key));
            setOpen(false);
          }}
          className="space-y-1"
        >
          {candidates.map((agent) => (
            <StudioMenuItem key={agent.id} id={agent.id}>
              @{agent.handle}
            </StudioMenuItem>
          ))}
        </StudioMenu>
      </StudioPopover>
    </MenuTrigger>
  );
}

export function MachinesPanel() {
  const runtimeMenu = useRuntimeMenuOptions();
  const { runtime: ops, runtimeOptions, runtimeOptionsById } = runtimeMenu;
  const {
    preferredRuntimeId,
    setPreferredRuntime,
    ensureHostedRuntime,
    hostedRuntimeEnsuring,
    hostedRuntimeTakeoverInProgress,
    takeOverHostedRuntimeLimit,
    copyTunnelDetails,
    terminateRuntime,
    removeRuntime,
    startRuntime,
    showDesktopRuntimeHelp,
    runtimeEnsureError,
    runtimeEnsureLimit,
    refreshRuntimeStatuses,
  } = ops;
  const { activeProjectId } = useProjects();
  const { user } = useAuth();
  const { managedAiInSpace } = useProjectAiPolicy(activeProjectId, user?.id ?? null);
  // A viewer can't start a machine (the hosted ensure is off without write
  // access, as in RuntimeOperationsProvider), so the page neither offers the
  // hosted start nor says what starts one there.
  const { canWriteProject, projectCapabilitiesResolved } = useProject();
  const canStartHostedMachine =
    projectCapabilitiesResolved !== false && canWriteProject !== false;

  // A stats page should stay current: runtime status updates are otherwise
  // event-driven, and a quiet machine emits almost none — leaving the CPU/RAM
  // sparklines stuck at a single dot. Poll while mounted so history accrues.
  useEffect(() => {
    void refreshRuntimeStatuses();
    const id = window.setInterval(() => void refreshRuntimeStatuses(), 10_000);
    return () => window.clearInterval(id);
  }, [refreshRuntimeStatuses]);

  // Agents per machine: pinned agents name their runtime directly; unpinned
  // ones, and pinned ones whose machine is off, ride the workspace's current
  // shared machine (auto resolved to the concrete ready box when one exists —
  // auto is a policy, not a place).
  const [agents, setAgents] = useState<ControllerAgentProfile[]>([]);
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  // Pins are PER-PROJECT (user_agent_project_settings), so the list must be
  // fetched with the active project or every runtimeId comes back null.
  const refreshAgents = useCallback(() => {
    void listMyAgents({ projectId: activeProjectId ?? null }).then((result) => {
      if (result.success) setAgents(result.agents);
    });
  }, [activeProjectId]);
  useEffect(() => {
    refreshAgents();
  }, [refreshAgents]);

  // The AI of an agent with none of its own. Null until the page knows; one
  // that can't be read counts as no Instafy AI.
  const [defaultAi, setDefaultAi] = useState<AgentDefaultAi | null>(null);
  useEffect(() => {
    let current = true;
    const unread: AgentDefaultAi = { hasDefaultCredential: false };
    void getCredentialRequirements()
      .then((result): AgentDefaultAi => (result.success ? result : unread))
      .catch(() => unread)
      .then((read) => {
        if (current) setDefaultAi(read);
      });
    return () => {
      current = false;
    };
  }, []);
  const runsOnInstafyAi = (agent: ControllerAgentProfile) =>
    managedAiInSpace === "checking" ? agentRunsOnInstafyAi(agent, null)
      : managedAiInSpace === true && agentRunsOnInstafyAi(agent, defaultAi);

  // Pin/unpin write path — the same updateMyAgent rail every agent setting
  // uses. Default stays unpinned (runtimeId null = ride the shared machine);
  // pins are validated against the active project, so both directions need one.
  const pinDisabledReason = activeProjectId
    ? null
    : "Open a space to pin agents to machines.";
  const saveAgentRuntime = useCallback(
    (agentId: string, runtimeId: string | null) => {
      if (!activeProjectId) return;
      setSavingAgentId(agentId);
      setPinError(null);
      void updateMyAgent(agentId, { runtimeId, projectId: activeProjectId })
        .then((result) => {
          if (!result.success) {
            setPinError(result.error ?? "Couldn't update the agent's machine.");
            return;
          }
          refreshAgents();
        })
        .finally(() => setSavingAgentId(null));
    },
    [activeProjectId, refreshAgents],
  );

  const sharedMachine = (() => {
    const current = runtimeMenu.currentRuntime;
    if (current?.id && !current.isAuto) return current;
    const concrete = runtimeOptions.find(
      (option) =>
        Boolean(option.id) &&
        !option.isAuto &&
        READY_STATES.has(String(option.state ?? "").toLowerCase()),
    );
    return concrete ?? current ?? null;
  })();
  const instafyAiMachine = resolveInstafyAiMachine(sharedMachine, runtimeOptions);
  const unpinnedMachineOf = (agent: ControllerAgentProfile) => {
    // A turn engine runs on the person's own computer, never on a hosted
    // machine (docs/Local-Engine-Turns.md).
    if (turnEngineAgentAiOf(agent.provider)) {
      return sharedMachine?.isPrivateSelfHosted === true ? sharedMachine : null;
    }
    const onInstafyAi = runsOnInstafyAi(agent);
    // While the page does not know an agent's AI, it is left out where that
    // decides the machine, so that no chip jumps from one to another.
    if (onInstafyAi === null && instafyAiMachine !== sharedMachine) return undefined;
    return onInstafyAi === false ? sharedMachine : instafyAiMachine;
  };

  const agentsByRuntimeId = new Map<string, ControllerAgentProfile[]>();
  for (const agent of agents) {
    const machine = resolveOwnMachine(agent.runtimeId, runtimeOptionsById) ?? unpinnedMachineOf(agent);
    if (machine === undefined) continue;
    // With nothing else to run it, it stays with its own machine that is off.
    const runtimeId = machine?.id ?? agent.runtimeId?.trim();
    if (!runtimeId) continue;
    const bucket = agentsByRuntimeId.get(runtimeId);
    if (bucket) bucket.push(agent);
    else agentsByRuntimeId.set(runtimeId, [agent]);
  }

  // Deep-link focus: scroll the named machine into view and flash it, then
  // clear the one-shot focus so revisits start neutral. Read before first
  // render so the focused machine also starts expanded.
  const focusRuntimeId = useMachinesPanelFocus();
  useEffect(() => {
    if (!focusRuntimeId) return;
    const node = document.querySelector<HTMLElement>(
      `[data-runtime-option-id="${CSS.escape(focusRuntimeId)}"]`,
    );
    if (node) {
      node.scrollIntoView({ block: "center", behavior: "smooth" });
      node.classList.add(
        "rounded-xl",
        "ring-2",
        "ring-primary-400/70",
        "transition-shadow",
      );
      const timer = window.setTimeout(() => {
        node.classList.remove("ring-2", "ring-primary-400/70");
      }, 1800);
      setMachinesPanelFocus(null);
      return () => window.clearTimeout(timer);
    }
    setMachinesPanelFocus(null);
  }, [focusRuntimeId]);

  // This is a stats page: the first (or deep-link-focused) machine starts with
  // its details — sparklines, facts, agents — open, no click required.
  const firstConcreteId =
    runtimeOptions.find((option) => Boolean(option.id) && !option.isAuto)?.id ??
    null;
  const defaultExpandedOptionId = focusRuntimeId ?? firstConcreteId;

  // Agents + pinning render INSIDE each machine's card (no separate section —
  // the machine is named once). Only concrete machines can host pins.
  const renderMachineAgents = (option: RuntimeMenuOption) => {
    const machineId = option.id;
    if (!machineId || option.isAuto) return null;
    const machineAgents = agentsByRuntimeId.get(machineId) ?? [];
    const candidates = agents.filter(
      (agent) => (agent.runtimeId?.trim() || null) !== machineId,
    );
    if (machineAgents.length === 0 && candidates.length === 0) return null;
    return (
      // Share the facts column and align to the first chip's text baseline.
      // A wrapped group keeps its label with the first row, not its midpoint.
      <div
        className="flex items-baseline gap-3"
        data-testid={`machines-card-agents-${machineId}`}
      >
        <Text
          as="span"
          variant="caption"
          tone="muted"
          className="w-14 shrink-0"
        >
          Agents
        </Text>
        <div className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            {machineAgents.map((agent) => {
              const pinnedTo = agent.runtimeId?.trim() || null;
              const pinnedHere = pinnedTo === machineId;
              return (
                // The chip and its profile button round their corners to the
                // 24px face's AI tile (7.2px), the chip's 2px further out, so
                // the tile's corners keep the same 2px of chip all round
                // (docs/Brand.md, "One rule for faces").
                <span
                  key={agent.id}
                  className="inline-flex items-center gap-1 rounded-[9.2px] bg-slate-100 py-0.5 pl-0.5 pr-2 text-slate-600 dark:bg-white/[0.07] dark:text-slate-300"
                  data-testid={`machines-agent-chip-${agent.handle}`}
                  title={
                    pinnedHere
                      ? `@${agent.handle} is pinned to this machine`
                      : pinnedTo
                        ? `@${agent.handle} runs here while the machine it is pinned to is off or gone`
                        : machineId === sharedMachine?.id
                          ? `@${agent.handle} rides the shared machine (default)`
                          : `@${agent.handle} is on Instafy AI, which runs on a hosted machine`
                  }
                >
                  {/* Avatar + handle open the agent's profile; the unpin
                      control stays a sibling so no buttons nest. */}
                  <DialogTrigger>
                    <AriaButton
                      aria-label={formatAiAccessibleName(`View profile for @${agent.handle}`)}
                      data-testid={`machines-agent-profile-${agent.handle}`}
                      className="inline-flex min-w-0 items-center gap-1 rounded-[7.2px] outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-primary-500/40"
                    >
                      <ChatMessageAvatar
                        kind="assistant"
                        agent={{
                          handle: agent.handle,
                          avatarSeed: agent.avatarSeed,
                          id: agent.id,
                        }}
                        size="2xs"
                      />
                      <Text as="span" variant="caption" className="max-w-[9rem] truncate">
                        @{agent.handle}
                      </Text>
                    </AriaButton>
                    <AgentProfilePopoverCard
                      placement="bottom start"
                      agentHandle={agent.handle}
                      agentId={agent.id}
                      projectId={activeProjectId}
                      canEditProfile
                      agentAvatarSeed={agent.avatarSeed || agent.handle}
                      displayName={
                        getBuiltInAssistantDisplayName(agent.handle) ??
                        (agent.displayName?.trim()
                          ? agent.displayName.trim()
                          : `@${agent.handle}`)
                      }
                      pinnedRuntimeId={pinnedHere ? machineId : null}
                      runtimeLabel={option.label}
                      runtimeState={String(option.state ?? "unknown")}
                      resourcesSummary={formatRuntimeResourcesSummary(
                        option.resources ?? null,
                      )}
                    />
                  </DialogTrigger>
                  {pinnedTo ? (
                    // Only an explicit pin can be removed; shared riders aren't
                    // pinned, so they carry no unpin control.
                    <button
                      type="button"
                      aria-label={
                        pinnedHere
                          ? `Unpin @${agent.handle} (back to shared)`
                          : `Unpin @${agent.handle} from a machine that is off or gone`
                      }
                      disabled={savingAgentId === agent.id}
                      onClick={() => saveAgentRuntime(agent.id, null)}
                      data-testid={`machines-unpin-${agent.handle}`}
                      className="ml-0.5 inline-flex text-slate-400 hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
                    >
                      <Xmark className="h-3 w-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              );
            })}
            <AssignAgentMenu
              machine={option}
              candidates={candidates}
              disabledReason={pinDisabledReason}
              onAssign={(agentId) => saveAgentRuntime(agentId, machineId)}
            />
          </span>
          {option.isPrivateSelfHosted && agents.some(runsOnInstafyAi) ? (
            <Text
              as="p"
              variant="caption"
              tone="muted"
              className="pt-1"
              data-testid="machines-instafy-ai-note"
            >
              Agents on Instafy AI run on a hosted machine, not on this computer.
            </Text>
          ) : null}
          {pinError ? (
            <Text
              as="p"
              variant="bodyCompact"
              tone="danger"
              className="pt-1"
              data-testid="machines-pin-error"
            >
              {pinError}
            </Text>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <SettingsShell
      testId="machines-panel"
      width="comfortable"
      title="Machines"
      subtitle="Status, size, resource history, and controls for the machines your agents run on."
    >
      <RuntimeMenuPanel
        showHeader={false}
        runtimeEnsureError={runtimeEnsureError}
        runtimeEnsureLimit={runtimeEnsureLimit}
        connectionWarning={null}
        onRetryHosted={canStartHostedMachine ? ensureHostedRuntime : undefined}
        hostedRuntimeEnsuring={hostedRuntimeEnsuring}
        onTakeOverHostedRuntimeLimit={takeOverHostedRuntimeLimit}
        hostedRuntimeTakeoverInProgress={hostedRuntimeTakeoverInProgress}
        runtimeOptions={runtimeOptions}
        selectedRuntimeId={preferredRuntimeId}
        restoredStandInId={ops.restoredStandInId}
        onSelectOption={(runtimeId) => void setPreferredRuntime(runtimeId)}
        onTerminateRuntime={(runtimeId) => void terminateRuntime(runtimeId)}
        onRemoveRuntime={(runtimeId) => void removeRuntime(runtimeId)}
        onStartRuntime={(runtimeId) => void startRuntime(runtimeId)}
        onShowSelfHostHelp={showDesktopRuntimeHelp}
        onCopyTunnel={copyTunnelDetails}
        listClassName="mt-2"
        emptyStateMessage="No machine is connected to this space yet."
        emptyStateDetail="Agents do their work on a machine."
        defaultExpandedOptionId={defaultExpandedOptionId}
        renderOptionExtras={renderMachineAgents}
        sparklineVariant="page"
        headerActions
        interactionMode="manage"
      />
    </SettingsShell>
  );
}
