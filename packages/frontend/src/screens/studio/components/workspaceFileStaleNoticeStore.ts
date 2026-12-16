import type { CodeFile } from "../../../types";

export type WorkspaceFileStaleNotice = {
  projectId: string | null;
  path: string;
  label: string;
  baseText: string;
  localText: string;
  detectedAt: number;
  /**
   * `desktop`: a Desktop save kept the user's bytes in the folder but the
   * space has a newer version; Reload first discards the folder's copy.
   */
  variant?: "desktop" | null;
  /** Origin the buffer was read from (the Desktop folder for `desktop`). */
  originId?: string | null;
};

/** A conflict belongs to one draft, even if another space has the same path. */
export function currentConflictText(
  notice: WorkspaceFileStaleNotice,
  projectId: string | null | undefined,
  originId: string | null | undefined,
  file: CodeFile | null | undefined,
): string | undefined {
  return !!projectId && notice.projectId === projectId && notice.variant !== "desktop" &&
    !!file && !file.refreshIssue && file.path === notice.path &&
    !!originId && notice.originId === originId && file.originId === originId &&
    file.generated === notice.baseText && (file.isNew || file.modified !== file.generated)
    ? file.modified : undefined;
}

/** Never revive a versioned draft the user has since discarded or replaced. */
export function conflictForMerge(
  notice: WorkspaceFileStaleNotice,
  projectId: string | null | undefined,
  originId: string | null | undefined,
  file: CodeFile | undefined,
): WorkspaceFileStaleNotice | null {
  if (notice.projectId && notice.projectId !== projectId) return null;
  // Desktop folder conflicts and legacy saves have no live versioned draft.
  if (notice.variant === "desktop" || !notice.originId) return notice;
  const localText = currentConflictText(notice, projectId, originId, file);
  return localText === undefined ? null : { ...notice, localText };
}

export const WORKSPACE_FILE_STALE_EVENT = "instafy:workspace-file-stale";

let currentWorkspaceFileStaleNotice: WorkspaceFileStaleNotice | null = null;

export function readWorkspaceFileStaleNotice(): WorkspaceFileStaleNotice | null {
  return currentWorkspaceFileStaleNotice;
}

export function writeWorkspaceFileStaleNotice(notice: WorkspaceFileStaleNotice | null) {
  currentWorkspaceFileStaleNotice = notice;
}

/** Store the notice and tell the chat to show its card. */
export function raiseWorkspaceFileStaleNotice(notice: WorkspaceFileStaleNotice) {
  writeWorkspaceFileStaleNotice(notice);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORKSPACE_FILE_STALE_EVENT, { detail: notice }));
  }
}
