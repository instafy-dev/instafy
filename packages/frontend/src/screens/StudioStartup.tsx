import type { ReactNode } from "react";
import { Button } from "../components/Button";
import { useOpeningStatusDue } from "../components/OpeningStatus";
import { StudioEntryFrame } from "../components/StudioEntryFrame";
import { useLocation } from "react-router-dom";
import { resolveSpaceIndependentPanel } from "./studio/teamNavigation";
import { useAuth } from "../providers/AuthProvider";
import { useProjectAccess } from "../projects/ProjectAccessProvider";
import { useProjectState } from "../projects/ProjectStateProvider";
import { PROJECT_ACCESS_REFRESH_EVENT } from "../projects/projectAccessEvents";

export function StudioStartupGate({ children }: { children: ReactNode }) {
  const { loading, user } = useAuth();
  const { activeProjectId } = useProjectState();
  const { projectInitialized } = useProjectAccess();
  const { search } = useLocation();
  const waitingForSpace = Boolean(user && !projectInitialized && !resolveSpaceIndependentPanel(search));
  const findingSpaces = useOpeningStatusDue(
    !loading && waitingForSpace && !activeProjectId && !new URLSearchParams(search).has("projectId"),
  );
  if (loading || waitingForSpace) {
    return <StudioEntryFrame findingSpaces={findingSpaces} />;
  }
  return user ? <>{children}</> : null;
}

export function ProjectAccessRecoveryBanner({ children, onNewSpace }: { children?: ReactNode; onNewSpace?: () => void }) {
  const { activeProjectId } = useProjectState();
  const {
    projectInitialized,
    projectAccessUnavailable,
    projectAccessBlocked,
    projectDiscoveryError,
    projectProvisionFailed,
    retryProjectBootstrap,
  } = useProjectAccess();
  if (projectInitialized && (projectDiscoveryError || (!activeProjectId && projectProvisionFailed))) {
    const message = projectDiscoveryError === "unsupported"
      ? "This server can’t list spaces. Open a space link or choose New space."
      : projectDiscoveryError ? "Couldn’t load your spaces." : "Couldn’t set up your space.";
    return (
      <div className={onNewSpace
        ? "flex h-full flex-col items-center justify-center gap-3 overflow-y-auto p-4 text-center text-sm"
        : "flex shrink-0 items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-1 text-sm text-slate-700 dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-panel)] dark:text-slate-200"}
        data-testid={projectDiscoveryError ? "project-discovery-failed" : "project-provision-failed"}>
        <p role="status" className={onNewSpace ? "max-w-prose" : "min-w-0 flex-1"}>{message}</p>
        <div className="flex gap-2">
          <Button variant={onNewSpace ? "primary" : "ghost"} size="sm" className="min-h-11 shrink-0" onPress={retryProjectBootstrap}>
            {projectDiscoveryError ? "Retry" : "Try again"}
          </Button>
          {onNewSpace && <Button variant="outline" size="sm" onPress={onNewSpace}>New space</Button>}
        </div>
      </div>
    );
  }
  if (!activeProjectId || !projectInitialized || !projectAccessUnavailable || projectAccessBlocked) {
    return projectAccessBlocked ? null : <>{children}</>;
  }
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-1 text-sm text-slate-700 dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-panel)] dark:text-slate-200">
      <p role="status" className="min-w-0 flex-1">Couldn’t check access. Retrying…</p>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 shrink-0"
        onPress={() => window.dispatchEvent(new CustomEvent(PROJECT_ACCESS_REFRESH_EVENT, {
          detail: { projectId: activeProjectId },
        }))}
      >
        Retry
      </Button>
    </div>
  );
}
