import { useStudioEditorDismissal } from "../../../navigation/useStudioEditorDismissal";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChatBubble, Clock, EditPencil, MoreHoriz, NavArrowDown, Pause, Play, Trash } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { Button, IconButton } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { Input } from "../../../components/Input";
import { Select } from "../../../components/Select";
import { getDefaultAssistantHandle, normalizeAgentHandle } from "../../../assistants/localBuiltInAssistantCatalog";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { isRecord } from "../../../utils/isRecord";
import { SegmentedControl } from "../../../components/SegmentedControl";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { SettingsFormActions } from "../../../components/SettingsFormActions";
import { SettingsFormLayout } from "../../../components/SettingsFormLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { MobileFocusDialog } from "../../../components/aria/MobileFocusDialog";
import { useBreakpoint } from "../../../hooks/useBreakpoint";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { StudioMenu, StudioMenuItem, StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { STUDIO_MENU_NATIVE_ROW_CLASS } from "../../../components/aria/studioMenuStyles";
import { MenuItemContent } from "../../../components/MenuItemContent";
import { Text } from "../../../components/Text";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Textarea } from "../../../components/Textarea";
import { Checkbox } from "../../../components/Checkbox";
import { SettingsShell } from "./SettingsShell";
import {
  controllerClient,
  type ControllerAutomation,
  type ControllerAutomationRuntimeMode,
  type ControllerAutomationScheduleKind,
  type ControllerAutomationStatus,
} from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { textTones } from "../../../styles/typography";
import { useProjects } from "../../../projects/useProjects";
import { useOptionalProjectAccess } from "../../../projects/ProjectAccessProvider";
import { useAuth } from "../../../providers/AuthProvider";
import { stopConversationJobs } from "../../../services/runtimeController/conversationStop";
import { ControllerApiError } from "../../../services/runtimeController/core";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { AutomationIntervalField, INTERVAL_HOURS_ERROR, isWholeHours } from "./AutomationIntervalField";
import { AutomationRunHistoryProvider, AutomationRunStatus, automationRunHistoryKey } from "./AutomationRunStatus";
import { AutomationConnections } from "./AutomationConnections";
import { DeleteAutomationDialog } from "./DeleteAutomationDialog";
import {
  AUTOMATIONS_QUICK_REFRESH_MS,
  getAutomationScheduleLabel,
  getAutomationsRefreshDelay,
  isAutomationLaunching,
  isOneTimeRunAhead,
  isOneTimeScheduleOver,
} from "./automationRunPresentation";
import {
  LIST_ROW_FOCUS_WITHIN_RING,
  LIST_ROW_SURFACE_BASE,
  DRAWER_LIST_ROW_META_CLASS,
  DRAWER_LIST_ROW_TEXT_CLASS,
  listRowSurfaceToneClassName,
} from "../../../components/listRowStyles";

type AutomationDraft = {
  id?: string;
  name: string;
  promptText: string;
  scheduleKind: ControllerAutomationScheduleKind;
  runAtLocal: string;
  intervalHours: number;
  byDay: string[];
  byHour: number;
  byMinute: number;
  timezone: string;
  runtimeMode: ControllerAutomationRuntimeMode;
  runtimeProvider: string;
  silentWhenNothingToReport: boolean;
  maxSkippedRuns: number;
  stopWhenResolved: boolean;
  agentHandle: string | null;
  enabled: boolean;
};

const FIXED_SCHEDULE = { maxSkippedRuns: 0, stopWhenResolved: false };

const WEEK_DAYS: Array<{ code: string; label: string; name: string }> = [
  { code: "mo", label: "Mo", name: "Monday" },
  { code: "tu", label: "Tu", name: "Tuesday" },
  { code: "we", label: "We", name: "Wednesday" },
  { code: "th", label: "Th", name: "Thursday" },
  { code: "fr", label: "Fr", name: "Friday" },
  { code: "sa", label: "Sa", name: "Saturday" },
  { code: "su", label: "Su", name: "Sunday" },
];
const WORKDAYS = ["mo", "tu", "we", "th", "fr"];

// The machine an automation runs on (its runtime mode): the editor's
// "Machine" choice and the automation's row. In automations.rs, auto takes a
// machine already running for the space, of the automation's provider when it
// names one; with none running it starts one of that provider or of the
// default one (a self-hosted one cannot be started, so that run fails).
// Hosted starts or reuses a machine of that provider or of the default one,
// and refuses a self-hosted provider. Existing names no machine and reads no
// provider: dispatch.rs gives the run the controller's runtime preference, the
// machine selected in Machines ("Use this machine"; the owner's own selection
// comes first). The controller keeps that selection only in memory, so a
// restart loses it, and clears it when its machine is removed, is off and no
// message can start it, or failed to start and left a lease that still reads
// as a start. When the selected machine can't start, another one that is up
// takes the run; without a selection the run is queued unpinned and the
// space's default machine may be started for it. So the choice is "Default":
// not "Selected", which a screen reader announces like the radio's own state
// and which promised a pin that does not hold, nor "Like chat", since the
// Studio names a machine for a chat message itself (a ready one when none is
// selected). The choices stay one or two words: three to a row fit a 320px
// phone's editor, about 72px a label.
const MACHINE_LABELS: Record<
  ControllerAutomationRuntimeMode,
  { choice: string; row: string; ariaLabel?: string }
> = {
  auto: { choice: "Any", row: "Any machine" },
  hosted: { choice: "Hosted", row: "Hosted machine" },
  existing: {
    choice: "Default",
    row: "Default machine",
    ariaLabel:
      "Default machine: the one selected in Machines when it runs, or the space's default when none is",
  },
};

/**
 * The machine an automation's row names. Auto and hosted take only machines
 * of the automation's provider when it names one (select_viable_runtime_id and
 * ensure_runtime_for_automation in automations.rs), so the provider names the
 * machine; existing never reads it. Provider ids compare as the controller's
 * provider_id_key does; "Hosted machine" is only the canonical Instafy Cloud
 * id, since a configured provider may take an instafy-cloud-* name.
 */
