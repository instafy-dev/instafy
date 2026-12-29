import { useCallback, useEffect, useMemo, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { useProjects } from "../../../projects/useProjects";
import { useRuntimeMenuOptions } from "../../../runtime/useRuntimeMenu";
import type { TunnelCopyMode } from "../../../runtime/components/RuntimeTunnelDetails";
import { useAppLogs } from "../../../debug/useAppLogs";
import { useNativeBackButtonAction } from "../../../native/useNativeBackButtonAction";
import { useWorkspaceControls } from "../workspaceControls";
import { DevDiagnosticsMenu } from "./DevDiagnosticsMenu";
import { BuildLogOverlay } from "./BuildLogOverlay";

/** A single Studio owner keeps diagnostics available from Settings and Support. */
export function StudioDiagnostics({ isOpen, onOpenChange }: { isOpen: boolean; onOpenChange: (open: boolean) => void }) {
  const { userEmail } = useWorkspaceControls();
  const [appLogsOverlayOpen, setAppLogsOverlayOpen] = useState(false);
  useNativeBackButtonAction(isOpen, () => onOpenChange(false), 260);
  useNativeBackButtonAction(appLogsOverlayOpen, () => setAppLogsOverlayOpen(false), 270);
  useEffect(() => { setAppLogsOverlayOpen(false); }, [userEmail]);

  return (
    <>
      <StudioDialogModal
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        isDismissable
        dialogAriaLabel="Diagnostics"
        data-testid="sidebar-dev-diagnostics-modal"
        modalClassName="max-h-[min(90dvh,42rem)] max-w-xl overflow-hidden p-0"
      >
        <DiagnosticsMenu onClose={() => onOpenChange(false)} onShowAppLogs={() => setAppLogsOverlayOpen(true)} />
      </StudioDialogModal>
      {appLogsOverlayOpen ? <DiagnosticsLogs onClose={() => setAppLogsOverlayOpen(false)} /> : null}
    </>
  );
}

// Only the open menu needs to sort runtimes and subscribe to log changes.
function DiagnosticsMenu({ onClose, onShowAppLogs }: { onClose: () => void; onShowAppLogs: () => void }) {
  const {
    onOpenBugReport,
    onOpenBugReportInbox,
    shakeToReportEnabled,
    onToggleShakeToReport,
    onSimulateShakeToReport,
    onTestShakeToReport,
    shakeToReportStatus,
  } = useWorkspaceControls();
  const { runtime: runtimeContext, runtimeOptions } = useRuntimeMenuOptions();
  const { hasLogs: hasAppLogs } = useAppLogs();
  const handleCopyTunnel = useCallback((mode: TunnelCopyMode, runtimeId: string | null) => {
    void runtimeContext.copyTunnelDetails(mode, runtimeId);
  }, [runtimeContext]);
  const native = Capacitor.isNativePlatform();

  return (
    <DevDiagnosticsMenu
      onClose={onClose}
      onShowAppLogs={onShowAppLogs}
      hasAppLogs={hasAppLogs}
      onShowBugReports={onOpenBugReportInbox}
      onReportBug={onOpenBugReport}
      shakeToReportEnabled={shakeToReportEnabled}
      onToggleShakeToReport={native ? onToggleShakeToReport : undefined}
      onSimulateShakeToReport={native && onSimulateShakeToReport ? () => {
        onClose();
        onSimulateShakeToReport();
      } : undefined}
      onTestShakeToReport={native && onTestShakeToReport ? () => {
        onClose();
        onTestShakeToReport();
      } : undefined}
      shakeToReportStatus={shakeToReportStatus}
      runtimeOptions={runtimeOptions}
      onCopyTunnel={handleCopyTunnel}
    />
  );
}

function DiagnosticsLogs({ onClose }: { onClose: () => void }) {
  const { userEmail } = useWorkspaceControls();
  const { activeProjectId } = useProjects();
  const { logs: appLogs, clearLogs: clearAppLogs } = useAppLogs();
  const appLogExport = useMemo(() => {
    const payload = {
      createdAt: new Date().toISOString(),
      location: typeof window !== "undefined" ? window.location.href : null,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
      mode: import.meta.env.MODE,
      userEmail,
      activeProjectId,
      logs: appLogs,
    };
    return JSON.stringify(payload, null, 2);
  }, [activeProjectId, appLogs, userEmail]);

  return (
    <BuildLogOverlay
      logs={appLogs}
      onClear={clearAppLogs}
      onClose={onClose}
      title="App logs"
      ariaLabel="App logs"
      emptySummary=""
      emptyBody="Warnings, errors, and unhandled exceptions will appear here."
      copyText={appLogExport}
    />
  );
}
