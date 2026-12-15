import { useEffect, useId, useRef, useState } from "react";
import { HumanAvatar } from "../../../components/HumanAvatar";
import { HumanProfilePopover } from "../../../profile/HumanProfilePopover";
import { Cpu, Cube, NavArrowRight, Xmark } from "iconoir-react";
import {
  Button as AriaButton,
  DialogTrigger,
  MenuTrigger,
} from "react-aria-components";
import { AgentProfilePopoverCard } from "./AssistantAvatarPopover";
import { AgentAvatar } from "../../../components/AgentAvatar";
import { AiTag, QUIET_TAG_CLASS, formatAiAccessibleName } from "../../../components/AiTag";
import { AI_TILE_SHAPE_CLASS } from "../../../components/OctoCoin";
import { Button, IconButton } from "../../../components/Button";
import { DrawerHeader } from "../../../components/DrawerHeader";
import { Text } from "../../../components/Text";
import { Toggle } from "../../../components/Toggle";
import {
  StudioMenu,
  StudioMenuItem,
} from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import {
  modelOptionsForProvider,
  normalizeAiProviderId,
} from "../../../utils/aiProviderModels";
import {
  normalizeReasoningEffort,
  reasoningEffortLabel,
  reasoningOptions,
  PERSISTENT_REASONING_HINT,
  type AiReasoningEffort,
} from "../../../utils/aiReasoning";
import {
  useChatParticipantsSnapshot,
  type ParticipantAgent,
  type ParticipantEditingContext,
  type ParticipantRuntimeInfo,
  type ParticipantSubscriptionUsage,
} from "./chatParticipantsStore";
import { formatReset, windowLabel } from "./subscriptionUsageFormat";
import { useToastEdgePanelRef } from "../../../status/toastClearance";

/**
 * Right-edge overlay listing the active conversation's people and agents.
 *
 * Design rule: SILENCE IS THE DEFAULT. A dimension appears only when it is
 * non-default or a problem — usage speaks up only when headroom is low, the
 * credential only when it is pinned or broken, runtime health only when the
 * machine is not ready. Model + reasoning read as an editable sentence (dotted
 * tokens, menu on click). The machine is a quiet footer when everyone shares
 * one box, and becomes per-machine group headers only when real topology
 * exists (several machines / native / dedicated).
 */

// A plain-language credential type from its kind. Unlike the model name (which
// says nothing about the auth backend), this tells you *whose quota* pays for
// the agent — a ChatGPT subscription vs a metered API key. Falls back to the
// raw label for kinds without a friendly name.
function friendlyCredentialKind(kind?: string | null): string | null {
  switch ((kind ?? "").trim()) {
    case "codex_auth_json":
      return "ChatGPT subscription";
    case "openai_api_key":
      return "OpenAI API key";
    case "gemini_api":
      return "Gemini API key";
    case "gemini_cli":
      return "Gemini (CLI)";
    case "gemini_oauth_connected":
    case "gemini_oauth_mode":
      return "Gemini";
    default:
      return null;
  }
}

// The credential line renders only when it is worth a line: pinned (non-default)
// or broken. The healthy default is the norm and stays silent.
function notableCredentialLine(
  agent: ParticipantAgent,
): { text: string; tone: "muted" | "warning" | "danger" } | null {
  const descriptor =
    friendlyCredentialKind(agent.credentialKind) ??
    agent.credentialLabel ??
    "credential";
  switch (agent.credentialState) {
    case "missing":
      return { text: "Its credential is missing", tone: "danger" };
    case "revoked":
      return { text: "Its credential was revoked", tone: "danger" };
    case "none":
      return { text: "No AI credential", tone: "warning" };
    case "managed":
      return { text: agent.credentialLabel ? `${agent.credentialLabel} · credits` : "Credits", tone: "muted" };
    case "pinned":
      return { text: `${descriptor} · pinned`, tone: "muted" };
    default:
      return null;
  }
}

const USAGE_LOW_THRESHOLD = 25;

