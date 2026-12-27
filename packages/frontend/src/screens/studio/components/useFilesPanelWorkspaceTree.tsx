import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject, type SetStateAction } from "react";
import { Button } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import { controllerClient, type ControllerWorkspaceEntry } from "../../../sdk/instafy";
import {
  addFloatingSurfaceViewportChangeListener,
  clampFloatingSurfacePositionToStudioViewport,
} from "../../../utils/floatingSurfacePosition";
import { raiseWorkspaceFileStaleNotice } from "./workspaceFileStaleNoticeStore";
import { onWorkspaceReconnect } from "./workspaceReconnect";
import { findEntryByPath, sameReadBase, type OpenTextFileOptions, type ViewerState } from "./useFilesPanelViewerState";
import type { StudioDirectoryListingListener } from "../useStudioKnownFiles";
import type { CodeFile } from "../../../types";
import {
  applyOwnCommitToEntries,
  applyOwnCommitToListings,
  EMPTY_DIRECTORY_PLACEHOLDER,
  foldersMissingOwnCommit,
  isVersionedFilesMode,
  LEGACY_FILES_VERSIONING,
  type FilesVersioning,
  type OwnRevisions,
} from "./filesVersioning";
import { describeSaveFailure, SAVE_COPY, type SaveCopy } from "./versioningCopy";
import { gitBlobOid } from "../../../utils/gitBlobOid";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";

const runtimeControllerEnabled = controllerClient.core.enabled;

export type DirectoryEntries = Record<string, ControllerWorkspaceEntry[]>;
export type DirectoryStatus = Record<string, "idle" | "loading" | "error">;

export type ExplorerDeleteEntry = {
  path: string;
  kind: "file" | "directory";
  name: string;
};

export type ExplorerMenuState = {
  x: number;
  y: number;
  maxHeight: number;
  targetPath: string;
  deleteEntry: ExplorerDeleteEntry | null;
} | null;

export type ViewerActionHandlers = {
  refreshModel?: (
    result: ControllerWorkspaceEntry | NonNullable<CodeFile["refreshIssue"]>, signal: AbortSignal, rev?: string | null,
  ) => void;
  markTextRefresh: (base: CodeFile, issue: CodeFile["refreshIssue"], signal: AbortSignal) => void;
  openImageFile: (entry: ControllerWorkspaceEntry) => Promise<void>;
  openTextFile: (
    entry: ControllerWorkspaceEntry,
    options?: OpenTextFileOptions,
  ) => Promise<void>;
  openUnsupportedFile: (entry: ControllerWorkspaceEntry, signal: AbortSignal, rev?: string | null) => Promise<void>;
};

/** Versioned-mode wiring; absent in legacy mode. */
export type FilesTreeVersionedOptions = {
  /** Revisions this tab wrote; their commit events are not reloads. */
  ownRevisions: OwnRevisions;
  /** The open buffer for a path, if any. */
  getBuffer: (path: string) => CodeFile | null;
  /** Drop buffers at or under a deleted path. */
  discardBuffers: (path: string) => void;
  /** Origin reachable and the member may write. */
  writeReady: boolean;
  /** Present a failed write with its copy and action. */
  onWriteFailure: (copy: SaveCopy, retry: () => void) => void;
};

type UseFilesPanelWorkspaceTreeParams = {
  activeFilePath: string | null;
  activeFileDraftRef: RefObject<{ fileId: string | null; value: string | null }>;
  activeFileGeneratedRef: RefObject<{ fileId: string | null; value: string | null }>;
  activeFilePathRef: RefObject<string | null>;
  activeProjectId: string | null;
  dirtyFileIdsRef: RefObject<Set<string>>;
  effectiveRuntimeId: string | null;
  getActiveEditorValue: () => string | null;
  getParentPath: (path: string) => string | null;
  isImageEntry: (entry: ControllerWorkspaceEntry) => boolean;
  isLikelyTextEntry: (entry: ControllerWorkspaceEntry) => boolean;
  isSafeWorkspaceRelativePath: (path: string) => boolean;
  lastLocalCommitRef: RefObject<{ rev: string; at: number } | null>;
  normalizedRootPath: string;
  normalizePath: (path: string) => string;
  runtimeReady: boolean;
  setActiveFile: (fileId: string | null) => void;
  showStatus: (
    message: string,
    intent: "success" | "error" | "warning" | "info",
    durationMs?: number,
  ) => void;
  sortEntries: (entries: ControllerWorkspaceEntry[]) => ControllerWorkspaceEntry[];
  viewerActionsRef: RefObject<ViewerActionHandlers | null>;
  viewerStateRef: RefObject<ViewerState>;
  setViewerStateRef: RefObject<(nextState: SetStateAction<ViewerState>) => void>;
  waitingForPreferredRuntime: boolean;
  workspaceBrowseReady: boolean;
  workspaceOwnerId?: string | null;
  workspaceOwnerKey?: string;
  onDirectoryEntriesLoaded?: StudioDirectoryListingListener;
  readOnly?: boolean;
  /** Legacy unless the default origin keeps every save as a version. */
  versioning?: FilesVersioning;
  versionedOptions?: FilesTreeVersionedOptions | null;
};

export type LoadDirectoryOptions = {
  force?: boolean;
  /** A conversation must not infer that a path is missing from a cached listing. */
  requireFresh?: boolean;
  /** A missing pinned revision can fall back to a different, current revision. */
  onListingRev?: (rev: string | null) => void;
  syncMode?: "background" | "blocking";
  signal?: AbortSignal;
  /** Versioned modes: list at this commit (retried unpinned when unknown). */
  rev?: string | null;
};

type LoadDirectory = (
  path: string,
  options?: LoadDirectoryOptions,
) => Promise<ControllerWorkspaceEntry[] | null>;

type RefreshFromWorkspaceCommit = (
  projectIdFromEvent: string | null | undefined,
  options?: { forceSync?: boolean; rev?: string | null },
) => Promise<void>;

function withoutKeys<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  if (!keys.some((key) => key in record)) {
    return record;
  }
  const next = { ...record };
  for (const key of keys) {
    delete next[key];
  }
  return next;
}

function clampExplorerMenuPosition(clientX: number, clientY: number) {
  return clampFloatingSurfacePositionToStudioViewport({
    clientX,
    clientY,
    surfaceWidth: 240,
    surfaceHeight: 240,
    padding: 12,
  });
}

