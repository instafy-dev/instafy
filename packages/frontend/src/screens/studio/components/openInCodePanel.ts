import type { OpenWorkspaceFileEventDetail } from "./useFilesPanelViewerState";

/** The standalone editor may mount after navigation. It consumes the pending request on mount. */
export function openInCodePanel(
  detail: OpenWorkspaceFileEventDetail,
  openPanelTab: (panel: "code") => void,
  requestUrlPush: () => void,
) {
  const target = window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: OpenWorkspaceFileEventDetail | null };
  target.__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__ = detail;
  requestUrlPush();
  openPanelTab("code");
  window.dispatchEvent(new CustomEvent("instafy:open-workspace-file", { detail }));
}