function windowRemaining(
  window: ParticipantSubscriptionUsage["windows"][number],
  nowMs: number,
): number {
  // A window whose reset time has passed (with no fresher snapshot) has rolled
  // over — the stale "used" figure would wrongly read as drained.
  const lapsed = window.resetAt > 0 && window.resetAt * 1000 <= nowMs;
  return lapsed ? 100 : Math.max(0, 100 - window.usedPercent);
}

// Only the windows actually running low. Their detail (reset times) appears
// only then — but the headline % rides every row so agents' headroom can be
// compared at a glance even when everyone is healthy.
function lowUsageWindows(
  usage: ParticipantSubscriptionUsage,
  nowMs: number,
): ParticipantSubscriptionUsage["windows"] {
  return usage.windows.filter(
    (window) => windowRemaining(window, nowMs) <= USAGE_LOW_THRESHOLD,
  );
}

// The tightest window's remaining % — the number that answers "how much can I
// still lean on this agent". Null when the credential reports no windows.
function lowestRemaining(
  usage: ParticipantSubscriptionUsage,
  nowMs: number,
): number | null {
  if (usage.windows.length === 0) return null;
  return Math.min(
    ...usage.windows.map((window) => windowRemaining(window, nowMs)),
  );
}

// One compact line per low window: "<label> · <reset>" left, "<n>% left" right.
function UsageWindowRow({
  window,
  nowMs,
}: {
  window: ParticipantSubscriptionUsage["windows"][number];
  nowMs: number;
}) {
  const label = windowLabel(window.windowMinutes);
  const remaining = windowRemaining(window, nowMs);
  const remainingTone: "warning" | "danger" =
    remaining <= 10 ? "danger" : "warning";
  const reset = formatReset(window.resetAt, nowMs);
  return (
    <div
      className="flex items-baseline justify-between gap-2 pt-0.5"
      data-testid="participants-usage-window"
    >
      <Text
        as="span"
        variant="caption"
        tone="muted"
        className="min-w-0 truncate text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
      >
        {label}
        {reset ? ` · ${reset}` : ""}
      </Text>
      <Text
        as="span"
        variant="caption"
        tone={remainingTone}
        className="shrink-0 text-xxs max-[899px]:text-xs pointer-coarse:text-xs tabular-nums"
      >
        {remaining}% left
      </Text>
    </div>
  );
}

function LowUsageRows({
  windows,
  nowMs,
}: {
  windows: ParticipantSubscriptionUsage["windows"];
  nowMs: number;
}) {
  // Short rolling window first, longer window second.
  const sorted = [...windows].sort((a, b) => a.windowMinutes - b.windowMinutes);
  return (
    <div className="mt-0.5" data-testid="participants-usage">
      {sorted.map((window) => (
        <UsageWindowRow key={window.kind} window={window} nowMs={nowMs} />
      ))}
    </div>
  );
}

const DEFAULT_MENU_KEY = "__default__";