export function useFilesPanelWorkspaceTree({
  activeFilePath,
  activeFileDraftRef,
  activeFileGeneratedRef,
  activeFilePathRef,
  activeProjectId,
  dirtyFileIdsRef,
  effectiveRuntimeId,
  getActiveEditorValue,
  getParentPath,
  isImageEntry,
  isLikelyTextEntry,
  isSafeWorkspaceRelativePath,
  lastLocalCommitRef,
  normalizedRootPath,
  normalizePath,
  runtimeReady,
  setActiveFile,
  showStatus,
  sortEntries,
  viewerActionsRef,
  viewerStateRef,
  setViewerStateRef,
  waitingForPreferredRuntime,
  workspaceBrowseReady,
  workspaceOwnerId,
  workspaceOwnerKey,
  onDirectoryEntriesLoaded,
  readOnly = false,
  versioning = LEGACY_FILES_VERSIONING,
  versionedOptions = null,
}: UseFilesPanelWorkspaceTreeParams) {
  const { issue: workspaceIssue, recoveryVersion, reportFailure } = useWorkspaceAvailability();
  const workspaceIssueRef = useRef(workspaceIssue);
  workspaceIssueRef.current = workspaceIssue;
  const previousRecoveryVersionRef = useRef(recoveryVersion);
  const versioned = isVersionedFilesMode(versioning) && versionedOptions !== null;
  const versionedMode = versioned ? versioning.mode : "legacy";
  const pinnedOriginId = versioned ? versioning.originId : null;
  const versionedOptionsRef = useRef(versionedOptions);
  versionedOptionsRef.current = versionedOptions;
  /** `X-Instafy-Rev` of each folder's last listing (versioned modes). */
  const directoryRevsRef = useRef<Record<string, string | null>>({});
  /** Folders whose listing holds the empty-folder placeholder. */
  const keepFoldersRef = useRef<Set<string>>(new Set());
  const [directoryEntries, setDirectoryEntries] = useState<DirectoryEntries>({});
  const directoryEntriesRef = useRef<DirectoryEntries>({});
  const [directoryStatus, setDirectoryStatus] = useState<DirectoryStatus>({});
  const directoryStatusRef = useRef<DirectoryStatus>({});
  const [expandedDirectories, setExpandedDirectories] = useState<Set<string>>(() => new Set());
  const expandedDirectoriesRef = useRef<Set<string>>(new Set());
  const lastExplorerSelectionRef = useRef<ControllerWorkspaceEntry | null>(null);
  const directoryAttemptsRef = useRef<Record<string, number>>({});
  const directoryRequestsRef = useRef(new Map<string, object>());
  const previousRuntimeReadyRef = useRef(runtimeReady);
  const loadDirectoryRef = useRef<LoadDirectory | null>(null);
  const pendingWorkspaceRefreshTimerRef = useRef<number | null>(null);
  const pendingWorkspaceRefreshProjectRef = useRef<string | null>(null);
  const pendingWorkspaceRefreshForceSyncRef = useRef(false);
  const viewerRefreshRef = useRef<AbortController | null>(null);
  const lastWorkspaceFileStaleNoticeRef = useRef<{ path: string; at: number } | null>(null);
  const [explorerMenu, setExplorerMenu] = useState<ExplorerMenuState>(null);
  const explorerMenuRef = useRef<HTMLDivElement | null>(null);
  const requestScope = useMemo(() => ({ activeProjectId, effectiveRuntimeId, workspaceOwnerId, workspaceOwnerKey,
    onDirectoryEntriesLoaded, versionedMode, pinnedOriginId }), [activeProjectId, effectiveRuntimeId,
    workspaceOwnerId, workspaceOwnerKey, onDirectoryEntriesLoaded, versionedMode, pinnedOriginId]);
  const requestScopeRef = useRef(requestScope);
  requestScopeRef.current = requestScope;
  const lifetimeRef = useRef({ active: true, scope: requestScope });

  useEffect(() => {
    directoryEntriesRef.current = directoryEntries;
  }, [directoryEntries]);

  useEffect(() => {
    directoryStatusRef.current = directoryStatus;
  }, [directoryStatus]);

  // Synced before the scope reset below, which can close every folder.
  useEffect(() => {
    expandedDirectoriesRef.current = expandedDirectories;
  }, [expandedDirectories]);

  // A new scope starts with no listings; the tree effects below list the root
  // and every expanded folder again. Folders open in another space are
  // closed first, so none of them is listed in this one.
  useEffect(() => {
    const projectChanged = lifetimeRef.current.scope.activeProjectId !== requestScope.activeProjectId;
    const lifetime = { active: true, scope: requestScope };
    lifetimeRef.current = lifetime;
    directoryEntriesRef.current = {};
    directoryStatusRef.current = {};
    directoryAttemptsRef.current = {};
    directoryRevsRef.current = {};
    keepFoldersRef.current = new Set();
    directoryRequestsRef.current.clear();
    setDirectoryEntries({});
    setDirectoryStatus({});
    if (projectChanged) {
      expandedDirectoriesRef.current = new Set();
      setExpandedDirectories((previous) => (previous.size > 0 ? new Set() : previous));
    }
    return () => {
      lifetime.active = false;
      viewerRefreshRef.current?.abort();
    };
  }, [requestScope]);

  // A commit this tab made from any Files panel (this one included) is shown
  // here as it is made: its event is ignored as own, so the folders are not
  // listed again, and a later delete or new folder must not send a revision
  // that this tab's own commit moved past.
  const ownRevisionsForCommits = versioned ? versionedOptions?.ownRevisions ?? null : null;
  useEffect(() => {
    if (!ownRevisionsForCommits) {
      return;
    }
    return ownRevisionsForCommits.subscribe((commit) => {
      const scope = requestScopeRef.current;
      if (
        !scope.activeProjectId ||
        commit.projectId !== scope.activeProjectId ||
        (commit.originId ?? null) !== (scope.pinnedOriginId ?? null)
      ) {
        return;
      }
      const applied = applyOwnCommitToListings(
        { revs: directoryRevsRef.current, keepFolders: keepFoldersRef.current },
        commit,
      );
      // A folder the commit changed but could not update (its listing was
      // cleared by a scope change, or is at another commit) is listed at the
      // commit while it is shown, and otherwise forgotten so opening it lists it.
      const expanded = expandedDirectoriesRef.current;
      const missing = foldersMissingOwnCommit(commit, applied.folders, normalizedRootPath);
      const shown = missing.filter((folder) => folder === normalizedRootPath || expanded.has(folder));
      const hidden = missing.filter((folder) => !shown.includes(folder));
      directoryRevsRef.current = withoutKeys(applied.revs, hidden);
      keepFoldersRef.current = applied.keepFolders;
      hidden.forEach((folder) => keepFoldersRef.current.delete(folder));
      directoryEntriesRef.current = withoutKeys(
        applyOwnCommitToEntries(directoryEntriesRef.current, applied.folders, commit, sortEntries),
        hidden,
      );
      setDirectoryEntries((previous) =>
        withoutKeys(applyOwnCommitToEntries(previous, applied.folders, commit, sortEntries), hidden));
      // Read through a ref: a loadDirectory from an earlier scope lists nothing.
      for (const folder of shown) {
        void loadDirectoryRef.current?.(folder, { force: true, rev: commit.rev });
      }
    });
  }, [normalizedRootPath, ownRevisionsForCommits, sortEntries]);

  useEffect(() => {
    if (!explorerMenu) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (explorerMenuRef.current?.contains(target)) {
        return;
      }
      setExplorerMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExplorerMenu(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    const removeViewportChangeListener = addFloatingSurfaceViewportChangeListener(() => {
      setExplorerMenu(null);
    });
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      removeViewportChangeListener();
    };
  }, [explorerMenu]);

  const loadDirectory = useCallback<LoadDirectory>(
    async (
      path: string,
      options?: LoadDirectoryOptions,
    ): Promise<ControllerWorkspaceEntry[] | null> => {
      const lifetime = lifetimeRef.current;
      const isOwnerCurrent = () => lifetime.active && lifetimeRef.current === lifetime
        && lifetime.scope === requestScope && requestScopeRef.current === requestScope;
      if (!activeProjectId || !runtimeControllerEnabled || !isOwnerCurrent() || options?.signal?.aborted) {
        return null;
      }

      const normalizedPath = normalizePath(path);
      const existing = directoryEntriesRef.current[normalizedPath];
      const status = directoryStatusRef.current[normalizedPath];
      if (workspaceIssueRef.current) return options?.requireFresh ? null : existing ?? null;

      if (!options?.force && !options?.requireFresh && (existing || status === "loading")) {
        return existing ?? null;
      }

      if (!workspaceBrowseReady && !options?.force && !options?.requireFresh) {
        return existing ?? null;
      }

      const request = {};
      directoryRequestsRef.current.set(normalizedPath, request);
      const ownsRequest = () => isOwnerCurrent() && directoryRequestsRef.current.get(normalizedPath) === request;
      const isCurrent = () => ownsRequest() && !options?.signal?.aborted;
      const cancelRequest = () => {
        if (!ownsRequest()) return;
        directoryRequestsRef.current.delete(normalizedPath);
        directoryStatusRef.current = { ...directoryStatusRef.current, [normalizedPath]: "idle" };
        setDirectoryStatus((previous) => isOwnerCurrent() ? { ...previous, [normalizedPath]: "idle" } : previous);
      };
      options?.signal?.addEventListener("abort", cancelRequest, { once: true });
      const removeAbortListener = () => options?.signal?.removeEventListener("abort", cancelRequest);

      setDirectoryStatus((prev) => ({
        ...prev,
        [normalizedPath]: "loading",
      }));

      let entries: ControllerWorkspaceEntry[] | null = null;
      let listingRev: string | null = null;
      try {
        if (versioned) {
          // Pinned to the default origin, never `sync=blocking`; a commit
          // that the origin does not know yet is listed unpinned instead.
          const listAt = (rev: string | null) =>
            controllerClient.workspace.files.listAt({
              projectId: activeProjectId,
              path: normalizedPath.length > 0 ? normalizedPath : undefined,
              routing: "default",
              originId: pinnedOriginId,
              ...(rev ? { rev } : {}),
            });
          const pinned = options?.rev?.trim() || null;
          let listing = await listAt(pinned);
          if (pinned && listing && !listing.ok && listing.error.code === "rev_not_found" && isCurrent()) {
            listing = await listAt(null);
          }
          if (listing?.ok && (!options?.requireFresh || !pinnedOriginId || listing.originId === pinnedOriginId)) {
            entries = listing.entries;
            listingRev = listing.rev;
            options?.onListingRev?.(listingRev);
          }
        } else {
          entries = await controllerClient.workspace.files.list({
            projectId: activeProjectId,
            path: normalizedPath.length > 0 ? normalizedPath : undefined,
            runtimeId: effectiveRuntimeId ?? null,
            syncMode: options?.syncMode ?? (options?.force ? "blocking" : undefined),
          });
        }
      } catch (error) {
        if (!isCurrent()) { removeAbortListener(); return null; }
        console.warn("[files-panel] directory load failed:", error);
        entries = null;
      }

      if (!isCurrent()) {
        removeAbortListener();
        // Another browse of the same directory may publish first. The original
        // caller can still reveal its file while its workspace/request is valid.
        return isOwnerCurrent() && !options?.signal?.aborted && entries
          ? sortEntries(entries.filter((entry) => !(entry.kind === "file" && entry.name === ".instafy.keep"))) : null;
      }

      if (!entries) {
        // An empty root response may mean the origin is unavailable. The
        // shared probe decides; a missing child folder is still a local error.
        if (normalizedPath === normalizedRootPath) reportFailure();
        const attempts = (directoryAttemptsRef.current[normalizedPath] ?? 0) + 1;
        directoryAttemptsRef.current[normalizedPath] = attempts;
        const delays = [500, 1500, 4000, 8000, 12000, 16000];
        const delay = delays[Math.min(attempts - 1, delays.length - 1)];

        if (attempts < delays.length + 1) {
          setDirectoryStatus((prev) => ({
            ...prev,
            [normalizedPath]: "loading",
          }));
          window.setTimeout(() => {
            removeAbortListener();
            if (isCurrent()) void loadDirectory(normalizedPath, { force: true, signal: options?.signal });
          }, delay);
          return null;
        }

        setDirectoryStatus((prev) => ({
          ...prev,
          [normalizedPath]: "error",
        }));
        removeAbortListener();
        return null;
      }

      const filtered = entries.filter(
        (entry) => !(entry.kind === "file" && entry.name === ".instafy.keep"),
      );
      const sorted = sortEntries(filtered);
      delete directoryAttemptsRef.current[normalizedPath];
      if (versioned) {
        directoryRevsRef.current = { ...directoryRevsRef.current, [normalizedPath]: listingRev };
        if (entries.some((entry) => entry.kind === "file" && entry.name === EMPTY_DIRECTORY_PLACEHOLDER)) {
          keepFoldersRef.current.add(normalizedPath);
        } else {
          keepFoldersRef.current.delete(normalizedPath);
        }
      }
      setDirectoryEntries((prev) => ({
        ...prev,
        [normalizedPath]: sorted,
      }));
      setDirectoryStatus((prev) => ({
        ...prev,
        [normalizedPath]: "idle",
      }));
      onDirectoryEntriesLoaded?.({ projectId: activeProjectId, directory: normalizedPath, entries: sorted });
      removeAbortListener();
      return sorted;
    },
    [activeProjectId, effectiveRuntimeId, normalizePath, normalizedRootPath, onDirectoryEntriesLoaded, pinnedOriginId, requestScope, sortEntries,
      reportFailure, versioned, workspaceBrowseReady],
  );
  loadDirectoryRef.current = loadDirectory;

  // List the root and every expanded folder again (only the root with
  // `rootOnly`); the viewer is left alone. Versioned modes read them all at
  // one commit: `rev`, or whatever the root listing was served from. Legacy
  // mode lists them together, and only the root waits on a runtime sync
  // unless `syncMode` is "blocking".
  const reloadTree = useCallback(
    async (options?: { rev?: string | null; syncMode?: "background" | "blocking"; rootOnly?: boolean; viewerParent?: string }) => {
      const pathsToRefresh = new Set<string>([normalizedRootPath]);
      // Closing a folder in the explorer does not close its viewer.
      if (options?.viewerParent !== undefined) pathsToRefresh.add(options.viewerParent);
      if (!options?.rootOnly) {
        expandedDirectoriesRef.current.forEach((path) => {
          if (path) {
            pathsToRefresh.add(path);
          }
        });
      }

      let servedRev: string | null = null;
      // The listings this reload read. React shows them on its next render,
      // so the explorer's state still holds the previous ones here.
      const reloaded: DirectoryEntries = Object.create(null);
      const listingRevs = new Map<string, string | null>();
      if (versioned) {
        const reload = (path: string, rev: string | null) =>
          loadDirectory(path, {
            force: true, requireFresh: path === options?.viewerParent, ...(rev ? { rev } : {}),
            onListingRev: served => listingRevs.set(normalizePath(path), served),
          })
            .then((entries) => {
              if (entries) {
                reloaded[normalizePath(path)] = entries;
              }
            })
            .catch((error) => {
              console.warn("[files-panel] failed to refresh directory", path, error);
            });
        let rev = options?.rev?.trim() || null;
        const others = Array.from(pathsToRefresh).filter((path) => path !== normalizedRootPath);
        if (rev) {
          await Promise.all(Array.from(pathsToRefresh).map((path) => reload(path, rev)));
        } else {
          await reload(normalizedRootPath, null);
          rev = listingRevs.get(normalizedRootPath) ?? null;
          await Promise.all(others.map((path) => reload(path, rev)));
        }
        servedRev = rev;
      } else {
        await Promise.all(
          Array.from(pathsToRefresh).map((path) =>
            loadDirectory(path, {
              force: true,
              syncMode: path === normalizedRootPath || options?.syncMode === "blocking"
                ? options?.syncMode
                : "background",
            }).catch((error) => {
              console.warn("[files-panel] failed to refresh directory", path, error);
            }),
          ),
        );
      }
      return { reloaded, rev: servedRev, listingRevs };
    },
    [loadDirectory, normalizePath, normalizedRootPath, versioned],
  );

  // List the whole tree when a scope change cleared it (loadDirectory changes
  // with the scope) and when the workspace becomes browse-ready. One effect
  // covers both, so no folder is listed twice. While the workspace is not
  // browse-ready only the root is listed: the open folders keep their
  // listings, or wait for the ready edge, rather than each running its
  // retries against a workspace that can't answer.
  useEffect(() => {
    if (!activeProjectId || !runtimeControllerEnabled) {
      return;
    }
    void reloadTree({ rootOnly: !workspaceBrowseReady }).catch((error) => {
      console.warn("[files-panel] failed to load directory:", error);
    });
  }, [activeProjectId, reloadTree, workspaceBrowseReady]);

  useEffect(() => {
    const previous = previousRecoveryVersionRef.current;
    previousRecoveryVersionRef.current = recoveryVersion;
    if (recoveryVersion > 0 && recoveryVersion !== previous) {
      // Reload listings only: never replace an open editor or replay a write.
      void reloadTree({ syncMode: "background" });
    }
  }, [recoveryVersion, reloadTree]);

  useEffect(() => {
    const wasRuntimeReady = previousRuntimeReadyRef.current;
    previousRuntimeReadyRef.current = runtimeReady;
    if (!activeProjectId || !runtimeControllerEnabled) {
      return;
    }
    if (!runtimeReady || wasRuntimeReady) {
      return;
    }
    void reloadTree({ syncMode: "blocking" }).catch((error) => {
      console.warn("[files-panel] failed to reload directories after runtime recovery:", error);
    });
  }, [activeProjectId, reloadTree, runtimeReady]);

  useEffect(() => {
    const targetPath = normalizePath(activeFilePath ?? "");
    if (!targetPath) {
      return;
    }
    if (
      normalizedRootPath &&
      targetPath !== normalizedRootPath &&
      !targetPath.startsWith(`${normalizedRootPath}/`)
    ) {
      return;
    }

    const relative = normalizedRootPath
      ? targetPath.slice(normalizedRootPath.length).replace(/^\/+/, "")
      : targetPath;
    if (!relative) {
      return;
    }

    const segments = relative.split("/").filter(Boolean);
    if (segments.length === 0) {
      return;
    }

    setDirectoryEntries((prev) => {
      let next = prev;
      let didChange = false;
      let parentKey = normalizedRootPath;
      let cursor = normalizedRootPath;

      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        cursor = cursor ? `${cursor}/${segment}` : segment;
        const isLeaf = index === segments.length - 1;
        const entry = {
          name: segment,
          path: cursor,
          kind: isLeaf ? "file" : "directory",
        } satisfies ControllerWorkspaceEntry;

        const existing = next[parentKey] ?? [];
        if (!existing.some((candidate) => normalizePath(candidate.path) === cursor)) {
          if (!didChange) {
            next = { ...next };
            didChange = true;
          }
          next[parentKey] = sortEntries([...existing, entry]);
        }

        if (!isLeaf) {
          parentKey = cursor;
        }
      }

      return didChange ? next : prev;
    });

    setExpandedDirectories((prev) => {
      let next = prev;
      let didChange = false;
      let cursor = normalizedRootPath;

      for (let index = 0; index < segments.length - 1; index += 1) {
        const segment = segments[index];
        cursor = cursor ? `${cursor}/${segment}` : segment;
        if (!next.has(cursor)) {
          if (!didChange) {
            next = new Set(prev);
            didChange = true;
          }
          next.add(cursor);
        }
      }

      return didChange ? next : prev;
    });
  }, [activeFilePath, normalizedRootPath, normalizePath, sortEntries]);

  const notifyStaleViewerEntry = useCallback(
    (entry: ControllerWorkspaceEntry, originId?: string | null) => {
      if (!activeProjectId || typeof window === "undefined") {
        return;
      }
      const now = Date.now();
      const lastNotice = lastWorkspaceFileStaleNoticeRef.current;
      const shouldNotify =
        !lastNotice || lastNotice.path !== entry.path || now - lastNotice.at > 2500;
      if (!shouldNotify) {
        return;
      }
      lastWorkspaceFileStaleNoticeRef.current = { path: entry.path, at: now };

      const fileLabel = entry.name ?? entry.path.split("/").pop() ?? entry.path;
      const baseText =
        activeFileGeneratedRef.current.fileId === entry.path &&
        typeof activeFileGeneratedRef.current.value === "string"
          ? activeFileGeneratedRef.current.value
          : "";
      const localText = (() => {
        const fromEditor = getActiveEditorValue();
        if (typeof fromEditor === "string") {
          return fromEditor;
        }
        if (
          activeFileDraftRef.current.fileId === entry.path &&
          typeof activeFileDraftRef.current.value === "string"
        ) {
          return activeFileDraftRef.current.value;
        }
        return baseText;
      })();

      raiseWorkspaceFileStaleNotice({
        projectId: activeProjectId,
        path: entry.path,
        label: fileLabel,
        baseText,
        localText,
        detectedAt: now,
        ...(originId !== undefined ? { originId } : {}),
      });
    },
    [activeProjectId, activeFileDraftRef, activeFileGeneratedRef, getActiveEditorValue],
  );

  const refreshViewerEntryFromWorkspace = useCallback(
    async (entry: ControllerWorkspaceEntry, refreshSignal: AbortSignal, rev?: string | null) => {
      const viewerActions = viewerActionsRef.current;
      if (!viewerActions || !activeProjectId) {
        return;
      }

      const openDocument = versioned && viewerStateRef.current?.mode === "text";
      if (!openDocument && isImageEntry(entry)) {
        await viewerActions.openImageFile(entry);
        return;
      }

      if (!openDocument && !isLikelyTextEntry(entry)) {
        await viewerActions.openUnsupportedFile(entry, refreshSignal, rev);
        return;
      }

      const versionedHooks = versioned ? versionedOptionsRef.current : null;
      if (versionedHooks) {
        // Compare the open buffer with the new listing: the same blob needs
        // nothing; a changed file is read again at the event's commit when
        // clean, and reported when it has unsaved edits.
        const buffer = versionedHooks.getBuffer(entry.path);
        if (buffer?.isNew === true) {
          return;
        }
        if (buffer?.blobOid && entry.blobOid && buffer.blobOid === entry.blobOid) {
          if (buffer.refreshIssue) viewerActions.markTextRefresh(buffer, undefined, refreshSignal);
          return;
        }
        if (versionedHooks.ownRevisions.hasWrite(entry.path, entry.blobOid)) {
          // This tab's own save, listed before its response arrived: the
          // save updates the buffer itself.
          return;
        }
        // On recovery verify that the replacement really is text before
        // offering to merge a draft. The viewer will retain a dirty editor.
        if (!buffer?.refreshIssue && dirtyFileIdsRef.current.has(entry.path)) {
          if (buffer && !buffer.blobOid && entry.blobOid && (await gitBlobOid(buffer.generated)) === entry.blobOid) {
            // Read without a blob id (before a mode change): the space still
            // holds the text the edits started from, so nothing changed.
            return;
          }
          if (!refreshSignal.aborted) notifyStaleViewerEntry(entry, buffer?.originId ?? null);
          return;
        }
        await viewerActions.openTextFile(entry, { forceFetch: true, refreshSignal, rev: rev ?? null });
        return;
      }

      if (dirtyFileIdsRef.current.has(entry.path)) {
        notifyStaleViewerEntry(entry);
        return;
      }

      await viewerActions.openTextFile(entry, { forceFetch: true, refreshSignal });
    },
    [
      activeProjectId,
      dirtyFileIdsRef,
      isImageEntry,
      isLikelyTextEntry,
      notifyStaleViewerEntry,
      versioned,
      viewerActionsRef,
      viewerStateRef,
    ],
  );

  const refreshFromWorkspaceCommit = useCallback<RefreshFromWorkspaceCommit>(
    async (
      projectIdFromEvent: string | null | undefined,
      options?: { forceSync?: boolean; rev?: string | null },
    ) => {
      if (!runtimeControllerEnabled || !activeProjectId) {
        return;
      }
      if (projectIdFromEvent && projectIdFromEvent !== activeProjectId) {
        return;
      }

      // Supersede any prior read even if the new listing shows the original
      // blob again, in which case there will be no replacement read.
      viewerRefreshRef.current?.abort();
      const refresh = new AbortController();
      viewerRefreshRef.current = refresh;
      const { signal } = refresh;
      const viewed = viewerStateRef.current;
      const text = versioned && viewed?.mode === "text" && viewed.entry && viewerActionsRef.current
        ? versionedOptionsRef.current?.getBuffer(viewed.entry.path) : null;
      const modelPath = versioned && viewed?.mode === "unsupported" && viewerActionsRef.current?.refreshModel
        ? viewed.entry?.path : undefined;
      const path = text && !text.isNew ? text.path : modelPath;
      const viewerParent = path ? getParentPath(normalizePath(path)) ?? "" : undefined;
      // Every listing is read at one commit: the event's, or (for a manual
      // refresh) whatever the root listing was served from.
      const { reloaded, rev: viewerRev, listingRevs } = await reloadTree({
        rev: options?.rev, viewerParent,
        syncMode: options?.forceSync ? "blocking" : undefined,
      });

      if (signal.aborted) return;
      const currentViewer = viewerStateRef.current;
      if (!currentViewer?.entry || currentViewer.mode === "loading" ||
        (currentViewer !== viewed && (currentViewer.mode === "unsupported" || currentViewer.entry.path !== viewed?.entry?.path))) {
        return;
      }

      if (modelPath && viewerParent !== undefined) {
        // Keep the mounted editor even if the new entry is a directory or
        // advertises a different content type. Only the model reader can swap its bytes.
        const listing = reloaded[viewerParent];
        const entry = listing?.find(item => item.path === modelPath);
        viewerActionsRef.current?.refreshModel?.(
          entry?.kind === "file" ? entry : listing ? "missing" : "failed", signal, listingRevs.get(viewerParent),
        );
        return;
      }

      if (versioned && currentViewer.mode === "text") {
        if (!text || viewerParent === undefined || text.path !== currentViewer.entry.path ||
            !sameReadBase(text, versionedOptionsRef.current?.getBuffer(text.path)) ||
            (text.originId && pinnedOriginId && text.originId !== pinnedOriginId)) return;
        // Only this refresh's exact path on the same origin can establish
        // availability. Never fall back to the cached entry (and its old blob).
        const listing = reloaded[viewerParent];
        const entry = listing?.find(item => item.path === text.path);
        if (entry?.kind !== "file") {
          viewerActionsRef.current?.markTextRefresh(text, listing ? "missing" : "failed", signal);
          return;
        }
        try {
          await refreshViewerEntryFromWorkspace(entry, signal, listingRevs.get(viewerParent));
        } catch {
          viewerActionsRef.current?.markTextRefresh(text, "failed", signal);
        }
        return;
      }

      const binary = versioned && currentViewer.mode === "unsupported";
      const parent = getParentPath(normalizePath(currentViewer.entry.path)) ?? "";
      const latestEntry =
        findEntryByPath(
          binary ? reloaded : versioned ? { ...directoryEntriesRef.current, ...reloaded } : directoryEntriesRef.current,
          currentViewer.entry.path,
          getParentPath,
          normalizePath,
        ) ?? (binary ? { ...currentViewer.entry, blobOid: null } : currentViewer.entry);

      if (latestEntry.kind === "file") {
        try {
          const rev = binary && listingRevs.has(parent) ? listingRevs.get(parent) : viewerRev;
          await refreshViewerEntryFromWorkspace(latestEntry, signal, rev);
        } catch (error) {
          console.warn("[files-panel] failed to refresh viewer after commit", error);
        }
      }
    },
    [
      activeProjectId,
      getParentPath,
      normalizePath,
      pinnedOriginId,
      refreshViewerEntryFromWorkspace,
      reloadTree,
      versioned,
      viewerActionsRef,
      viewerStateRef,
    ],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !runtimeControllerEnabled) {
      return;
    }

    const clearPendingWorkspaceRefresh = () => {
      if (pendingWorkspaceRefreshTimerRef.current !== null) {
        window.clearTimeout(pendingWorkspaceRefreshTimerRef.current);
        pendingWorkspaceRefreshTimerRef.current = null;
      }
      pendingWorkspaceRefreshProjectRef.current = null;
      pendingWorkspaceRefreshForceSyncRef.current = false;
    };

    const scheduleWorkspaceRefresh = (
      projectIdFromEvent: string | null,
      options?: { forceSync?: boolean },
    ) => {
      pendingWorkspaceRefreshProjectRef.current = projectIdFromEvent;
      pendingWorkspaceRefreshForceSyncRef.current =
        pendingWorkspaceRefreshForceSyncRef.current || options?.forceSync === true;
      if (pendingWorkspaceRefreshTimerRef.current !== null) {
        window.clearTimeout(pendingWorkspaceRefreshTimerRef.current);
      }
      pendingWorkspaceRefreshTimerRef.current = window.setTimeout(() => {
        const pendingProjectId = pendingWorkspaceRefreshProjectRef.current;
        const shouldForceSync = pendingWorkspaceRefreshForceSyncRef.current;
        clearPendingWorkspaceRefresh();
        void refreshFromWorkspaceCommit(pendingProjectId, { forceSync: shouldForceSync });
      }, 350);
    };

    const commitHandler = (event: Event) => {
      const custom = event as CustomEvent<{ projectId?: string | null; data?: { rev?: unknown; originId?: unknown } }>;
      const projectIdFromEvent =
        custom.detail && typeof custom.detail.projectId === "string"
          ? custom.detail.projectId
          : null;
      const commitData = custom.detail?.data;
      const commitRev = typeof commitData?.rev === "string" ? commitData.rev.trim() : null;

      if (versioned) {
        const originId = typeof commitData?.originId === "string" ? commitData.originId.trim() : null;
        if (pinnedOriginId && originId && originId !== pinnedOriginId) return;
        // A checkout emits a timestamp for /apply before /git/sync sends the
        // saved commit. Only full Git IDs can pin reads (recovery_view::parse_rev).
        if (commitRev && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitRev)) return;
        // This tab's own saves are already on screen; anything else is read
        // at the event's commit.
        if (commitRev && versionedOptionsRef.current?.ownRevisions.has(commitRev)) {
          return;
        }
        clearPendingWorkspaceRefresh();
        void refreshFromWorkspaceCommit(projectIdFromEvent, { rev: commitRev });
        return;
      }

      const lastLocalCommit = lastLocalCommitRef.current;
      if (lastLocalCommit) {
        const ageMs = Date.now() - lastLocalCommit.at;
        if (ageMs > 30_000) {
          lastLocalCommitRef.current = null;
        } else if (commitRev && commitRev === lastLocalCommit.rev) {
          lastLocalCommitRef.current = null;
          return;
        }
      }
      clearPendingWorkspaceRefresh();
      void refreshFromWorkspaceCommit(projectIdFromEvent, { forceSync: true });
    };

    const workspaceChangeHandler = (event: Event) => {
      const custom = event as CustomEvent<{
        projectId?: string | null;
        kind?: string | null;
      }>;
      const eventKind = typeof custom.detail?.kind === "string" ? custom.detail.kind : null;
      if (eventKind && eventKind !== "workspace.file_changed") {
        return;
      }
      const projectIdFromEvent =
        custom.detail && typeof custom.detail.projectId === "string"
          ? custom.detail.projectId
          : null;
      scheduleWorkspaceRefresh(projectIdFromEvent, { forceSync: true });
    };

    const unsubscribeReconnect = onWorkspaceReconnect(activeProjectId, () => {
      if (!viewerStateRef.current?.entry) return;
      clearPendingWorkspaceRefresh();
      void refreshFromWorkspaceCommit(activeProjectId, { forceSync: true });
    });
    window.addEventListener("instafy:workspace-commit", commitHandler as EventListener);
    window.addEventListener("instafy:workspace-change", workspaceChangeHandler as EventListener);
    return () => {
      clearPendingWorkspaceRefresh();
      unsubscribeReconnect();
      window.removeEventListener("instafy:workspace-commit", commitHandler as EventListener);
      window.removeEventListener("instafy:workspace-change", workspaceChangeHandler as EventListener);
    };
  }, [activeProjectId, lastLocalCommitRef, pinnedOriginId, refreshFromWorkspaceCommit, versioned, viewerStateRef]);

  const openExplorerMenu = useCallback(
    (params: {
      targetPath: string;
      clientX: number;
      clientY: number;
      deleteEntry?: ExplorerDeleteEntry | null;
    }) => {
      const { x, y, maxHeight } = clampExplorerMenuPosition(params.clientX, params.clientY);
      setExplorerMenu({
        x,
        y,
        maxHeight,
        targetPath: normalizePath(params.targetPath),
        deleteEntry: params.deleteEntry ?? null,
      });
    },
    [normalizePath],
  );

  const handleEntryContextMenu = useCallback(
    (entry: ControllerWorkspaceEntry, clientX: number, clientY: number) => {
      const targetPath =
        entry.kind === "directory" ? normalizePath(entry.path) : getParentPath(entry.path) ?? "";
      if (entry.kind !== "file" && entry.kind !== "directory") {
        openExplorerMenu({ targetPath, clientX, clientY, deleteEntry: null });
        return;
      }
      openExplorerMenu({
        targetPath,
        clientX,
        clientY,
        deleteEntry: {
          path: entry.path,
          kind: entry.kind,
          name: entry.name ?? entry.path,
        },
      });
    },
    [getParentPath, normalizePath, openExplorerMenu],
  );

  /**
   * Versioned-mode delete: one manifest pinned to the default origin. On the
   * stateless gateway it carries the parent listing's rev as `baseRev` (a
   * directory delete needs it) and, for a file, the listed blob as
   * `expected`. A buffer that was never written anywhere is only dropped
   * locally.
   * Returns false when nothing was deleted (the failure is already shown).
   */
  const deleteVersionedEntry = useCallback(
    async (
      entry: ExplorerDeleteEntry,
      normalizedPath: string,
      hooks: FilesTreeVersionedOptions,
    ): Promise<boolean> => {
      if (!activeProjectId) {
        return false;
      }
      const buffer = entry.kind === "file" ? hooks.getBuffer(normalizedPath) : null;
      if (buffer?.isNew === true && !buffer.blobOid) {
        // Never written anywhere: dropping the buffer is the delete.
        hooks.discardBuffers(normalizedPath);
        return true;
      }
      const parentPath = getParentPath(normalizedPath) ?? "";
      let baseRev = directoryRevsRef.current[parentPath] ?? null;
      if (versionedMode === "stateless" && !baseRev) {
        await loadDirectory(parentPath, { force: true });
        baseRev = directoryRevsRef.current[parentPath] ?? null;
      }
      if (versionedMode === "stateless" && !baseRev) {
        hooks.onWriteFailure({ message: SAVE_COPY.deleteRequiresBaseRev }, () => undefined);
        return false;
      }
      const listed = findEntryByPath(directoryEntriesRef.current, normalizedPath, getParentPath, normalizePath);
      const expected =
        entry.kind === "file" && listed?.blobOid ? { [normalizedPath]: listed.blobOid } : null;
      const result = await controllerClient.workspace.save.changes({
        projectId: activeProjectId,
        originId: pinnedOriginId,
        deletes: [normalizedPath],
        ...(versionedMode === "stateless" && baseRev ? { baseRev } : {}),
        ...(expected ? { expected } : {}),
      });
      if (!result.ok) {
        const copy = describeSaveFailure({
          error: result.error,
          mode: versionedMode,
          label: entry.name,
          operation: "delete",
        });
        hooks.onWriteFailure(copy, () => {
          void handleDeleteExplorerEntryRef.current?.(entry, { confirmed: true });
        });
        return false;
      }
      // Every Files panel drops the path and moves its listings past the commit.
      hooks.ownRevisions.recordCommit({
        projectId: activeProjectId,
        originId: pinnedOriginId,
        parentRev: versionedMode === "stateless" ? result.baseRev ?? null : null,
        rev: result.rev ?? null,
        writes: [],
        deletes: [normalizedPath],
      });
      hooks.discardBuffers(normalizedPath);
      return true;
    },
    [activeProjectId, getParentPath, loadDirectory, normalizePath, pinnedOriginId, versionedMode],
  );
  const handleDeleteExplorerEntryRef = useRef<
    ((entry: ExplorerDeleteEntry, options?: { confirmed?: boolean }) => Promise<void>) | null
  >(null);

  const handleDeleteExplorerEntry = useCallback(
    async (entry: ExplorerDeleteEntry, options?: { confirmed?: boolean }) => {
      const versionedHooks = versioned ? versionedOptionsRef.current : null;
      const writeReady = versionedHooks ? versionedHooks.writeReady : runtimeReady;
      if (readOnly || !activeProjectId || !writeReady) {
        return;
      }
      const normalizedPath = normalizePath(entry.path);
      if (!normalizedPath) {
        showStatus("Cannot delete the space root.", "warning", 3500);
        return;
      }
      if (!isSafeWorkspaceRelativePath(normalizedPath)) {
        showStatus("Cannot delete an unsafe path.", "warning", 3500);
        return;
      }
      if (typeof window !== "undefined" && options?.confirmed !== true) {
        const label = entry.kind === "directory" ? "folder" : "file";
        const confirmed = window.confirm(`Delete ${label} “${entry.name}”?`);
        if (!confirmed) {
          return;
        }
      }

      try {
        if (versionedHooks) {
          const deleted = await deleteVersionedEntry(entry, normalizedPath, versionedHooks);
          if (!deleted) {
            return;
          }
        } else {
          const response = await controllerClient.workspace.files.delete({
            projectId: activeProjectId,
            path: normalizedPath,
            recursive: entry.kind === "directory",
            runtimeId: effectiveRuntimeId ?? null,
          });
          if (!response?.ok) {
            throw new Error("Unable to delete entry.");
          }
          if (typeof response.rev === "string" && response.rev.trim().length > 0) {
            lastLocalCommitRef.current = { rev: response.rev.trim(), at: Date.now() };
          }
        }

        if (activeFilePathRef.current === entry.path) {
          setActiveFile(null);
          setViewerStateRef.current({ mode: "idle", entry: null, error: null });
        } else {
          setViewerStateRef.current((current) => {
            const currentPath = current.entry?.path;
            if (!currentPath) {
              return current;
            }
            if (
              normalizePath(currentPath) === normalizedPath ||
              normalizePath(currentPath).startsWith(`${normalizedPath}/`)
            ) {
              return { mode: "idle", entry: null, error: null };
            }
            return current;
          });
        }

        setExpandedDirectories((prev) => {
          const next = new Set(prev);
          for (const expanded of next) {
            if (expanded === normalizedPath || expanded.startsWith(`${normalizedPath}/`)) {
              next.delete(expanded);
            }
          }
          return next;
        });

        const parentPath = getParentPath(normalizedPath) ?? "";
        await loadDirectory(parentPath, { force: true });
        showStatus(entry.kind === "directory" ? "Folder deleted." : "File deleted.", "success", 2000);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to delete entry.";
        showStatus(message, "error", 4000);
      }
    },
    [
      activeFilePathRef,
      activeProjectId,
      deleteVersionedEntry,
      effectiveRuntimeId,
      getParentPath,
      isSafeWorkspaceRelativePath,
      lastLocalCommitRef,
      loadDirectory,
      normalizePath,
      readOnly,
      runtimeReady,
      setActiveFile,
      setViewerStateRef,
      showStatus,
      versioned,
    ],
  );

  handleDeleteExplorerEntryRef.current = handleDeleteExplorerEntry;

  // Pressing a folder row flips its disclosure at once and its listing
  // follows. A folder that was never listed is loaded even before the
  // workspace reports ready (as Focus does), so an expanded folder never
  // waits silently on a listing that was skipped or is still retrying.
  const toggleDirectory = useCallback(
    (entry: ControllerWorkspaceEntry) => {
      if (entry.kind !== "directory") {
        return;
      }
      const normalized = normalizePath(entry.path);
      const expanding = !expandedDirectories.has(normalized);
      setExpandedDirectories((prev) => {
        const next = new Set(prev);
        if (expanding) {
          next.add(normalized);
        } else {
          next.delete(normalized);
        }
        return next;
      });
      if (expanding && !directoryEntriesRef.current[normalized]) {
        void loadDirectory(normalized, { force: true, syncMode: "background" });
      }
      setViewerStateRef.current((current) => ({ ...current, entry, mode: "directory", error: null }));
      setActiveFile(null);
    },
    [expandedDirectories, loadDirectory, normalizePath, setActiveFile, setViewerStateRef],
  );

  // One source for the explorer's loading copy, in words a non-technical
  // person can read: the connection details stay in logs.
  const getDirectoryLoadingLabel = useCallback(
    (path: string): string => {
      if (!workspaceBrowseReady) {
        if (waitingForPreferredRuntime) {
          return "Waiting for your chosen machine…";
        }
        return (directoryEntries[path] ?? []).length > 0 ? "Reconnecting to your files…" : "Opening files…";
      }
      return (directoryAttemptsRef.current[path] ?? 0) > 0 ? "Still opening files…" : "Loading files…";
    },
    [directoryEntries, waitingForPreferredRuntime, workspaceBrowseReady],
  );

  // A folder's own state comes first: a listing that gave up says so even
  // while the workspace is still connecting. Without a load in flight, only
  // the root waits on the connection, because it is listed again once the
  // workspace is ready; any other folder would wait on nothing.
  const renderDirectoryStatus = useCallback(
    (path: string): ReactNode => {
      const status = directoryStatus[path];
      if (workspaceIssue && path === normalizedRootPath) return null;
      if (status === "error") {
        const isRoot = path === normalizedRootPath;
        const folderName = path.split("/").filter(Boolean).pop() ?? path;
        return (
          <span className="inline-flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500 dark:text-slate-400">
            {isRoot ? "Couldn't open your files." : "Couldn't open this folder."}
            <Button
              onPress={() => void loadDirectory(path, { force: true })}
              aria-label={isRoot ? "Retry opening your files" : `Retry opening ${folderName}`}
              variant="text"
              tone="muted"
              size="xs"
              radius="full"
            >
              Retry
            </Button>
          </span>
        );
      }
      if (status === "loading" || (!workspaceBrowseReady && path === normalizedRootPath)) {
        return (
          <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <Spinner aria-hidden="true" size="xs" tone="slate" />
            {getDirectoryLoadingLabel(path)}
          </span>
        );
      }
      return null;
    },
    [directoryStatus, getDirectoryLoadingLabel, loadDirectory, normalizedRootPath, workspaceBrowseReady, workspaceIssue],
  );

  const resolveCreateEntryParentPath = useCallback(() => {
    const lastSelection = lastExplorerSelectionRef.current;
    if (lastSelection?.kind === "directory" && lastSelection.path) {
      return normalizePath(lastSelection.path);
    }
    if (lastSelection?.kind === "file" && lastSelection.path) {
      return getParentPath(lastSelection.path) ?? normalizedRootPath;
    }
    const viewerEntry = viewerStateRef.current.entry;
    if (viewerEntry?.kind === "directory" && viewerEntry.path) {
      return normalizePath(viewerEntry.path);
    }
    if (viewerEntry?.kind === "file" && viewerEntry.path) {
      return getParentPath(viewerEntry.path) ?? normalizedRootPath;
    }
    const currentActivePath = activeFilePathRef.current;
    if (currentActivePath) {
      return getParentPath(currentActivePath) ?? normalizedRootPath;
    }
    return normalizedRootPath;
  }, [activeFilePathRef, getParentPath, normalizePath, normalizedRootPath, viewerStateRef]);

  return {
    directoryEntries,
    directoryEntriesRef,
    directoryStatus,
    setDirectoryEntries,
    setDirectoryStatus,
    expandedDirectories,
    setExpandedDirectories,
    toggleDirectory,
    lastExplorerSelectionRef,
    loadDirectory,
    explorerMenu,
    explorerMenuRef,
    setExplorerMenu,
    openExplorerMenu,
    handleEntryContextMenu,
    handleDeleteExplorerEntry,
    refreshFromWorkspaceCommit,
    renderDirectoryStatus,
    getDirectoryLoadingLabel,
    resolveCreateEntryParentPath,
    directoryRevsRef,
    keepFoldersRef,
  };
}
