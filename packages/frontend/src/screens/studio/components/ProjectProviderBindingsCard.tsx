import { useEffect, useMemo, useState } from "react";
import type {
  LocalHardwareIoActionRunResult,
  LocalHardwareIoOpportunity,
} from "@instafy/sdk/hardware-provider";
import { Button } from "../../../components/Button";
import { Text } from "../../../components/Text";
import { useRuntime } from "../../../runtime/useRuntime";
import type { LocalWorkspacePresence } from "../../../services/originTypes";
import { controllerBaseUrl } from "../../../services/runtimeController/core";
import { useStatus } from "../../../status/useStatus";
import { buildDesktopStudioDeepLink } from "./desktopStudioDeepLink";
import { SettingsSection } from "./SettingsSection";
import { SettingsSurface } from "./SettingsSurface";

interface ProjectProviderBindingsCardProps {
  projectId: string | null;
  canManageAccess?: boolean;
}

function opportunityActionLabels(opportunity: LocalHardwareIoOpportunity): string {
  const available = opportunity.actions
    .filter((action) => action.status === "available")
    .map((action) => action.label);
  const planned = opportunity.actions
    .filter((action) => action.status === "planned")
    .map((action) => action.label);
  const parts: string[] = [];
  if (available.length > 0) {
    parts.push(`Now: ${available.join(", ")}`);
  }
  if (planned.length > 0) {
    parts.push(`Planned: ${planned.join(", ")}`);
  }
  return parts.join(" · ");
}

function ioActionStatusLabel(result: LocalHardwareIoActionRunResult): string {
  const probe = result.serialProbe;
  const parts = [result.message];
  if (probe) {
    parts.push(
      `exists: ${probe.exists ? "yes" : "no"}`,
      `readable: ${probe.readable ? "yes" : "no"}`,
      `writable: ${probe.writable ? "yes" : "no"}`,
    );
  }
  if (result.process) {
    parts.push(`exit: ${result.process.exitCode ?? result.process.signal ?? "unknown"}`);
  }
  return parts.join(" · ");
}