// An editable word: the current value rendered as text with a dotted underline
// (the "click to change" tell), opening a menu on click. Calmer than a boxed
// dropdown, still a real button for a11y. The menu portals into a StudioPopover,
// which the drawer's click-away already exempts.
function InlineMenuSelect({
  displayLabel,
  selectedKey,
  options,
  hint,
  ariaLabel,
  onSelect,
  disabled = false,
  triggerTestId,
}: {
  displayLabel: string;
  selectedKey: string;
  options: { key: string; label: string }[];
  hint?: string;
  ariaLabel: string;
  onSelect: (key: string) => void;
  disabled?: boolean;
  triggerTestId?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const hintId = useId();
  const [open, setOpen] = useState(false);
  return (
    <MenuTrigger isOpen={open} onOpenChange={setOpen}>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="xs"
        radius="lg"
        isDisabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        data-testid={triggerTestId}
        onPress={() => {
          if (!open) setOpen(true);
        }}
        className="inline-flex h-auto min-h-0 max-[899px]:min-h-11 pointer-coarse:min-h-11 max-w-full items-center border-0 bg-transparent p-0 max-[899px]:px-2 pointer-coarse:px-2 text-xxs max-[899px]:text-xs pointer-coarse:text-xs font-medium text-slate-600 underline decoration-slate-400/80 decoration-dotted underline-offset-[3px] shadow-none hover:text-slate-900 hover:decoration-slate-500 data-[hovered]:text-slate-900 dark:text-slate-200 dark:decoration-slate-500 dark:hover:text-white dark:data-[hovered]:text-white"
      >
        <span className="min-w-0 truncate">{displayLabel}</span>
      </Button>
      <StudioPopover
        triggerRef={triggerRef}
        isNonModal
        placement="bottom start"
        offset={4}
        className="min-w-[9rem] p-2"
        data-testid={triggerTestId ? `${triggerTestId}-menu` : undefined}
      >
        <StudioMenu
          aria-label={ariaLabel}
          aria-describedby={hint ? hintId : undefined}
          selectionMode="single"
          selectedKeys={new Set([selectedKey])}
          onAction={(key) => {
            onSelect(String(key));
            setOpen(false);
          }}
          className="space-y-1"
        >
          {options.map((option) => (
            <StudioMenuItem key={option.key} id={option.key}>
              {option.label}
            </StudioMenuItem>
          ))}
        </StudioMenu>
        {hint ? (
          <Text as="p" id={hintId} variant="caption" tone="muted" className="mt-2 max-w-56 px-2">
            {hint}
          </Text>
        ) : null}
      </StudioPopover>
    </MenuTrigger>
  );
}

// Model + reasoning as an editable sentence in the agent row: "gpt-5.5 · High",
// each word a dotted token that opens its menu. Saves through the editing
// context (ChatPanel owns the write + refresh).
function AgentInlineControls({
  agent,
  editing,
}: {
  agent: ParticipantAgent;
  editing: ParticipantEditingContext;
}) {
  const [saving, setSaving] = useState(false);
  const agentId = agent.agentId;
  if (!agentId) return null;

  const providerId = normalizeAiProviderId(agent.providerId ?? "");
  const personalOpenAi = providerId === "openai" && agent.personalOpenAi === true;
  const modelOptions = modelOptionsForProvider(providerId, personalOpenAi);
  const efforts = reasoningOptions(personalOpenAi, agent.model);
  const storedEffort = normalizeReasoningEffort(agent.reasoningEffort);
  const reasoningValue = efforts.find((option) => option.id === storedEffort)?.id ?? null;
  const showReasoning = providerId === "openai";

  const save = (patch: {
    model?: string | null;
    reasoningEffort?: AiReasoningEffort | null;
  }) => {
    setSaving(true);
    void editing.saveAgent(agentId, patch).finally(() => setSaving(false));
  };

  const modelMenuOptions = [
    { key: DEFAULT_MENU_KEY, label: "Default" },
    ...modelOptions.map((option) => ({ key: option.id, label: option.label })),
  ];
  const reasoningMenuOptions = [
    { key: DEFAULT_MENU_KEY, label: "Default" },
    ...efforts.map((option) => ({
      key: option.id,
      label: option.label,
    })),
  ];

  return (
    <span
      className="flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0.5"
      data-testid="participants-agent-controls"
    >
      {agent.credentialState === "managed" ? (
        <span>{agent.modelLabel ?? agent.credentialLabel}</span>
      ) : modelOptions.length > 0 ? (
        <InlineMenuSelect
          displayLabel={agent.model ?? agent.modelLabel ?? "Default"}
          selectedKey={agent.model ?? DEFAULT_MENU_KEY}
          options={modelMenuOptions}
          ariaLabel={`Model for @${agent.handle}`}
          disabled={saving}
          onSelect={(key) => {
            const model = key === DEFAULT_MENU_KEY ? null : key;
            save({
              model,
              ...(storedEffort === "persistent" && model !== agent.model ? { reasoningEffort: null } : {}),
            });
          }}
          triggerTestId={`drawer-agent-model-select-${agent.handle}`}
        />
      ) : null}
      {modelOptions.length > 0 && showReasoning ? (
        <span
          aria-hidden="true"
          className="text-xxs max-[899px]:text-xs pointer-coarse:text-xs text-slate-400 dark:text-slate-500"
        >
          ·
        </span>
      ) : null}
      {showReasoning ? (
        <InlineMenuSelect
          displayLabel={
            reasoningValue
              ? reasoningEffortLabel(reasoningValue)
              : "Default reasoning"
          }
          selectedKey={reasoningValue ?? DEFAULT_MENU_KEY}
          options={reasoningMenuOptions}
          hint={efforts.some((option) => option.id === "persistent") ? PERSISTENT_REASONING_HINT : undefined}
          ariaLabel={`Reasoning for @${agent.handle}`}
          disabled={saving}
          onSelect={(key) => save({ reasoningEffort: efforts.find((option) => option.id === key)?.id ?? null })}
          triggerTestId={`drawer-agent-reasoning-select-${agent.handle}`}
        />
      ) : null}
    </span>
  );
}

const RUNTIME_HEALTHY_STATES = new Set(["ready", "online", "healthy"]);
const RUNTIME_BOOTING_STATES = new Set(["booting", "starting", "pending"]);
const RUNTIME_DOWN_STATES = new Set(["offline", "expired", "stopped", "error"]);

function runtimeStatusMeta(rawStatus: string): {
  status: string;
  healthy: boolean;
  dotColor: string;
} {
  const status = rawStatus.toLowerCase();
  const healthy = RUNTIME_HEALTHY_STATES.has(status);
  const dotColor = healthy
    ? "#57c06a"
    : RUNTIME_BOOTING_STATES.has(status)
      ? "#e0a53a"
      : RUNTIME_DOWN_STATES.has(status)
        ? "#e5706b"
        : "#8b9096";
  return { status, healthy, dotColor };
}

function runtimeKindLabel(kind: ParticipantRuntimeInfo["kind"]): string {
  return kind === "native"
    ? "Native"
    : kind === "dedicated"
      ? "Dedicated"
      : "Shared";
}

// Header for a runtime group — rendered only when the conversation spans more
// than one machine (real topology). Identity + kind badge + health dot; a
// status word only when something is wrong.
function RuntimeGroupHeader({
  runtime,
  agentCount,
  onOpen,
}: {
  runtime: ParticipantRuntimeInfo;
  agentCount: number;
  onOpen?: (runtimeId: string) => void;
}) {
  const Icon = runtime.kind === "native" ? Cpu : Cube;
  const { status, healthy, dotColor } = runtimeStatusMeta(runtime.status);
  const detail =
    runtime.kind === "native" ? "this machine" : runtime.resourcesSummary;
  const Container: "button" | "div" = onOpen ? "button" : "div";
  return (
    <Container
      {...(onOpen
        ? {
            type: "button" as const,
            onClick: () => onOpen(runtime.id),
            "aria-label": `Open ${runtime.label} on the Machines page`,
          }
        : {})}
      className={`flex w-full items-start gap-2 pb-0.5 pt-2.5 text-left ${
        onOpen
          ? "group cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 max-[899px]:min-h-11 pointer-coarse:min-h-11 hover:bg-slate-100/70 dark:hover:bg-white/[0.05]"
          : ""
      }`}
      data-testid="participants-runtime-group"
    >
      <Icon
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <Text
            as="span"
            variant="caption"
            tone="secondary"
            className="min-w-0 truncate text-xxs max-[899px]:text-xs pointer-coarse:text-xs font-medium"
          >
            {runtime.label}
          </Text>
          <span className={QUIET_TAG_CLASS}>
            {runtimeKindLabel(runtime.kind)}
            {runtime.kind === "shared" && agentCount > 1
              ? ` · ${agentCount}`
              : ""}
          </span>
          <span
            aria-hidden="true"
            className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          {!healthy && status !== "unknown" ? (
            <Text
              as="span"
              variant="caption"
              tone="muted"
              className="shrink-0 text-3xs"
            >
              {status}
            </Text>
          ) : null}
          {onOpen ? (
            <NavArrowRight
              className="h-3 w-3 shrink-0 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 dark:text-slate-500"
              aria-hidden="true"
            />
          ) : null}
        </div>
        {detail ? (
          <Text
            as="div"
            variant="caption"
            tone="muted"
            className="truncate text-3xs"
          >
            {detail}
          </Text>
        ) : null}
      </div>
    </Container>
  );
}

// The quiet single-machine footer: when every agent shares one box, the roster
// doesn't need per-agent machine chrome — one line at the bottom says where
// everything runs. (Becomes the deep-link into the runtime view next.)
function MachineFooter({
  runtime,
  agentCount,
  onOpen,
}: {
  runtime: ParticipantRuntimeInfo;
  agentCount: number;
  onOpen?: (runtimeId: string) => void;
}) {
  const Icon = runtime.kind === "native" ? Cpu : Cube;
  const { status, healthy } = runtimeStatusMeta(runtime.status);
  const Container: "button" | "div" = onOpen ? "button" : "div";
  return (
    <Container
      {...(onOpen
        ? {
            type: "button" as const,
            onClick: () => onOpen(runtime.id),
            "aria-label": `Open ${runtime.label} on the Machines page`,
          }
        : {})}
      className={`mt-1.5 flex w-full items-center gap-1.5 border-t border-slate-200/70 pt-2 text-left dark:border-[color:var(--color-studio-dark-divider)] ${
        onOpen ? "group cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 max-[899px]:min-h-11 pointer-coarse:min-h-11" : ""
      }`}
      data-testid="participants-machine-footer"
    >
      <Icon
        className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500"
        aria-hidden="true"
      />
      <Text
        as="span"
        variant="caption"
        tone="muted"
        className={`min-w-0 truncate text-xxs max-[899px]:text-xs pointer-coarse:text-xs ${
          onOpen
            ? "group-hover:text-slate-700 dark:group-hover:text-slate-200"
            : ""
        }`}
      >
        {agentCount > 1 ? "All on " : "On "}
        {runtime.label} · {runtimeKindLabel(runtime.kind).toLowerCase()}
        {runtime.kind === "native" ? " · this machine" : ""}
      </Text>
      {!healthy && status !== "unknown" ? (
        <Text
          as="span"
          variant="caption"
          tone="warning"
          className="shrink-0 text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
        >
          {status}
        </Text>
      ) : null}
      {onOpen ? (
        <NavArrowRight
          className="ml-auto h-3 w-3 shrink-0 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 dark:text-slate-500"
          aria-hidden="true"
        />
      ) : null}
    </Container>
  );
}

export function ParticipantsDrawer({
  onClose,
  onOpenMachine,
  projectId,
}: {
  onClose: () => void;
  projectId?: string | null;
  /** Deep-link a machine into the Machines page; rows stay plain without it. */
  onOpenMachine?: (runtimeId: string) => void;
}) {
  const snapshot = useChatParticipantsSnapshot();
  // It lies over the workspace's right edge: toasts sit left of it.
  const toastEdgePanel = useToastEdgePanelRef<HTMLElement>(true);
  // Relative reset times ("resets in 2h 10m") go stale between snapshots, so
  // re-tick every 30s while the drawer is open. Cheap: a single interval, no
  // network. Seeded lazily so tests can render deterministically at mount.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Escape closes; the panel is docked-style (no backdrop), so this is the
  // keyboard exit alongside the header close button and the facepile toggle.
  // Deferring to defaultPrevented lets inner surfaces (menus, inputs) consume
  // Escape without also dropping the drawer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Clicking anywhere outside the drawer closes it. Skip clicks on the roster
  // facepile — it toggles on its own, so closing here would race its toggle and
  // reopen the drawer. Capture-phase pointerdown is the app-wide click-away
  // event (touch included), settling before any click handler fires.
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest('[data-testid="participants-drawer"]')) return;
      if (target.closest('[data-testid="conversation-roster"]')) return;
      // The token menus (model/reasoning) portal outside the drawer; a click
      // inside one must not be read as a click-away that closes the drawer.
      if (target.closest("[data-studio-popover]")) return;
      if (target.closest("[data-human-profile-card]")) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose]);

  const {
    humans,
    agents,
    runningAgentHandles,
    totalQueuedCount,
    editing,
    assistant,
  } = snapshot;
  const runningSet = new Set(runningAgentHandles);
  const runningCount = agents.filter((agent) =>
    runningSet.has(agent.handle),
  ).length;
  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} running`);
  if (totalQueuedCount > 0) {
    summaryParts.push(
      `${totalQueuedCount} message${totalQueuedCount === 1 ? "" : "s"} queued`,
    );
  }

  // Usage is a property of the credential, not the agent — when several agents
  // share one account, its low-headroom warning shows once, on the first agent.
  const usageShownFor = new Set<string>();

  // Cluster agents by the machine they run in (first-seen order). Agents with
  // no runtime info fall into a single unheadered group.
  const runtimeGroups: {
    key: string;
    runtime: ParticipantRuntimeInfo | null;
    agents: ParticipantAgent[];
  }[] = [];
  const runtimeGroupIndex = new Map<string, number>();
  for (const agent of agents) {
    const key = agent.runtime?.id ?? "__no_runtime__";
    const existing = runtimeGroupIndex.get(key);
    if (existing === undefined) {
      runtimeGroupIndex.set(key, runtimeGroups.length);
      runtimeGroups.push({
        key,
        runtime: agent.runtime ?? null,
        agents: [agent],
      });
    } else {
      runtimeGroups[existing].agents.push(agent);
    }
  }
  // Structure grows with the situation: one shared machine → a quiet footer;
  // several machines → per-machine group headers.
  const singleMachine =
    runtimeGroups.length === 1 && runtimeGroups[0]?.runtime != null;
  const showGroupHeaders =
    !singleMachine && runtimeGroups.some((group) => group.runtime != null);

  return (
    <aside
      ref={toastEdgePanel}
      aria-label="Conversation participants"
      data-testid="participants-drawer"
      className="absolute right-0 top-0 bottom-0 z-30 flex w-[300px] max-w-[85vw] flex-col border-l border-slate-200/70 bg-white shadow-[0_0_40px_-12px_rgba(0,0,0,0.25)] dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-panel)] dark:shadow-[0_0_40px_-12px_rgba(0,0,0,0.6)]"
    >
      <DrawerHeader
        frame="rail"
        title="In this conversation"
        actions={
          <IconButton
            variant="ghost"
            size="sm"
            onPress={onClose}
            aria-label="Close participants"
            tone="muted"
          >
            <Xmark className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        }
      />
      {summaryParts.length > 0 ? (
        <Text
          as="div"
          variant="caption"
          tone="muted"
          className="px-4 pb-1 text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
          data-testid="participants-drawer-summary"
        >
          {summaryParts.join(" · ")}
        </Text>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
        {humans.length === 0 && agents.length === 0 ? (
          <Text
            as="p"
            variant="caption"
            tone="muted"
            className="pt-6 text-center text-xs"
          >
            No one here yet.
          </Text>
        ) : null}

        {humans.length > 0 ? (
          <section aria-label="People">
            <Text
              as="div"
              variant="caption"
              tone="muted"
              className="pb-1 pt-2.5 text-xxs max-[899px]:text-xs pointer-coarse:text-xs font-medium"
            >
              People
            </Text>
            {humans.map((human) => (
              <HumanProfilePopover
                key={human.userId}
                projectId={projectId}
                userId={human.userId}
                displayName={human.label}
                className="group/participant flex min-h-11 w-full items-center gap-2.5 rounded-lg py-1.5 text-left hover:bg-slate-100 dark:hover:bg-white/[0.06]"
              >
                <HumanAvatar userId={human.userId} displayName={human.label} className="h-7 w-7 text-xxs max-[899px]:text-xs pointer-coarse:text-xs" />
                <Text
                  as="span"
                  variant="caption"
                  tone="secondary"
                  className="min-w-0 flex-1 truncate text-xs font-medium"
                >
                  {human.label}
                  {human.isSelf ? (
                    // Muted grey, a step darker on the row's slate-100 hover,
                    // where slate-600 reads 4.4:1.
                    <span className="ml-1.5 font-normal text-slate-600 group-hover/participant:text-slate-700 dark:text-slate-400">
                      you
                    </span>
                  ) : null}
                </Text>
              </HumanProfilePopover>
            ))}
          </section>
        ) : null}

        {agents.length > 0 ? (
          // People and AI share this list, so the AI section is headed AI and
          // each AI's name carries the word (docs/Brand.md, "One rule for
          // faces").
          <section aria-label="AI">
            <Text
              as="div"
              variant="caption"
              tone="muted"
              className="border-t border-slate-200/70 pb-1 pt-2.5 text-xxs max-[899px]:text-xs pointer-coarse:text-xs font-medium dark:border-[color:var(--color-studio-dark-divider)]"
            >
              {showGroupHeaders ? "Machines & AI" : "AI"}
            </Text>
            {runtimeGroups.map((group) => (
              <div key={group.key}>
                {showGroupHeaders && group.runtime ? (
                  <RuntimeGroupHeader
                    runtime={group.runtime}
                    agentCount={group.agents.length}
                    onOpen={onOpenMachine}
                  />
                ) : null}
                <div
                  className={
                    showGroupHeaders && group.runtime
                      ? "border-l border-slate-200/70 pl-2.5 dark:border-[color:var(--color-studio-dark-divider)]"
                      : ""
                  }
                >
                  {group.agents.map((agent) => {
                    const credential = notableCredentialLine(agent);
                    const isEditable = editing != null && agent.agentId != null && agent.canEditProfile === true;
                    // Read-only fallback: the same sentence, as plain text.
                    const readOnlyMeta = [
                      agent.modelLabel ?? agent.model,
                      normalizeReasoningEffort(agent.reasoningEffort)
                        ? reasoningEffortLabel(
                            normalizeReasoningEffort(
                              agent.reasoningEffort,
                            ) as AiReasoningEffort,
                          )
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const usageLive =
                      agent.subscriptionUsage != null &&
                      (agent.credentialState === "default" ||
                        agent.credentialState === "pinned");
                    // Headline headroom rides EVERY row (no dedup) so agents can
                    // be compared at a glance — and a sibling on a shared, drained
                    // credential can't look deceptively fine.
                    const remaining = usageLive
                      ? lowestRemaining(
                          agent.subscriptionUsage as ParticipantSubscriptionUsage,
                          nowMs,
                        )
                      : null;
                    // The reset-time detail rows appear only when low — and once
                    // per shared credential, on the first agent that uses it.
                    const lowWindows =
                      usageLive &&
                      agent.credentialId != null &&
                      !usageShownFor.has(agent.credentialId)
                        ? lowUsageWindows(
                            agent.subscriptionUsage as ParticipantSubscriptionUsage,
                            nowMs,
                          )
                        : [];
                    if (lowWindows.length > 0 && agent.credentialId) {
                      usageShownFor.add(agent.credentialId);
                    }
                    return (
                      <div
                        key={agent.handle}
                        className="flex items-start gap-2.5 py-1.5"
                      >
                        {/* The avatar is the agent's profile: activity + machine. */}
                        <DialogTrigger>
                          <AriaButton
                            aria-label={formatAiAccessibleName(`View profile for @${agent.handle}`)}
                            data-testid={`participants-agent-profile-${agent.handle}`}
                            className={`flex shrink-0 items-center justify-center ${AI_TILE_SHAPE_CLASS} max-[899px]:h-11 max-[899px]:w-11 pointer-coarse:h-11 pointer-coarse:w-11 outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40`}
                          >
                            {/* The shared agent face, so built-in Octo keeps its
                                tile and a custom avatar image shows here too. */}
                            <AgentAvatar
                              agent={{
                                id: agent.agentId ?? undefined,
                                handle: agent.handle,
                                displayName: agent.displayName,
                                avatarSeed: agent.avatarSeed,
                                textOnly: agent.textOnly,
                              }}
                              size="sm"
                            />
                          </AriaButton>
                          <AgentProfilePopoverCard
                            placement="bottom start"
                            projectId={projectId}
                            agentHandle={agent.handle}
                            agentId={agent.agentId}
                            agentTextOnly={agent.textOnly}
                            canEditProfile={agent.canEditProfile === true}
                            agentAvatarSeed={agent.avatarSeed}
                            displayName={agent.displayName}
                            pinnedRuntimeId={
                              agent.runtime?.kind === "dedicated"
                                ? agent.runtime.id
                                : null
                            }
                            runtimeLabel={
                              agent.runtime?.label ?? "Instafy Cloud"
                            }
                            runtimeState={agent.runtime?.status ?? "unknown"}
                            resourcesSummary={
                              agent.runtime?.resourcesSummary ?? null
                            }
                          />
                        </DialogTrigger>
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                            <Text
                              as="span"
                              variant="caption"
                              tone="secondary"
                              className="shrink-0 text-xs font-medium"
                            >
                              @{agent.handle}
                            </Text>
                            <AiTag />
                            {agent.aiLabel ? (
                              // Its model and reasoning are its engine's own.
                              <Text
                                as="span"
                                variant="caption"
                                tone="muted"
                                className="min-w-0 truncate text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
                                data-testid={`participants-agent-ai-${agent.handle}`}
                              >
                                {agent.aiLabel}
                              </Text>
                            ) : isEditable && editing ? (
                              <AgentInlineControls
                                agent={agent}
                                editing={editing}
                              />
                            ) : readOnlyMeta ? (
                              <Text
                                as="span"
                                variant="caption"
                                tone="muted"
                                className="min-w-0 truncate text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
                              >
                                {readOnlyMeta}
                              </Text>
                            ) : null}
                            {remaining != null ? (
                              <Text
                                as="span"
                                variant="caption"
                                tone={
                                  remaining <= 10
                                    ? "danger"
                                    : remaining <= USAGE_LOW_THRESHOLD
                                      ? "warning"
                                      : "muted"
                                }
                                className="shrink-0 text-xxs max-[899px]:text-xs pointer-coarse:text-xs tabular-nums"
                                data-testid="participants-agent-headroom"
                              >
                                · {remaining}% left
                              </Text>
                            ) : null}
                          </div>
                          {credential ? (
                            <Text
                              as="div"
                              variant="caption"
                              tone={credential.tone}
                              className="truncate pt-0.5 text-xxs max-[899px]:text-xs pointer-coarse:text-xs"
                            >
                              {credential.text}
                            </Text>
                          ) : null}
                          {lowWindows.length > 0 ? (
                            <LowUsageRows windows={lowWindows} nowMs={nowMs} />
                          ) : null}
                        </div>
                        {runningSet.has(agent.handle) ? (
                          <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-xxs max-[899px]:text-xs pointer-coarse:text-xs font-semibold text-primary-600 dark:text-primary-300">
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-1.5 rounded-full bg-primary-500 shadow-[0_0_5px_rgba(55,148,255,0.8)]"
                            />
                            Running
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            {singleMachine && runtimeGroups[0]?.runtime ? (
              <MachineFooter
                runtime={runtimeGroups[0].runtime}
                agentCount={runtimeGroups[0].agents.length}
                onOpen={onOpenMachine}
              />
            ) : null}
          </section>
        ) : null}
      </div>

      {assistant || editing?.onManageAgents ? (
        // Conversation-scoped controls absorbed from the composer chip: the
        // assistant switch (does AI reply here at all) and the door to agent
        // management. Anything workspace-scoped stays out of this panel.
        <div className="border-t border-slate-200/70 px-4 py-2.5 dark:border-[color:var(--color-studio-dark-divider)]">
          {assistant ? (
            <Toggle
              size="sm"
              label="Assistant replies here"
              description={assistant.hint ?? undefined}
              isSelected={assistant.enabled}
              onChange={assistant.onToggle}
              data-testid="participants-assistant-toggle"
            />
          ) : null}
          {editing?.onManageAgents ? (
            <button
              type="button"
              onClick={editing.onManageAgents}
              data-testid="participants-manage-agents"
              className="group mt-1.5 flex w-full items-center gap-1 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 max-[899px]:min-h-11 pointer-coarse:min-h-11"
            >
              <Text
                as="span"
                variant="caption"
                tone="muted"
                className="text-xxs max-[899px]:text-xs pointer-coarse:text-xs group-hover:text-slate-700 dark:group-hover:text-slate-200"
              >
                Manage agents
              </Text>
              <NavArrowRight
                className="h-3 w-3 text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
            </button>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