function automationMachineRowLabel(
  automation: Pick<ControllerAutomation, "runtimeMode" | "runtimeProvider">,
): string {
  const labels = MACHINE_LABELS[automation.runtimeMode] ?? MACHINE_LABELS.auto;
  const provider = automation.runtimeProvider?.trim() ?? "";
  if (automation.runtimeMode === "existing" || !provider) {
    return labels.row;
  }
  const providerKey = provider.toLowerCase().replace(/[\s_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (providerKey === "self_hosted") {
    return "Self-hosted machine";
  }
  if (providerKey === "instafy_cloud") {
    return "Hosted machine";
  }
  return `${provider} machine`;
}

function localTimezone(): string {
  try {
    if (typeof Intl !== "undefined") {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (typeof tz === "string" && tz.trim()) {
        return tz.trim();
      }
    }
  } catch {
    // ignore
  }
  return "UTC";
}

const SUPPORT_INTAKE_LABELS = {
  unconfigured: "Intake not configured",
  disabled: "Intake disabled",
  enabled: "Intake enabled",
  retired: "Intake retired",
} satisfies Record<NonNullable<ControllerAutomation["supportIntake"]>, string>;

function formatSchedule(automation: ControllerAutomation): string {
  if (automation.scheduleKind === "once") {
    return "Once";
  }
  if (automation.scheduleKind === "weekly") {
    // The controller keeps the days in the alphabet's order.
    const days = WEEK_DAYS.filter((day) => automation.byDay.includes(day.code));
    const dayLabel = days.length > 0 ? days.map((day) => day.code.toUpperCase()).join(" ") : "WEEKLY";
    const hour = typeof automation.byHour === "number" ? automation.byHour : 9;
    const minute = typeof automation.byMinute === "number" ? automation.byMinute : 0;
    const padded = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return `${dayLabel} ${padded} (${automation.timezone || "UTC"})`;
  }
  const interval = automation.intervalHours && automation.intervalHours > 0 ? automation.intervalHours : 24;
  return `Every ${interval}h`;
}

function formatWhen(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  try {
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) {
      return raw;
    }
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return raw;
  }
}

function formatDateTimeLocalInTimeZone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      // Not hour12: false, which some browsers read as 24:00 for midnight.
      hourCycle: "h23",
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const year = get("year");
    const month = get("month");
    const day = get("day");
    const hour = get("hour");
    const minute = get("minute");
    const second = get("second");
    if (year && month && day && hour && minute && second) {
      return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
    }
  } catch {
    // ignore
  }

  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// An empty value selects the default. Multiple targets cannot choose one next check.
function savedAgentHandle(automation: ControllerAutomation): string | null {
  const selection = automation.metadata.agentSelection;
  if (!isRecord(selection)) return "";
  const handles = Array.isArray(selection.mentions) && selection.mentions.length ? selection.mentions : selection.active;
  if (!Array.isArray(handles) || !handles.length) return "";
  return handles.length === 1 && typeof handles[0] === "string" ? normalizeAgentHandle(handles[0]) : null;
}

function draftFromAutomation(automation: ControllerAutomation): AutomationDraft {
  const timezone = automation.timezone?.trim() || localTimezone();
  const runAtSource = automation.runAt ?? automation.nextRunAt ?? null;
  const runAtLocal = runAtSource
    ? formatDateTimeLocalInTimeZone(new Date(runAtSource), timezone)
    : formatDateTimeLocalInTimeZone(new Date(Date.now() + 60 * 60 * 1000), timezone);
  return {
    id: automation.id,
    name: automation.name,
    promptText: automation.promptText,
    scheduleKind: automation.scheduleKind,
    runAtLocal,
    intervalHours: automation.intervalHours ?? 24,
    // Only a weekly automation has days.
    byDay: automation.byDay.length > 0 ? automation.byDay : WORKDAYS,
    byHour: automation.byHour ?? 9,
    byMinute: automation.byMinute ?? 0,
    timezone,
    runtimeMode: automation.runtimeMode,
    runtimeProvider: automation.runtimeProvider ?? "",
    silentWhenNothingToReport: automation.silentWhenNothingToReport,
    maxSkippedRuns: automation.maxSkippedRuns ?? 0,
    stopWhenResolved: automation.stopWhenResolved ?? false,
    agentHandle: savedAgentHandle(automation),
    enabled: automation.status === "active",
  };
}

function emptyDraft(): AutomationDraft {
  const timezone = localTimezone();
  return {
    name: "",
    promptText: "",
    scheduleKind: "weekly",
    runAtLocal: formatDateTimeLocalInTimeZone(new Date(Date.now() + 60 * 60 * 1000), timezone),
    intervalHours: 24,
    byDay: WORKDAYS,
    byHour: 9,
    byMinute: 0,
    timezone,
    runtimeMode: "auto",
    runtimeProvider: "",
    silentWhenNothingToReport: false,
    ...FIXED_SCHEDULE,
    agentHandle: "",
    enabled: true,
  };
}

/** As long as the chat's own Stop waits for its answer (CHAT_RUN_STOP_TIMEOUT_MS). */
const RUN_STOP_LIMIT_MS = 20_000;

/** Stops the jobs and says whether it did. No answer in time counts as no. */
function stopRunInTime(conversationId: string, jobIds: string[]): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), RUN_STOP_LIMIT_MS);
  });
  return Promise.race([stopConversationJobs(conversationId, jobIds).then(({ ok }) => ok, () => false), late])
    .finally(() => clearTimeout(timer));
}

export function AutomationsPanel() {
  const { activeProjectId } = useProjects();
  const { user } = useAuth();
  return <ProjectAutomationsPanel key={`${user?.id}:${activeProjectId}`} activeProjectId={activeProjectId} userId={user?.id ?? null} />;
}