function normalizeText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function shortRuntimeHostId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`;
}

function hardwareOpportunityTestId(opportunity: LocalHardwareIoOpportunity): string {
  const id = opportunity.resource.displayName ?? opportunity.resource.id;
  return id.replace(/[^a-z0-9_.-]+/gi, "-");
}

function hardwareOpportunityActionTestId(
  opportunity: LocalHardwareIoOpportunity,
  actionId: string,
): string {
  const action = actionId.replace(/[^a-z0-9_.-]+/gi, "-");
  return `${action}-${hardwareOpportunityTestId(opportunity)}`;
}

function ioActionButtonLabel(action: LocalHardwareIoOpportunity["actions"][number]): string {
  return action.label;
}

interface CurrentMachine {
  id: string | null;
  label: string;
  detail: string | null;
  connected: boolean;
}

interface ProjectWorkspaceSummary {
  sourceCaption: string;
  localPath: string | null;
  localPathLabel: string;
}

function isLocalWorkspaceDisconnected(workspace: LocalWorkspacePresence | null): boolean {
  return (
    !workspace ||
    workspace.status === "offline" ||
    workspace.status === "expired" ||
    workspace.presenceStatus === "offline"
  );
}

function resolveProjectWorkspaceSummary(
  localWorkspace: LocalWorkspacePresence | null,
): ProjectWorkspaceSummary {
  const summary: ProjectWorkspaceSummary = {
    sourceCaption: "Stored in Instafy. Machines work on synced copies.",
    localPath: null,
    localPathLabel: "No local copy connected",
  };

  if (isLocalWorkspaceDisconnected(localWorkspace)) {
    return summary;
  }

  const localPath = normalizeText(localWorkspace?.path);
  if (!localPath) {
    return summary;
  }

  const hostname = normalizeText(localWorkspace?.hostname);
  return {
    ...summary,
    localPath,
    localPathLabel: hostname ? `Copy on ${hostname}` : "Local copy",
  };
}

/**
 * Desktop lists the serial devices of the computer it runs on, also while the
 * space runs on another machine. Elsewhere this names the connected machine and
 * says where its devices are listed.
 */
function resolveCurrentMachine(
  desktopHostStatus?: InstafyDesktopLocalHardwareHostStatus | null,
): CurrentMachine {
  if (desktopHostStatus?.runtimeHostId) {
    return {
      id: desktopHostStatus.runtimeHostId,
      label: desktopHostStatus.runtimeHostLabel || "Desktop",
      detail: null,
      connected: true,
    };
  }

  const hasDesktopBridge =
    typeof window !== "undefined" && typeof window.instafyDesktop === "object";
  const fallback: CurrentMachine = {
    id: null,
    label: "No local machine connected",
    // With the Desktop bridge, the machine missing here is this computer's,
    // which Desktop starts for one space at a time.
    detail: hasDesktopBridge
      ? "Start this space on this computer to see its serial devices."
      : "Open Desktop on a computer to see its serial devices.",
    connected: false,
  };

  if (typeof window === "undefined" || !window.__INSTAFY_RUNTIME__) {
    return fallback;
  }

  try {
    const snapshot = window.__INSTAFY_RUNTIME__.getSnapshot();
    const localWorkspace = snapshot.localWorkspace;
    const runtimeStatuses = snapshot.runtimeStatuses ?? [];
    const runtimeHostId =
      normalizeText(localWorkspace?.runtimeId) ??
      normalizeText(runtimeStatuses.find((entry) => entry.isLocal)?.runtimeId);
    if (!runtimeHostId) {
      return fallback;
    }
    const runtimeEntry =
      runtimeStatuses.find((entry) => entry.runtimeId === runtimeHostId) ??
      runtimeStatuses.find((entry) => entry.isLocal) ??
      null;
    const label =
      normalizeText(localWorkspace?.hostname) ??
      normalizeText(runtimeEntry?.displayName) ??
      `Machine ${shortRuntimeHostId(runtimeHostId)}`;
    return {
      id: runtimeHostId,
      label,
      detail: hasDesktopBridge
        ? null
        : "Open Desktop on this machine to see its serial devices.",
      connected: true,
    };
  } catch {
    return fallback;
  }
}

const LOCAL_RUNTIME_LINK_CLASSNAME =
  "inline-flex items-center justify-center rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 shadow-sm shadow-slate-200/40 transition hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:shadow-none dark:hover:border-slate-600 dark:hover:bg-slate-900";

/** The Connections page of a space: where its files are, and local hardware. */
export function ProjectProviderBindingsCard({
  projectId,
  canManageAccess = true,
}: ProjectProviderBindingsCardProps) {
  const { showStatus } = useStatus();
  const { localWorkspace, showDesktopRuntimeHelp } = useRuntime();
  const workspaceSummary = useMemo(
    () => resolveProjectWorkspaceSummary(localWorkspace),
    [localWorkspace],
  );
  const desktopFolderBridge =
    typeof window !== "undefined" &&
    typeof window.instafyDesktop?.selectProjectWorkspaceFolder === "function" &&
    typeof window.instafyDesktop?.getProjectWorkspaceBinding === "function"
      ? window.instafyDesktop
      : null;
  const [workspaceFolderBinding, setWorkspaceFolderBinding] = useState<{
    path: string | null;
    defaultPath: string;
  } | null>(null);

  useEffect(() => {
    if (!desktopFolderBridge || !projectId) {
      setWorkspaceFolderBinding(null);
      return;
    }
    let cancelled = false;
    void desktopFolderBridge
      .getProjectWorkspaceBinding!({ projectId })
      .then((result) => {
        if (!cancelled) {
          setWorkspaceFolderBinding(result);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [desktopFolderBridge, projectId]);

  const handleChooseProjectFolder = async () => {
    if (!desktopFolderBridge || !projectId || !canManageAccess) {
      return;
    }
    try {
      const result = await desktopFolderBridge.selectProjectWorkspaceFolder!({
        projectId,
        controllerUrl: controllerBaseUrl,
      });
      if (!result) {
        return;
      }
      if (!result.ok) {
        showStatus(result.reason, "warning", 6000);
        return;
      }
      setWorkspaceFolderBinding((current) => ({
        path: result.path,
        defaultPath: current?.defaultPath ?? "",
      }));
      // Desktop asks for a restart only while it runs this space on this
      // computer; otherwise the folder is used the next time it starts here.
      if (result.runtimeRestartRequired) {
        showStatus(
          "Folder linked. Restart this space on this computer to start using it.",
          "success",
          8000,
          { actionLabel: "Machine controls", onAction: showDesktopRuntimeHelp },
        );
      } else {
        showStatus(
          "Folder linked. This computer will use it for this space's files.",
          "success",
          4000,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message, "error", 5000);
    }
  };

  const handleResetProjectFolder = async () => {
    if (!desktopFolderBridge?.clearProjectWorkspaceBinding || !projectId || !canManageAccess) {
      return;
    }
    try {
      await desktopFolderBridge.clearProjectWorkspaceBinding({ projectId });
      setWorkspaceFolderBinding((current) =>
        current ? { ...current, path: null } : current,
      );
      // Clearing the link does not say whether this space runs here now, so
      // the toast holds whether it does or not.
      showStatus("Reset to the managed folder. It applies the next time this space starts on this computer.", "info", 8000, {
        actionLabel: "Machine controls",
        onAction: showDesktopRuntimeHelp,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(message, "error", 5000);
    }
  };
  const [ioOpportunities, setIoOpportunities] = useState<LocalHardwareIoOpportunity[]>([]);
  const [ioOpportunitiesLoading, setIoOpportunitiesLoading] = useState(false);
  const [currentMachine, setCurrentMachine] = useState<CurrentMachine>(() =>
    resolveCurrentMachine(),
  );
  const [ioActionPendingId, setIoActionPendingId] = useState<string | null>(null);
  const [ioActionResult, setIoActionResult] = useState<LocalHardwareIoActionRunResult | null>(
    null,
  );

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    let cancelled = false;
    const refreshCurrentMachine = async () => {
      const desktopHostStatus = await window.instafyDesktop?.localHardwareHostStatus?.().catch(
        () => null,
      );
      if (cancelled) {
        return;
      }
      setCurrentMachine(resolveCurrentMachine(desktopHostStatus ?? null));
    };
    void refreshCurrentMachine();
    const intervalId = window.setInterval(() => {
      void refreshCurrentMachine();
    }, 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.instafyDesktop?.localHardwareIoOpportunities) {
      setIoOpportunities([]);
      return;
    }
    let cancelled = false;
    setIoOpportunitiesLoading(true);
    window.instafyDesktop
      .localHardwareIoOpportunities()
      .then((result) => {
        if (!cancelled) {
          setIoOpportunities(result.opportunities);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setIoOpportunities([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIoOpportunitiesLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentMachine.id]);

  const desktopStudioDeepLink = useMemo(() => buildDesktopStudioDeepLink(projectId), [projectId]);
  const isDesktopAppSurface =
    typeof window !== "undefined" && typeof window.instafyDesktop === "object";

  const handleIoActionRun = async (
    opportunity: LocalHardwareIoOpportunity,
    actionId: LocalHardwareIoOpportunity["actions"][number]["id"],
  ) => {
    if (!canManageAccess) {
      return;
    }
    // Only Instafy Desktop's bridge runs these actions; a machine connected
    // elsewhere does not.
    if (typeof window === "undefined" || !window.instafyDesktop?.localHardwareIoRunAction) {
      showStatus("Open this space in Instafy Desktop to run this action.", "error", 3500);
      return;
    }
    const action = opportunity.actions.find((entry) => entry.id === actionId);
    if (!action || action.status !== "available") {
      showStatus("No runnable IO action is available for this opportunity yet.", "error", 3500);
      return;
    }
    const pendingId = `${opportunity.id}:${action.id}`;
    setIoActionResult(null);
    setIoActionPendingId(pendingId);
    try {
      const result = await window.instafyDesktop.localHardwareIoRunAction({
        actionId: action.id,
        resource: opportunity.resource,
      });
      setIoActionResult(result);
      showStatus(result.message, result.ok ? "success" : "error", 3500);
    } catch (runError) {
      const message = runError instanceof Error ? runError.message : String(runError);
      showStatus(message, "error", 4000);
    } finally {
      setIoActionPendingId(null);
    }
  };

  return (
    <SettingsSection
      title="Connections"
      description="Files and local hardware for this space."
    >
      <div className="grid gap-4" data-testid="project-provider-bindings-card">
        <SettingsSurface className="space-y-3" data-testid="project-workspace-source-panel">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <Text variant="bodyStrong" tone="primary">
                Space files
              </Text>
              <Text variant="caption" tone="muted" className="mt-1">
                {workspaceSummary.sourceCaption}
              </Text>
            </div>
            <div
              className="min-w-0 rounded-2xl border border-slate-200 bg-slate-50/80 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/60 sm:max-w-[50%]"
              data-testid="project-workspace-local-copy"
            >
              <Text variant="caption" tone="muted">
                {workspaceSummary.localPathLabel}
              </Text>
              {workspaceSummary.localPath ? (
                <Text
                  variant="caption"
                  tone="primary"
                  className="mt-1 break-all"
                  data-testid="project-workspace-local-path"
                >
                  {workspaceSummary.localPath}
                </Text>
              ) : null}
            </div>
          </div>
          {desktopFolderBridge && projectId ? (
            <div
              className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between"
              data-testid="project-workspace-folder-binding"
            >
              <div className="min-w-0">
                <Text variant="caption" tone="muted" className="block">
                  {workspaceFolderBinding?.path ? "Linked folder" : "Managed folder on this computer"}
                </Text>
                <Text
                  variant="caption"
                  tone="primary"
                  className="mt-1 block break-all"
                  data-testid="project-workspace-folder-path"
                >
                  {workspaceFolderBinding?.path ?? workspaceFolderBinding?.defaultPath ?? "Loading folder…"}
                </Text>
              </div>
              <div className="flex gap-2">
                <Button
                  onPress={() => void handleChooseProjectFolder()}
                  variant="outline"
                  size="xs"
                  radius="full"
                  data-testid="project-workspace-folder-choose"
                  isDisabled={!canManageAccess}
                >
                  {workspaceFolderBinding?.path ? "Change folder…" : "Choose folder…"}
                </Button>
                {workspaceFolderBinding?.path ? (
                  <Button
                    onPress={() => void handleResetProjectFolder()}
                    variant="ghost"
                    size="xs"
                    radius="full"
                    data-testid="project-workspace-folder-reset"
                    isDisabled={!canManageAccess}
                  >
                    Reset
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </SettingsSurface>

        <SettingsSurface className="space-y-3" data-testid="project-hardware-bindings-panel">
          <div>
            <Text variant="bodyStrong" tone="primary">
              Local hardware
            </Text>
            <Text variant="caption" tone="muted" className="mt-1">
              Serial devices this machine can probe on demand.
            </Text>
            {!isDesktopAppSurface ? (
              <div className="mt-2 flex flex-wrap gap-2">
                <a
                  href={desktopStudioDeepLink}
                  className={LOCAL_RUNTIME_LINK_CLASSNAME}
                  data-testid="project-hardware-open-desktop"
                >
                  Open in Desktop
                </a>
                <a
                  href="/install"
                  target="_blank"
                  rel="noreferrer"
                  className={LOCAL_RUNTIME_LINK_CLASSNAME}
                  data-testid="project-hardware-install-desktop"
                >
                  Install Desktop
                </a>
              </div>
            ) : null}
          </div>

          <div
            className="rounded-2xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60"
            data-testid="project-hardware-current-host"
          >
            <Text variant="caption" tone="muted">
              Current machine
            </Text>
            <Text variant="bodyStrong" tone="primary" className="mt-1 break-words">
              {currentMachine.label}
            </Text>
            {currentMachine.detail ? (
              <Text variant="caption" tone="muted" className="mt-1">
                {currentMachine.detail}
              </Text>
            ) : null}
          </div>

          {currentMachine.connected && isDesktopAppSurface ? (
            <div className="min-w-0">
              <Text variant="caption" tone="muted">
                Available actions
              </Text>
              {ioOpportunitiesLoading ? (
                <Text variant="caption" tone="muted" className="mt-2">
                  Scanning local devices…
                </Text>
              ) : null}
              {!ioOpportunitiesLoading && ioOpportunities.length > 0 ? (
                <div
                  className="mt-2 grid gap-2"
                  data-testid="project-hardware-io-opportunities"
                >
                  {ioOpportunities.map((opportunity) => (
                    <div
                      key={opportunity.id}
                      className="rounded-2xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700 shadow-sm shadow-slate-200/40 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:shadow-none"
                      data-testid={`project-hardware-io-opportunity-${hardwareOpportunityTestId(opportunity)}`}
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1" title={opportunity.resource.path}>
                          <span className="block font-medium text-slate-900 dark:text-slate-100">
                            {opportunity.title}
                            {opportunity.available ? "" : " · not ready"}
                          </span>
                          <span className="mt-1 block text-slate-500 dark:text-slate-400">
                            {opportunityActionLabels(opportunity)}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {opportunity.actions
                            .filter((action) => action.status === "available")
                            .map((action) => {
                              const pendingId = `${opportunity.id}:${action.id}`;
                              const testId =
                                action.id === "serial.probe"
                                  ? `project-hardware-io-probe-${hardwareOpportunityTestId(opportunity)}`
                                  : `project-hardware-io-action-${hardwareOpportunityActionTestId(
                                      opportunity,
                                      action.id,
                                    )}`;
                              return (
                                <Button
                                  key={action.id}
                                  onPress={() => void handleIoActionRun(opportunity, action.id)}
                                  variant="outline"
                                  size="xs"
                                  radius="full"
                                  isDisabled={!canManageAccess || ioActionPendingId === pendingId}
                                  data-testid={testId}
                                >
                                  {ioActionPendingId === pendingId
                                    ? "Running…"
                                    : ioActionButtonLabel(action)}
                                </Button>
                              );
                            })}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {ioActionResult ? (
                <Text
                  variant="caption"
                  tone={ioActionResult.ok ? "success" : "danger"}
                  className="mt-2 block"
                  data-testid="project-hardware-io-action-result"
                >
                  {ioActionStatusLabel(ioActionResult)}
                </Text>
              ) : null}
              {!ioOpportunitiesLoading && ioOpportunities.length === 0 ? (
                <Text variant="caption" tone="muted" className="mt-2">
                  No local devices found.
                </Text>
              ) : null}
            </div>
          ) : null}
        </SettingsSurface>
      </div>
    </SettingsSection>
  );
}