function ProjectAutomationsPanel({ activeProjectId, userId }: { activeProjectId: string | null; userId: string | null }) {
  const fieldId = useId();
  const access = useOptionalProjectAccess();
  const canDraftReports = userId && activeProjectId && access?.effectiveProjectRole === "owner" && access.canWriteProject;
  const { openConversationTab, requestUrlPush } = useWorkspaceTabs();
  const { createConversation, resolveConversationByController } = useConversations();
  const { showStatus } = useStatus();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["project-automations", userId, activeProjectId] as const, [userId, activeProjectId]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const automationsQuery = useQuery({
    queryKey,
    enabled: Boolean(userId && activeProjectId),
    staleTime: 0,
    queryFn: async ({ signal }) => {
      try {
        const data = await controllerClient.automations.listForProject({ projectId: activeProjectId!, signal });
        if (!data) throw new Error("Unable to load automations. Check your connection and try again.");
        return data;
      } catch (error) {
        if (!signal.aborted && error instanceof ControllerApiError && [401, 403, 404].includes(error.status)) {
          // Remove revoked records from the cache too: a later network failure
          // must never make the previously authorized list visible again.
          queryClient.setQueryData(queryKey, []);
        }
        throw error;
      }
    },
    refetchInterval: ({ state }) => getAutomationsRefreshDelay(state.data ?? []),
    // The interval rests while nobody uses the page, and this catches up.
    refetchOnWindowFocus: true,
  });
  const loading = automationsQuery.isFetching;
  const errorStatus = automationsQuery.error instanceof ControllerApiError ? automationsQuery.error.status : null;
  const loadError = !automationsQuery.error ? null
    : errorStatus === 401 ? "Your session needs to be refreshed. Try again."
    : errorStatus === 403 ? "You no longer have access to these automations."
    : errorStatus === 404 ? "These automations are no longer available."
    : automationsQuery.data === undefined ? "Couldn't load automations. Try again."
    : automationsQuery.data.length > 0 ? "Couldn't refresh automations. Your saved list is still shown."
    : "Couldn't refresh automations. Try again.";
  const automations = useMemo(
    () => automationsQuery.data ?? [],
    [automationsQuery.data],
  );
  // A list that is read every few seconds while a run starts doesn't say so each time.
  const quickRefresh = getAutomationsRefreshDelay(automations) === AUTOMATIONS_QUICK_REFRESH_MS;
  const [pendingDelete, setPendingDelete] = useState<{ id: string; stopRun: boolean } | null>(null);
  const deleting = automations.find(({ id }) => id === pendingDelete?.id) ?? null;
  useEffect(() => {
    // Deleted elsewhere, or no longer ours to see: the question doesn't come back with the list.
    if (!deleting) setPendingDelete(null);
  }, [deleting]);
  const [editorOpen, setEditorOpen] = useState(false);
  const desktopEditor = useBreakpoint("sm", { freeze: editorOpen });
  const [draft, setDraft] = useState<AutomationDraft>(() => emptyDraft());
  const [saving, setSaving] = useState(false);
  const initialDraft = useRef(draft);
  const closeEditor = useCallback(() => setEditorOpen(false), []);
  const dismissEditor = useStudioEditorDismissal({
    isOpen: editorOpen,
    isDirty: JSON.stringify({ ...draft, byDay: [...draft.byDay].sort() }) !==
      JSON.stringify({ ...initialDraft.current, byDay: [...initialDraft.current.byDay].sort() }),
    isPending: saving,
    label: "automation editor",
    onDiscard: closeEditor,
  });

  const { refetch } = automationsQuery;
  const refresh = useCallback(async () => {
    if (activeProjectId && mountedRef.current) {
      await refetch();
    }
  }, [activeProjectId, refetch]);

  const sortedAutomations = useMemo(() => {
    return [...automations].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  }, [automations]);

  const openCreate = (kind: "weekly" | "event") => {
    const next = { ...emptyDraft(), scheduleKind: kind, enabled: kind !== "event" };
    initialDraft.current = next;
    setDraft(next);
    setEditorOpen(true);
  };

  const openEdit = (automation: ControllerAutomation) => {
    const next = draftFromAutomation(automation);
    initialDraft.current = next;
    setDraft(next);
    setEditorOpen(true);
  };

  // A one-time automation that is over is off, and its old time can't turn it on again. A new
  // schedule does, so setting one ticks the box. The person can still clear it.
  const changeSchedule = (change: Partial<Pick<AutomationDraft, "scheduleKind" | "runAtLocal">>) => {
    const opened = initialDraft.current;
    const isOver = opened.id !== undefined && opened.scheduleKind === "once" && !opened.enabled &&
      opened.runAtLocal <= formatDateTimeLocalInTimeZone(new Date(), opened.timezone);
    const hasOldTime = (edited: AutomationDraft) =>
      edited.scheduleKind === "once" && edited.runAtLocal === opened.runAtLocal;
    setDraft((prev) => {
      const next = { ...prev, ...change };
      if (next.scheduleKind === "once") Object.assign(next, FIXED_SCHEDULE);
      return isOver && hasOldTime(next) !== hasOldTime(prev) ? { ...next, enabled: !hasOldTime(next) } : next;
    });
  };

  const openThread = (automation: ControllerAutomation) => {
    const threadId = automation.conversationId;
    if (!threadId) return;
    // An automation names its thread by the controller's ID. The page may know
    // that chat by an ID of its own, as one that a live message brought, or
    // not yet at all: a new automation's thread comes with the next chat list.
    const thread = resolveConversationByController(threadId) ?? createConversation({
      localId: threadId,
      controllerId: threadId,
      title: automation.name,
      visibility: automation.resultVisibility === "team" ? "public" : "private",
      threadKind: "automation",
      select: false,
    });
    if (thread.lifecycleStatus === "deleted") {
      showStatus("This thread is in the Trash. Restore it in Chats to open it.", "warning", 5000);
      return;
    }
    // Explicit user navigation must supersede the currently routed panel.
    requestUrlPush();
    openConversationTab(thread.localId, { fallbackConversation: thread });
  };

  const editing = editorOpen && draft.id ? automations.find(({ id }) => id === draft.id) : null;
  const supportIntake = editing?.supportIntake;
  const eventDraft = draft.scheduleKind === "event";
  const eventBased = eventDraft || Boolean(supportIntake);
  const ownPrompt = editing?.mode === "prompt" && editing.resultVisibility === "private" &&
    userId && editing.userId === userId && editing.projectId === activeProjectId;
  const agents = useQuery({
    queryKey: ["automation-agents", userId, activeProjectId],
    enabled: Boolean(editorOpen && !eventBased && userId && activeProjectId),
    queryFn: async () => {
      const result = await controllerClient.agents.list({ projectId: activeProjectId });
      return result.success ? result.agents : [];
    },
  }).data ?? [];
  const defaultHandle = getDefaultAssistantHandle();
  const agent = draft.agentHandle === null ? undefined
    : agents.find(({ handle }) => handle.toLowerCase() === (draft.agentHandle || defaultHandle));
  const otherAgents = agents.filter(({ handle }) => handle.toLowerCase() !== defaultHandle);
  const chooseAgent = !eventBased && !draft.id && otherAgents.length > 0;
  const agentCanAdjust = agent && !turnEngineAgentAiOf(agent.provider);
  // Owners can revoke a saved allowance even if the agent is unavailable.
  const quietRepeat = !eventBased && (!draft.id || ownPrompt) && draft.silentWhenNothingToReport &&
    (draft.scheduleKind === "hourly" || draft.scheduleKind === "weekly") && draft.agentHandle !== null;

  const isSavedEventDraft = (item: ControllerAutomation) =>
    item.scheduleKind === "event" && item.mode === "prompt" && item.resultVisibility === "private" &&
    item.userId === userId && item.projectId === activeProjectId && item.status === "paused" &&
    !item.supportIntake && item.nextRunAt === null && item.conversationId === null;

  const persistDraft = async () => {
    if (!activeProjectId || (eventDraft && !canDraftReports)) {
      return;
    }
    const name = draft.name.trim();
    if (!name) {
      showStatus("Name is required.", "error", 3500);
      return;
    }
    const promptText = draft.promptText.trim();
    if (!promptText) {
      showStatus("Prompt is required.", "error", 3500);
      return;
    }
    if (!supportIntake && draft.scheduleKind === "hourly" && !isWholeHours(draft.intervalHours)) {
      showStatus(INTERVAL_HOURS_ERROR, "error", 5000);
      return;
    }
    if (!supportIntake && draft.scheduleKind === "weekly" && draft.byDay.length === 0) {
      showStatus("Choose at least one day.", "error", 5000);
      return;
    }
    const timezone = draft.timezone.trim() || "UTC";
    // A one-time run keeps the time it had unless the person changed it or turns the run back on.
    // The controller takes only a time to come, so sending the old one of a finished run refused
    // every other edit of it.
    const before = initialDraft.current;
    const setsRunAt = !supportIntake && draft.scheduleKind === "once" && (
      !draft.id || before.scheduleKind !== "once" || draft.runAtLocal !== before.runAtLocal ||
      draft.timezone !== before.timezone || (draft.enabled && !before.enabled)
    );
    if (setsRunAt && draft.runAtLocal <= formatDateTimeLocalInTimeZone(new Date(), timezone)) {
      showStatus("Choose a time that hasn't passed yet.", "error", 5000);
      return;
    }
    // Whether it runs is sent only with a change to it: a one-time run can have finished while the
    // editor was open, and "active" would start it again.
    const setsStatus = draft.enabled !== before.enabled || draft.scheduleKind !== before.scheduleKind || setsRunAt;
    setSaving(true);
    try {
      const runtimeProvider = draft.runtimeProvider.trim() || null;
      const status: ControllerAutomationStatus = draft.enabled ? "active" : "paused";

      // A stale editor must not overwrite an owner's later timing choice.
      const permissions = !draft.id || ownPrompt ? {
        ...(draft.maxSkippedRuns !== before.maxSkippedRuns && { maxSkippedRuns: draft.maxSkippedRuns }),
        ...(draft.stopWhenResolved !== before.stopWhenResolved && { stopWhenResolved: draft.stopWhenResolved }),
      } : {};
      let saved: ControllerAutomation | null = null;
      if (draft.id && eventBased) {
        // Support checks the exact prompt, including any final newline.
        const rename = name !== before.name.trim();
        const editPrompt = draft.promptText !== before.promptText;
        if (!rename && !editPrompt) {
          setEditorOpen(false);
          return;
        }
        const updated = await controllerClient.automations.update({
          automationId: draft.id,
          ...(rename ? { name } : {}),
          ...(editPrompt ? { promptText: draft.promptText } : {}),
        });
        if (updated?.id !== draft.id || (rename && updated.name !== name) ||
          (editPrompt && updated.promptText !== draft.promptText) ||
          (eventDraft && !isSavedEventDraft(updated))) {
          await queryClient.invalidateQueries({ queryKey, exact: true });
          throw new Error("Couldn’t confirm the save. Check the automation before editing again.");
        }
      } else if (draft.id) {
        saved = await controllerClient.automations.update({
          ...permissions,
          automationId: draft.id,
          name,
          promptText,
          scheduleKind: draft.scheduleKind,
          runAt: setsRunAt ? draft.runAtLocal : undefined,
          intervalHours: draft.scheduleKind === "hourly" ? draft.intervalHours : null,
          byDay: draft.scheduleKind === "weekly" ? draft.byDay : null,
          byHour: draft.scheduleKind === "weekly" ? draft.byHour : null,
          byMinute: draft.scheduleKind === "weekly" ? draft.byMinute : null,
          timezone,
          runtimeMode: draft.runtimeMode,
          runtimeProvider,
          silentWhenNothingToReport: draft.silentWhenNothingToReport,
          status: setsStatus ? status : undefined,
        });
      } else if (eventDraft) {
        const created = await controllerClient.automations.create({
          projectId: activeProjectId, name, promptText, scheduleKind: "event", status: "paused",
        });
        if (!created?.id || !isSavedEventDraft(created) || created.name !== name || created.promptText !== promptText) {
          await queryClient.invalidateQueries({ queryKey, exact: true });
          throw new Error("Couldn’t confirm the draft. Check Automations before saving again.");
        }
      } else {
        saved = await controllerClient.automations.create({
          ...permissions,
          ...(draft.agentHandle && { metadata: { agentSelection: { active: [draft.agentHandle] } } }),
          projectId: activeProjectId,
          name,
          promptText,
          scheduleKind: draft.scheduleKind,
          runAt: setsRunAt ? draft.runAtLocal : undefined,
          intervalHours: draft.scheduleKind === "hourly" ? draft.intervalHours : null,
          byDay: draft.scheduleKind === "weekly" ? draft.byDay : null,
          byHour: draft.scheduleKind === "weekly" ? draft.byHour : null,
          byMinute: draft.scheduleKind === "weekly" ? draft.byMinute : null,
          timezone,
          runtimeMode: draft.runtimeMode,
          runtimeProvider,
          silentWhenNothingToReport: draft.silentWhenNothingToReport,
          status,
        });
      }

      await queryClient.invalidateQueries({ queryKey, exact: true });
      if (!mountedRef.current) return;
      setEditorOpen(false);
      // Older controllers may accept creation and silently ignore new fields.
      // Refresh and close so retrying the form cannot create a duplicate.
      if (permissions.stopWhenResolved !== undefined && saved?.stopWhenResolved !== permissions.stopWhenResolved) {
        showStatus("Couldn’t confirm the automatic pause. Check the schedule in Automations.", "warning", 6000);
      } else if (permissions.maxSkippedRuns !== undefined && saved?.maxSkippedRuns !== permissions.maxSkippedRuns) {
        showStatus("Couldn’t confirm the skip limit. Check the schedule in Automations.", "warning", 6000);
      } else if (!draft.id && draft.agentHandle && (!saved || savedAgentHandle(saved) !== draft.agentHandle)) {
        showStatus("Couldn’t confirm the selected agent. Check the schedule in Automations.", "warning", 6000);
      } else {
        showStatus(eventDraft ? "Private draft saved." : "Automation saved.", "success", 2500);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message || "Unable to save automation.", "error", 6000);
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async (automation: ControllerAutomation) => {
    try {
      await controllerClient.automations.runNow({ automationId: automation.id });
      await queryClient.invalidateQueries({ queryKey, exact: true });
      if (!mountedRef.current) return;
      showStatus("Automation queued.", "success", 2500);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message || "Unable to run automation.", "error", 6000);
    }
  };

  const handleTogglePause = async (automation: ControllerAutomation) => {
    const nextStatus: ControllerAutomationStatus = automation.status === "paused" ? "active" : "paused";
    if (nextStatus === "active" && !automation.supportIntake && isOneTimeScheduleOver(automation)) {
      // Its time passed while this menu was on the screen.
      showStatus("Its time has passed. Run it now, or edit it to choose a new time.", "error", 5000);
      return;
    }
    try {
      const updated = await controllerClient.automations.update({
        automationId: automation.id,
        status: nextStatus,
      });
      await queryClient.invalidateQueries({ queryKey, exact: true });
      if (!mountedRef.current) return;
      if (automation.supportIntake && (updated?.id !== automation.id || updated.status !== nextStatus)) {
        showStatus("Couldn’t confirm the change. Check the automation status.", "error", 6000);
        return;
      }
      showStatus(nextStatus === "paused" ? "Automation paused." : "Automation resumed.", "success", 2500);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message || "Unable to update automation.", "error", 6000);
    }
  };

  const openDelete = (automation: ControllerAutomation) => {
    setPendingDelete({ id: automation.id, stopRun: true });
    // Whether a run still works decides what the dialog offers.
    void queryClient.invalidateQueries({ queryKey: automationRunHistoryKey(userId, activeProjectId), exact: true });
  };

  const handleDelete = async (automation: ControllerAutomation, jobIds: string[]) => {
    setPendingDelete(null);
    try {
      // The automation first, so that its schedule starts nothing in between.
      if (!await controllerClient.automations.delete({ automationId: automation.id })) {
        throw new Error("Couldn't delete the automation. Try again.");
      }
      // Its row goes now, however long the stop takes.
      const refreshed = queryClient.invalidateQueries({ queryKey, exact: true });
      if (jobIds.length > 0 && automation.conversationId && !await stopRunInTime(automation.conversationId, jobIds)) {
        // Also on another screen: nothing else there says that the run goes on.
        showStatus("Automation deleted, but its run is still going. You can stop it in its thread.", "error", 6000);
        return;
      }
      await refreshed;
      if (!mountedRef.current) return;
      showStatus("Automation deleted.", "success", 2500);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message || "Unable to delete automation.", "error", 6000);
    }
  };

  // Reveal saved overrides on open. Editing the draft should leave the disclosure alone.
  const opened = initialDraft.current;
  const showAdvanced = opened.runtimeMode !== "auto" || Boolean(opened.runtimeProvider.trim()) ||
    opened.maxSkippedRuns > 0 || opened.stopWhenResolved;
  const scheduledSettings = !eventBased && (
    <>
      <div className="space-y-3">
        <SegmentedControl<ControllerAutomationScheduleKind>
          label={`Schedule · ${draft.timezone.trim() || "UTC"}`}
          isDisabled={saving}
          value={draft.scheduleKind}
          onChange={(value) => changeSchedule({ scheduleKind: value })}
          options={[
            { value: "once", label: "Once" },
            { value: "weekly", label: "Weekly" },
            { value: "hourly", label: "Interval" },
          ]}
        />
        {draft.scheduleKind === "once" ? (
          <Field label="Run at" htmlFor={`${fieldId}-run-at`}>
            <Input
              id={`${fieldId}-run-at`}
              type="datetime-local"
              value={draft.runAtLocal}
              step={1}
              onChange={(e) => changeSchedule({ runAtLocal: e.target.value })}
              data-testid="automation-runat-input"
            />
          </Field>
        ) : draft.scheduleKind === "weekly" ? (
          <fieldset className="min-w-0 space-y-3">
            <legend className="sr-only">Weekly schedule</legend>
            <div className="flex flex-wrap items-center gap-2">
              {WEEK_DAYS.map((day) => {
                const active = draft.byDay.includes(day.code);
                return (
                  <Button
                    key={day.code}
                    aria-pressed={active}
                    aria-label={day.name}
                    isDisabled={saving}
                    variant={active ? "secondary" : "ghost"}
                    size="xs"
                    radius="full"
                    onPress={() => {
                      setDraft((prev) => {
                        const next = new Set(prev.byDay);
                        if (next.has(day.code)) {
                          next.delete(day.code);
                        } else {
                          next.add(day.code);
                        }
                        return { ...prev, byDay: Array.from(next) };
                      });
                    }}
                  >
                    {day.label}
                  </Button>
                );
              })}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Hour (0-23)" htmlFor={`${fieldId}-hour`}>
                <Input
                  id={`${fieldId}-hour`}
                  type="number"
                  min={0}
                  max={23}
                  value={draft.byHour}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, byHour: Number(e.target.value) }))
                  }
                  data-testid="automation-byhour-input"
                />
              </Field>
              <Field label="Minute (0-59)" htmlFor={`${fieldId}-minute`}>
                <Input
                  id={`${fieldId}-minute`}
                  type="number"
                  min={0}
                  max={59}
                  value={draft.byMinute}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, byMinute: Number(e.target.value) }))
                  }
                  data-testid="automation-byminute-input"
                />
              </Field>
            </div>
          </fieldset>
        ) : (
          <AutomationIntervalField
            id={`${fieldId}-interval`}
            projectId={activeProjectId}
            userId={userId}
            agent={agent}
            maySkip={draft.maxSkippedRuns > 0 || draft.stopWhenResolved}
            value={draft.intervalHours}
            onChange={(intervalHours) => setDraft((prev) => ({ ...prev, intervalHours }))}
          />
        )}
      </div>
      <div className="space-y-3">
        <Checkbox
          isSelected={draft.enabled}
          onChange={(value) => setDraft((prev) => ({ ...prev, enabled: value }))}
          label="Enable scheduled runs"
          data-testid="automation-enabled-checkbox"
          description="Changes apply when you save."
          isDisabled={saving}
        />
        <Checkbox
          isSelected={draft.silentWhenNothingToReport}
          onChange={(value) =>
            setDraft((prev) => ({ ...prev, silentWhenNothingToReport: value, ...FIXED_SCHEDULE }))
          }
          label="Only notify me when there’s something to report"
          description="Errors still appear."
          isDisabled={saving}
          data-testid="automation-silent-when-nothing-to-report-toggle"
        />
      </div>
      <details className="group" data-testid="automation-advanced" open={showAdvanced}>
        <summary
          className={`${STUDIO_MENU_NATIVE_ROW_CLASS} list-none [&::-webkit-details-marker]:hidden`}
          data-testid="automation-advanced-toggle"
        >
          <MenuItemContent end={<NavArrowDown className="transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />}>
            Advanced
          </MenuItemContent>
        </summary>
        <div className="grid gap-3 pt-3 md:grid-cols-2">
          <Field label="Timezone" htmlFor={`${fieldId}-timezone`}>
            <Input
              id={`${fieldId}-timezone`}
              value={draft.timezone}
              onChange={(e) => setDraft((prev) => ({ ...prev, timezone: e.target.value }))}
              placeholder="America/New_York"
              data-testid="automation-timezone-input"
            />
          </Field>
          {quietRepeat && (agentCanAdjust || opened.maxSkippedRuns > 0) ? (
            <Field label="After a quiet check" htmlFor={`${fieldId}-skip`}>
              <Select id={`${fieldId}-skip`} value={draft.maxSkippedRuns} disabled={saving}
                onChange={(e) => setDraft((prev) => ({ ...prev, maxSkippedRuns: Number(e.target.value) }))}
                data-testid="automation-max-skipped-runs">
                <option value="0">Keep the schedule</option>
                {Array.from({ length: 7 }, (_, index) => (
                  <option key={index} value={index + 1} disabled={!agentCanAdjust}>
                    {index === 0 ? "May skip 1 check" : `May skip up to ${index + 1} checks`}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {quietRepeat && (agentCanAdjust || opened.stopWhenResolved) ? (
            <Checkbox
              className="md:col-span-2"
              label="Pause after a confirmed match"
              data-testid="automation-stop-when-resolved"
              isSelected={draft.stopWhenResolved}
              isDisabled={saving || (!agentCanAdjust && !draft.stopWhenResolved)}
              onChange={(stopWhenResolved) => setDraft((prev) => ({ ...prev, stopWhenResolved }))}
            />
          ) : null}
        </div>
        <div className="grid gap-3 pt-3 md:grid-cols-2">
          <SegmentedControl<ControllerAutomationRuntimeMode>
            label="Machine"
            isDisabled={saving}
            value={draft.runtimeMode}
            onChange={(value) => setDraft((prev) => ({ ...prev, runtimeMode: value }))}
            options={[
              { value: "auto", label: MACHINE_LABELS.auto.choice },
              { value: "hosted", label: MACHINE_LABELS.hosted.choice },
              {
                value: "existing",
                label: MACHINE_LABELS.existing.choice,
                ariaLabel: MACHINE_LABELS.existing.ariaLabel,
              },
            ]}
          />
          <Field label="Machine provider (optional)" htmlFor={`${fieldId}-provider`}>
            <Input
              id={`${fieldId}-provider`}
              value={draft.runtimeProvider}
              onChange={(e) => setDraft((prev) => ({ ...prev, runtimeProvider: e.target.value }))}
              data-testid="automation-runtime-provider-input"
            />
          </Field>
        </div>
      </details>
    </>
  );

  const editorTitle = eventDraft ? "Incoming reports" : draft.id ? "Edit automation" : "Create automation";
  const editorDescription = eventDraft ? "Private draft · Paused"
    : ownPrompt && draft.agentHandle ? `Runs as @${draft.agentHandle} in a private thread.`
    : "Runs in a private thread.";
  const editorBody = (
    <StudioDialogBody scrollable={desktopEditor}>
      <SettingsFormLayout>
        {eventDraft ? (
          <Text variant="caption" tone="muted">
            This draft has no timer and cannot receive reports or run AI. It needs a verified event source.
            Repository access alone cannot deliver GitHub Issues.
          </Text>
        ) : null}
        <div className={chooseAgent || supportIntake ? "grid gap-3 md:grid-cols-2" : undefined}>
          <Field label="Name" htmlFor={`${fieldId}-name`}>
            <Input
              id={`${fieldId}-name`}
              value={draft.name}
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder={eventDraft ? "Investigate new bug reports" : "Daily bug scan"}
              data-testid="automation-name-input"
            />
          </Field>
          {chooseAgent ? (
            <Field label="Agent" htmlFor={`${fieldId}-agent`}>
              <Select id={`${fieldId}-agent`} value={draft.agentHandle ?? ""} disabled={saving}
                data-testid="automation-agent"
                onChange={(e) => {
                  const agentHandle = e.target.value;
                  const selected = agents.find(({ handle }) => handle === (agentHandle || defaultHandle));
                  setDraft((prev) => ({
                    ...prev, agentHandle,
                    ...(!selected || turnEngineAgentAiOf(selected.provider) ? FIXED_SCHEDULE : {}),
                  }));
                }}>
                <option value="">@{defaultHandle}</option>
                {otherAgents.map(({ handle, displayName }) => (
                  <option key={handle} value={handle}>{displayName ? `${displayName} (@${handle})` : `@${handle}`}</option>
                ))}
              </Select>
            </Field>
          ) : null}
          {editing && supportIntake ? (
            <div className="space-y-1">
              <Text variant="caption" tone="muted">Triggered by Support reports</Text>
              <Text>{SUPPORT_INTAKE_LABELS[supportIntake]} · {getAutomationScheduleLabel(editing)}</Text>
            </div>
          ) : null}
        </div>

        <Field label="Prompt" htmlFor={`${fieldId}-prompt`}>
          <Textarea
            id={`${fieldId}-prompt`}
            value={draft.promptText}
            onChange={(e) => setDraft((prev) => ({ ...prev, promptText: e.target.value }))}
            rows={eventBased ? 8 : 4}
            placeholder={eventBased ? "What should Instafy do with an eligible report?" : "What should Instafy do on schedule?"}
            data-testid="automation-prompt-input"
          />
        </Field>
        {scheduledSettings}
        {editing && ownPrompt ? (
          <AutomationConnections
            key={editing.id}
            automation={editing}
            disabled={saving}
            setup={editing.status === "paused" && !draft.enabled && supportIntake !== "retired"}
          />
        ) : null}
      </SettingsFormLayout>
    </StudioDialogBody>
  );
  const editorFooter = (
    <StudioDialogFooter padding="default">
      <SettingsFormActions saveLabel={eventDraft ? "Save draft" : "Save"} saving={saving}
        disabled={!activeProjectId || (eventDraft && !canDraftReports)}
        onSave={persistDraft} onCancel={dismissEditor} saveTestId="automation-save-button" />
    </StudioDialogFooter>
  );

  return (
    <SettingsShell
      testId="automations-panel"
      title="Automations"
      subtitle="Manage triggers and review runs."
      actions={
        <>
          {canDraftReports ? (
            <Button variant="outline" size="sm" radius="xl" onPress={() => openCreate("event")}
              data-testid="automations-create-event">
              Incoming reports
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            radius="xl"
            onPress={() => openCreate("weekly")}
            isDisabled={!activeProjectId}
            data-testid="automations-create-button"
          >
            New schedule
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {loading && automationsQuery.data === undefined ? <LoadingStatus>Loading automations…</LoadingStatus> : null}
        {loadError ? (
          <div className="flex flex-wrap items-center gap-3">
            <Text role="alert" tone="danger">{loadError}</Text>
            <Button variant="outline" size="sm" onPress={() => void refresh()} isDisabled={loading}>
              Retry
            </Button>
          </div>
        ) : null}
        {!activeProjectId ? (
          <Text tone="muted">Select a space to manage automations.</Text>
        ) : automationsQuery.data?.length === 0 && !loadError && !automationsQuery.failureReason ? (
          <div className="space-y-1 py-3" data-testid="automations-empty-state">
            <Text variant="bodyStrong" tone="secondary">No automations yet.</Text>
            <Text variant="caption" tone="muted">
              Schedule a prompt to run once or repeat automatically.
            </Text>
            <Text variant="caption" tone="muted">
              {canDraftReports
                ? "Choose Incoming reports to draft instructions. Reports need a verified event source."
                : "Ask the space owner to set up an event source for incoming reports."}
            </Text>
          </div>
        ) : (
          <AutomationRunHistoryProvider projectId={activeProjectId} userId={userId} automations={sortedAutomations} refreshSchedules={refresh}>
          <div className="space-y-2">
            {sortedAutomations.map((automation) => {
              const intake = automation.supportIntake;
              const isDraft = automation.scheduleKind === "event";
              const TriggerIcon = intake || isDraft ? ChatBubble : Clock;
              const nextRun = formatWhen(automation.nextRunAt);
              const lastRun = formatWhen(automation.lastRunAt);
              const oneTimeRun = !intake && automation.scheduleKind === "once" ? formatWhen(automation.runAt) : null;
              const canResume = intake ? intake !== "retired" : !isOneTimeScheduleOver(automation);
              const resumeHint = intake && intake !== "enabled" ? "Intake stays off" : oneTimeRun ? `Runs on ${oneTimeRun}` : undefined;
              const mutedMetaParts = isDraft ? ["Waiting for a verified event source"] : [
                intake ? "Triggered by Support reports" : formatSchedule(automation),
                automationMachineRowLabel(automation),
                automation.silentWhenNothingToReport ? "Findings only" : null,
              ].filter(Boolean);

              return (
                <div
                  key={automation.id}
                  className={[
                    LIST_ROW_SURFACE_BASE,
                    listRowSurfaceToneClassName(false),
                    LIST_ROW_FOCUS_WITHIN_RING,
                    "px-3 py-2.5",
                  ].join(" ")}
                  data-testid={`automation-row-${automation.id}`}
                >
                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-9 w-9 flex-none items-center justify-center rounded-xl bg-slate-100 text-slate-600 dark:bg-slate-900/60 dark:text-slate-300">
                      <TriggerIcon className="h-5 w-5" aria-hidden={true} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <Text className={`${DRAWER_LIST_ROW_TEXT_CLASS} font-medium truncate`}>{automation.name}</Text>
                            <Text variant="caption" tone="muted" data-testid={`automation-schedule-status-${automation.id}`}>
                              {getAutomationScheduleLabel(automation)}
                            </Text>
                          </div>
                          <Text className={DRAWER_LIST_ROW_META_CLASS} tone="muted">
                            {mutedMetaParts.join(" · ")}
                          </Text>
                          {isDraft ? (
                            <Button variant="outline" size="xs" className="mt-2" onPress={() => openEdit(automation)}
                              data-testid={`automation-review-${automation.id}`}>
                              Review setup
                            </Button>
                          ) : intake ? (
                            <Text variant="caption" tone="muted" className="mt-1" data-testid={`automation-support-intake-${automation.id}`}>
                              {SUPPORT_INTAKE_LABELS[intake]}
                            </Text>
                          ) : (
                            <Text variant="caption" tone="muted" className="mt-1" data-testid={`automation-next-run-${automation.id}`}>
                              Next run: {automation.status === "paused" ? "None scheduled" : nextRun ?? "Not scheduled"}
                            </Text>
                          )}
                          {lastRun ? (
                            <Text variant="caption" tone="muted">Last launch attempt: {lastRun}</Text>
                          ) : null}
                          {isDraft ? null : isAutomationLaunching(automation) ? (
                            <Text variant="caption" tone="muted" data-testid={`automation-launching-${automation.id}`}>Starting a run…</Text>
                          ) : automation.lastError ? (
                            <Text variant="caption" tone="danger" className="mt-1 line-clamp-2 break-words [overflow-wrap:anywhere]" data-testid={`automation-launch-error-${automation.id}`}>
                              Launch failed: {automation.lastError}
                            </Text>
                          ) : automation.conversationId && automation.lastRunAt ? (
                            <AutomationRunStatus automation={automation} />
                          ) : !automation.lastRunAt ? (
                            <Text variant="caption" tone="muted">No launch recorded yet.</Text>
                          ) : null}
                          {automation.conversationId ? (
                            <Button variant="outline" size="xs" className="mt-2" onPress={() => openThread(automation)} data-testid={`automation-open-thread-${automation.id}`}>
                              View thread
                            </Button>
                          ) : null}
                        </div>
                        <MenuTrigger>
                          <IconButton
                            aria-label="Automation actions"
                            variant="ghost"
                            size="xs"
                            radius="full"
                            tone="muted"
                          >
                            <MoreHoriz className="h-4 w-4" aria-hidden={true} />
                          </IconButton>
                          <StudioPopover placement="bottom end" layout="menu">
                            <StudioMenu
                              aria-label="Automation actions"
                              onAction={(key) => {
                                const action = String(key);
                                if (action === "run") {
                                  void handleRunNow(automation);
                                } else if (action === "edit") {
                                  openEdit(automation);
                                } else if (action === "toggle") {
                                  void handleTogglePause(automation);
                                } else if (action === "thread") {
                                  openThread(automation);
                                } else if (action === "delete") {
                                  openDelete(automation);
                                }
                              }}
                            >
                              {!intake && !isDraft ? (
                                <StudioMenuItem id="run" data-testid={`automation-run-${automation.id}`}>
                                  <MenuItemContent
                                    start={<Play className="h-4 w-4" aria-hidden={true} />}
                                    description={isOneTimeRunAhead(automation) ? `Instead of ${nextRun}` : undefined}
                                  >
                                    Run now
                                  </MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              <StudioMenuItem id="edit">
                                <MenuItemContent start={<EditPencil className="h-4 w-4" aria-hidden={true} />}>
                                  Edit
                                </MenuItemContent>
                              </StudioMenuItem>
                              {isDraft || (automation.status === "paused" && !canResume) ? null : (
                                <StudioMenuItem id="toggle">
                                  <MenuItemContent
                                    start={automation.status === "paused" ? <Play className="h-4 w-4" aria-hidden={true} /> : <Pause className="h-4 w-4" aria-hidden={true} />}
                                    description={automation.status === "paused" ? resumeHint : undefined}
                                  >
                                    {automation.status === "paused" ? "Resume" : "Pause"}
                                  </MenuItemContent>
                                </StudioMenuItem>
                              )}
                              {automation.conversationId ? (
                                <>
                                  <StudioMenuSeparator />
                                  <StudioMenuItem id="thread">
                                    <MenuItemContent start={<Clock className="h-4 w-4" aria-hidden={true} />}>
                                      Open thread
                                    </MenuItemContent>
                                  </StudioMenuItem>
                                </>
                              ) : null}
                              <StudioMenuSeparator />
                              {/* The word takes the danger colour itself: on the
                                  item, the menu row's own grey painted over it. */}
                              <StudioMenuItem id="delete">
                                <MenuItemContent
                                  start={<Trash className="h-4 w-4" aria-hidden={true} />}
                                  textClassName={textTones.danger}
                                >
                                  Delete
                                </MenuItemContent>
                              </StudioMenuItem>
                            </StudioMenu>
                          </StudioPopover>
                        </MenuTrigger>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <DeleteAutomationDialog
            automation={deleting}
            stopRun={pendingDelete?.stopRun ?? true}
            onStopRunChange={(stopRun) => setPendingDelete((prev) => prev && { ...prev, stopRun })}
            onCancel={() => setPendingDelete(null)}
            onConfirm={(automation, jobIds) => void handleDelete(automation, jobIds)}
          />
          </AutomationRunHistoryProvider>
        )}
        {/* Under the rows: the list also reads itself, and that moves none from under a hand. */}
        {loading && automationsQuery.data !== undefined && !quickRefresh ? <LoadingStatus>Refreshing automations…</LoadingStatus> : null}
      </div>

      {desktopEditor ? (
        <StudioDialogModal
          isOpen={editorOpen}
          onOpenChange={(open) => { if (!open) dismissEditor(); }}
          isKeyboardDismissDisabled={saving}
          dialogAriaLabel="Automation editor"
          size="lg"
          gutter="responsive"
          layout="editor"
        >
          <StudioDialogHeader title={editorTitle} description={editorDescription}
            onClose={dismissEditor} closeButtonDisabled={saving} closeLabel="Close automation editor" />
          {editorBody}
          {editorFooter}
        </StudioDialogModal>
      ) : (
        <MobileFocusDialog isOpen={editorOpen} onOpenChange={(open) => { if (!open) dismissEditor(); }}
          dialogAriaLabel="Automation editor" dismissLabel="Close automation editor" closeDisabled={saving}
          gutter="responsive"
          header={<div><Text as="h2" variant="subtitle" tone="primary" className="truncate">{editorTitle}</Text>
            <Text variant="caption" tone="muted">{editorDescription}</Text></div>}
          footer={editorFooter}>
          {editorBody}
        </MobileFocusDialog>
      )}
    </SettingsShell>
  );
}
