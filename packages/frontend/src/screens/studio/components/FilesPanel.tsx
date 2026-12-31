import { DARK_DIVIDER_BORDER_CLASS, DARK_DIVIDER_CLASS, DARK_PANEL_BG_CLASS, DARK_PANEL_BORDER_CLASS, DARK_RAIL_HOVER_CLASS } from "../../../theme/darkSurfaces";
import { lazy, Suspense, ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { MenuTrigger } from "react-aria-components";
import { StudioMenu, StudioMenuItem } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import type { Monaco, OnMount } from "@monaco-editor/react";
import { HistoryControls } from "../../../components/HistoryControls";
import { Badge } from "../../../components/Badge";
import { Button, IconButton } from "../../../components/Button";
import { Card } from "../../../components/Card";
import { InlineNotice } from "../../../components/InlineNotice";
import { LIST_ROW_SURFACE_BASE, LIST_ROW_FOCUS_RING, listRowSurfaceToneClassName } from "../../../components/listRowStyles";
import type { MobilePageHeader } from "./MobileStudioNavigationHeader";
import { ARDialog } from "./ARDialog";
import { modelFormat, type ModelFormat } from "../../../ar/modelFile";
import type { ARWorkspaceProps, ModelEditorState, ModelRefresh } from "../../../ar/ARWorkspace";
import type { ModelPartViewer } from "./useModelPartFocus";
import { saveARCopy } from "./arWorkspaceSave";
import { FilesExplorerToolbar } from "./FilesExplorerToolbar";
import { ContentHeader } from "../../../components/ContentHeader";
import { MarkdownPreview } from "../../../components/MarkdownPreview";
import { type MarkdownOutlineItem } from "../../../components/markdownOutline";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Surface } from "../../../components/Surface";
import { Text } from "../../../components/Text";
import { useCode } from "../../../code/useCode";
import { useStatus } from "../../../status/useStatus";
import { useProject } from "../../../projects/useProject";
import {
  controllerClient,
  type ControllerWorkspaceEntry,
  type ControllerWorkspaceWriteResponse,
} from "../../../sdk/instafy";
import type { CodeFile } from "../../../types";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { useConversationFileOpener } from "../../../workspace/ConversationFileContext";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { useTouchLikeInput } from "../../../hooks/useTouchLikeInput";
import { useStudioDesktopLayout } from "../useStudioDesktopLayout";
import {
  CloudUpload,
  CubeScan,
  Collapse,
  Code,
  EditPencil,
  Eye,
  FloppyDisk,
  FolderPlus,
  MoreHoriz,
  NavArrowLeft,
  PagePlus,
  Refresh,
  Trash,
  Xmark,
} from "iconoir-react";
import { useRuntime } from "../../../runtime/useRuntime";
import { useTheme } from "../../../theme/ThemeProvider";
import { CodeEditor } from "./CodeEditor";
import { registerProxyInlineCompletionProviders } from "./editorInlineCompletions";
import { ensureStudioMonacoThemes, STUDIO_MONACO_DARK_THEME, STUDIO_MONACO_LIGHT_THEME } from "./monacoThemes";
import {
  useFilesPanelCreateEntries,
} from "./useFilesPanelCreateEntries";
import { fileViewFromChat, isPagePath, pageNeedsItsApp } from "./pagePreview";
import { useFilesPanelMarkdownState } from "./useFilesPanelMarkdownState";
import { WorkspacePagePreview } from "./WorkspacePagePreview";
import { useLiveEditorView } from "./useLiveEditorView";
import { useFilesPanelSaveShortcut } from "./useFilesPanelSaveShortcut";
import {
  type OpenWorkspaceFileEventDetail,
  type ViewerState,
  useFilesPanelViewerState,
} from "./useFilesPanelViewerState";
import { resolveViewerStateWithoutActiveFile } from "./filesPanelViewerSync";
import { describeFileViewerFacts } from "./filesViewerFooter";
import { FileDetailsButton, FileDetailsFooter } from "./FileDetailsFooter";
import { FileHistory, type UseFileVersion } from "./FileHistory";
import { ModelLinkReceivers, SavedModelActions, type ModelTabs } from "./SavedModelActions";
import { MapHistory } from "./MapHistory";
import { isMapConfigPath } from "./mapVersionPaths";
import { FileHistoryOpenContext } from "./fileHistoryOpen";
import { FilesExplorerTree } from "./FilesExplorerTree";
import {
  type DirectoryEntries,
  type FilesTreeVersionedOptions,
  type ViewerActionHandlers,
  useFilesPanelWorkspaceTree,
} from "./useFilesPanelWorkspaceTree";
import type { FilesPanelMobileView } from "../../studioFilesMobileView";
import { getStudioWorkspaceOwnerKey, type StudioDirectoryListingListener } from "../useStudioKnownFiles";
import { currentConflictText, type WorkspaceFileStaleNotice } from "./workspaceFileStaleNoticeStore";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import {
  filesOwnRevisions,
  isFileBufferDirty,
  isVersionedFilesMode,
  mergeNewFileBuffers,
  type FilesVersioning,
} from "./filesVersioning";
import type { FilesCreateVersionedOptions } from "./useFilesPanelCreateEntries";
import { useFilesPanelSave } from "./useFilesPanelSave";
import { SAVE_COPY, type SaveCopy } from "./versioningCopy";

const ignoreEmbeddedNavigation = () => {};

const runtimeControllerEnabled = controllerClient.core.enabled;

type FilesPanelRenderMode = "workspace" | "portal";

export interface FileArtifactDetails {
  path: string;
  unavailable?: boolean;
  dirty?: boolean;
  blobOid?: string;
  startLine?: number;
  endLine?: number;
  scalePercent?: number;
  yaw?: number;
}

type SelectionEditor = Pick<Parameters<OnMount>[0], "getSelection" | "onDidChangeCursorSelection" | "onDidDispose">;

interface FilesPanelProps {
  /** Local guard against replacing a viewer during cross-device resume. */
  onViewProtectionChange?: (protectedView: boolean) => void;
  /** The selected conversation file is gone or has become a directory. */
  onMissingFile?: (path: string) => void;
  onArtifactDetails?: (details: FileArtifactDetails | null) => void;
  modelPartViewer?: ModelPartViewer;
  modelTabs?: ModelTabs;
  onUseVersion?: UseFileVersion;
  /** Chat owns conflict resolution. A hidden transcript can offer review from its editor. */
  conflictNotice?: WorkspaceFileStaleNotice | null;
  onReviewConflict?: () => void;
  /** A conversation owns selection; suppress global file-tab navigation. */
  embeddedOpenRequest?: OpenWorkspaceFileEventDetail | null;
  initialRootPath?: string;
  tabsSlot?: ReactNode | null;
  renderMode?: FilesPanelRenderMode;
  previewOwnerId: string | null;
  showExplorer?: boolean;
  explorerPortalTarget?: HTMLDivElement | null;
  explorerHeaderPortalTarget?: HTMLElement | null;
  renderMobileExplorerHeader?: (header: MobilePageHeader) => ReactNode;
  mobileView?: FilesPanelMobileView;
  onMobileViewChange?: (value: FilesPanelMobileView) => void;
  onRequestOpenExplorer?: () => void;
  onRequestCloseExplorer?: () => void;
  onDirectoryEntriesLoaded?: StudioDirectoryListingListener;
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "webp",
  "ico",
  "avif",
  "svg"
]);

const TEXT_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "css",
  "scss",
  "sass",
  "less",
  "pcss",
  "html",
  "htm",
  "md",
  "mdx",
  "txt",
  "yaml",
  "yml",
  "graphql",
  "gql",
  "sql",
  "py",
  "rb",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "m",
  "mm",
  "swift",
  "sh",
  "bash",
  "zsh",
  "env",
  "lock",
  "toml",
  "ini",
  "conf",
  "config",
  "prisma",
  "php",
  "pl",
  "lua",
  "hs"
]);

const EMPTY_DIRECTORY_PLACEHOLDER = ".instafy.keep";
const SAVE_SHORTCUT_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? "") ? "⌘S" : "Ctrl+S";
const INSTAFY_ROOT_ENTRY_NAMES = new Set([".agents", ".instafy", "AGENTS.md", "AGENTS.py", "INSTAFY.md"]);

const ARWorkspace = lazy(() => import("../../../ar/ARWorkspace"));

function normalizePath(path: string): string {
  if (!path) {
    return "";
  }
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function isSafeWorkspaceRelativePath(path: string): boolean {
  const normalized = normalizePath(path);
  if (!normalized) {
    return false;
  }
  const segments = normalized.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function getParentPath(path: string): string | null {
  const normalized = normalizePath(path);
  if (!normalized) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.length <= 1) {
    return "";
  }
  segments.pop();
  return segments.join("/");
}

function getEditorLanguage(path: string | undefined | null): string {
  if (!path) {
    return "plaintext";
  }

  const normalized = normalizePath(path);
  const fileName = normalized.split("/").pop()?.toLowerCase() ?? "";

  if (fileName === "dockerfile" || fileName.endsWith(".dockerfile")) {
    return "dockerfile";
  }

  const extension = extractExtension(fileName)?.toLowerCase() ?? "";

  switch (extension) {
    case "tsx":
      return "typescriptreact";
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "jsx":
    case "js":
    case "mjs":
    case "cjs":
      return "javascript";
    case "json":
    case "jsonc":
      return "json";
    case "css":
    case "pcss":
      return "css";
    case "scss":
      return "scss";
    case "sass":
      return "sass";
    case "less":
      return "less";
    case "html":
    case "htm":
      return "html";
    case "md":
    case "mdx":
      return "markdown";
    case "yml":
    case "yaml":
      return "yaml";
    case "sql":
      return "sql";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "java":
      return "java";
    case "kt":
    case "kts":
      return "kotlin";
    case "c":
    case "h":
      return "c";
    case "cpp":
    case "cc":
    case "cxx":
    case "hpp":
    case "hh":
    case "hxx":
      return "cpp";
    case "cs":
      return "csharp";
    case "rb":
      return "ruby";
    case "php":
      return "php";
    case "pl":
      return "perl";
    case "lua":
      return "lua";
    case "m":
    case "mm":
      return "objective-c";
    case "swift":
      return "swift";
    case "sh":
    case "bash":
    case "zsh":
      return "shell";
    case "ps1":
      return "powershell";
    case "gql":
    case "graphql":
      return "graphql";
    case "xml":
      return "xml";
    case "ini":
    case "env":
    case "conf":
    case "toml":
      return "ini";
    case "config":
      return "xml";
    default:
      return "plaintext";
  }
}

function shouldShowEditorLineNumbers(path: string | undefined | null): boolean {
  if (!path) {
    return true;
  }

  const normalized = normalizePath(path);
  const fileName = normalized.split("/").pop()?.toLowerCase() ?? "";
  const extension = extractExtension(normalized)?.toLowerCase() ?? "";
  const language = getEditorLanguage(normalized);

  if (
    fileName === "readme" ||
    fileName === "license" ||
    fileName === "copying" ||
    fileName === "notice" ||
    fileName === "authors" ||
    fileName === "changelog" ||
    fileName === "changes"
  ) {
    return false;
  }

  if (extension === "md" || extension === "mdx" || extension === "txt" || extension === "rst") {
    return false;
  }

  if (!extension && (language === "plaintext" || language === "markdown")) {
    return false;
  }

  return true;
}

function isImageEntry(entry: ControllerWorkspaceEntry): boolean {
  const mime = entry.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("image/")) {
    return true;
  }
  const extension = entry.extension?.toLowerCase() ?? extractExtension(entry.path);
  return extension ? IMAGE_EXTENSIONS.has(extension) : false;
}

function isLikelyTextEntry(entry: ControllerWorkspaceEntry): boolean {
  if (modelFormat(entry.path)) return false;
  if (entry.kind !== "file") {
    return false;
  }
  const mime = entry.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("text/")) {
    return true;
  }
  if (mime === "application/json" || mime === "application/javascript" || mime === "application/typescript") {
    return true;
  }
  const fileName = normalizePath(entry.path).split("/").pop() ?? "";
  if (fileName.startsWith(".")) {
    return true;
  }
  const extension = extractExtension(entry.path);
  if (!extension) {
    return true;
  }
  return TEXT_EXTENSIONS.has(extension);
}

function extractExtension(path: string): string | null {
  const normalized = normalizePath(path);
  if (!normalized) {
    return null;
  }
  const lastSlash = normalized.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) {
    return null;
  }
  return fileName.slice(lastDot + 1).toLowerCase();
}

function createEntryFromCodeFile(file: CodeFile): ControllerWorkspaceEntry {
  return {
    name: file.label ?? (file.path.includes("/") ? file.path.split("/").pop() ?? file.path : file.path),
    path: file.path,
    kind: "file",
    size: file.size ?? null,
    modified: file.modifiedAt ?? null,
    mimeType: file.mimeType ?? null,
    extension: extractExtension(file.path),
    hasChildren: false
  };
}

function isMarkdownWorkspacePath(path: string | undefined | null): boolean {
  if (!path) {
    return false;
  }
  const normalized = normalizePath(path).toLowerCase();
  return normalized.endsWith(".md") || normalized.endsWith(".mdx");
}

/** Files with a view of their own beside their text: Markdown, and a web page that shows by itself. */
function hasPreview(file: Pick<CodeFile, "path" | "modified">): boolean {
  return isMarkdownWorkspacePath(file.path) || (isPagePath(file.path) && !pageNeedsItsApp(file.modified));
}

function sortEntries(entries: ControllerWorkspaceEntry[]): ControllerWorkspaceEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind === b.kind) {
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    }
    if (a.kind === "directory") {
      return -1;
    }
    if (b.kind === "directory") {
      return 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function isInstafyManagedPath(path: string): boolean {
  const normalized = normalizePath(path);
  if (!normalized) {
    return false;
  }
  const [firstSegment] = normalized.split("/");
  if (firstSegment === ".agents" || firstSegment === ".instafy") {
    return true;
  }
  return INSTAFY_ROOT_ENTRY_NAMES.has(normalized);
}

export function FilesPanel({
  onViewProtectionChange,
  onMissingFile,
  conflictNotice,
  onReviewConflict,
  embeddedOpenRequest,
  onArtifactDetails,
  modelPartViewer,
  modelTabs,
  onUseVersion,
  initialRootPath,
  tabsSlot = null,
  renderMode = "workspace",
  previewOwnerId,
  showExplorer = true,
  explorerPortalTarget,
  explorerHeaderPortalTarget,
  renderMobileExplorerHeader,
  mobileView: controlledMobileView,
  onMobileViewChange,
  onRequestOpenExplorer,
  onRequestCloseExplorer,
  onDirectoryEntriesLoaded,
}: FilesPanelProps) {
  const { workspace, setActiveFile, updateFileContent, updateWorkspace, undo, redo, historyLength, futureLength } = useCode();
  const {
    effectiveRuntimeId,
    runtimeReady,
    waitingForPreferredRuntime,
    localWorkspace,
    desktopOrigin,
  } = useRuntime();
  const workspaceOwnerKey = getStudioWorkspaceOwnerKey({ effectiveRuntimeId, localWorkspace, desktopOrigin });
  const { showStatus } = useStatus();
  const { activeProjectId, projectCapabilitiesResolved, canWriteProject } = useProject();
  const { issue: workspaceIssue } = useWorkspaceAvailability();
  const workspaceWritesBlocked = workspaceIssue !== null;
  const projectWriteDisabled =
    projectCapabilitiesResolved === false || canWriteProject === false;
  // How the default origin keeps versions. Legacy (the stateful gateway, or
  // unknown) keeps today's two saves and routing; the stateless gateway and
  // Desktop origins get one Save pinned to that origin. The active hook never
  // pairs this project with the previous project's origin after a switch.
  const versioningState = useActiveWorkspaceVersioning();
  const filesVersioning = useMemo<FilesVersioning>(
    () => ({ mode: versioningState.mode, originId: versioningState.originId }),
    [versioningState.mode, versioningState.originId],
  );
  const versioned = isVersionedFilesMode(filesVersioning);
  const originAvailable =
    Boolean(desktopOrigin?.endpoint) && desktopOrigin?.presence?.status !== "offline";
  // Shared by every Files panel instance (main, explorer portal, chat): a
  // commit this tab wrote is not a reason for any of them to reload.
  const ownRevisions = filesOwnRevisions();
  const { openFileTab, openPanelTab, requestUrlPush } = useWorkspaceTabs();
  const isLargeScreen = useStudioDesktopLayout();
  const touchExplorer = useTouchLikeInput() && !isLargeScreen;
  const { resolvedTheme } = useTheme();
  const [rootPath, setRootPath] = useState<string>(() => normalizePath(initialRootPath ?? ""));
  const [fileViewerReturnTarget, setFileViewerReturnTarget] = useState<"assistant" | null>(null);
  const activeProjectIdRef = useRef<string | null>(activeProjectId ?? null);
  const handleOpenProjects = useCallback(() => {
    openPanelTab("projects", { activate: true });
    onRequestCloseExplorer?.();
  }, [onRequestCloseExplorer, openPanelTab]);

  const handleOpenChat = useCallback(() => {
    setFileViewerReturnTarget(null);
    openPanelTab("chat", { activate: true });
    onRequestCloseExplorer?.();
  }, [onRequestCloseExplorer, openPanelTab]);

  const editorContainerRef = useRef<HTMLElement | null>(null);
  const markdownPreviewContainerRef = useRef<HTMLDivElement | null>(null);
  const rootExplorerMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineCompletionCleanupRef = useRef<(() => void) | null>(null);
  const pendingEditorFocusRef = useRef(false);
  const activeFilePathRef = useRef<string | null>(null);
  const activeFileDraftRef = useRef<{ fileId: string | null; value: string | null }>({
    fileId: null,
    value: null,
  });
  const activeFileGeneratedRef = useRef<{ fileId: string | null; value: string | null }>({
    fileId: null,
    value: null,
  });
  const saveDraftShortcutHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const saveVersionShortcutHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const lastLocalCommitRef = useRef<{ rev: string; at: number } | null>(null);
  const [activeFileHasVersionChanges, setActiveFileHasVersionChanges] = useState<boolean | null>(null);
  const activeFileVersionEpochRef = useRef(0);
  const viewerStateBridgeRef = useRef<ViewerState>({ mode: "idle", entry: null, error: null });
  const setViewerStateBridgeRef = useRef<
    (nextState: SetStateAction<ViewerState>) => void
  >(() => undefined);
  const viewerActionsRef = useRef<ViewerActionHandlers | null>(null);

  const [uncontrolledMobileView, setUncontrolledMobileView] =
    useState<FilesPanelMobileView>("tree");
  const mobileView = controlledMobileView ?? uncontrolledMobileView;
  const setMobileView = useCallback(
    (value: SetStateAction<FilesPanelMobileView>) => {
      const resolvedValue =
        typeof value === "function"
          ? (value as (current: FilesPanelMobileView) => FilesPanelMobileView)(mobileView)
          : value;
      if (controlledMobileView !== undefined) {
        onMobileViewChange?.(resolvedValue);
        return;
      }
      setUncontrolledMobileView(resolvedValue);
    },
    [controlledMobileView, mobileView, onMobileViewChange],
  );
  const handOffPortalPreview = useCallback(
    (entry: ControllerWorkspaceEntry): boolean => {
      if (renderMode === "portal" && isLargeScreen && activeProjectId && modelFormat(entry.path)) {
        requestUrlPush();
        openFileTab({ id: entry.path, path: entry.path, label: entry.name });
        return true;
      }
      if (
        renderMode !== "portal" ||
        isLargeScreen ||
        !activeProjectId ||
        typeof window === "undefined"
      ) {
        return false;
      }

      const handoffId =
        typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `workspace-file-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const detail: OpenWorkspaceFileEventDetail = {
        handoffId,
        path: entry.path,
        projectId: activeProjectId,
      };
      const runtimeWindow = window as typeof window & {
        __INSTAFY_OPEN_WORKSPACE_FILE_ACK__?: string | null;
        __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: OpenWorkspaceFileEventDetail | null;
      };
      runtimeWindow.__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__ = detail;
      requestUrlPush();
      openPanelTab("code");
      setMobileView("viewer");
      let attempts = 0;
      const notifyDestination = () => {
        if (runtimeWindow.__INSTAFY_OPEN_WORKSPACE_FILE_ACK__ === handoffId) {
          return;
        }
        window.dispatchEvent(
          new CustomEvent<OpenWorkspaceFileEventDetail>("instafy:open-workspace-file", {
            detail,
          }),
        );
        attempts += 1;
        if (attempts < 30) {
          window.requestAnimationFrame(notifyDestination);
        }
      };
      window.requestAnimationFrame(notifyDestination);
      return true;
    },
    [
      activeProjectId,
      isLargeScreen,
      openFileTab,
      openPanelTab,
      renderMode,
      requestUrlPush,
      setMobileView,
    ],
  );
  const handleBackToFileList = useCallback(() => {
    setFileViewerReturnTarget(null);
    onRequestOpenExplorer?.();
    if (controlledMobileView === undefined) {
      setUncontrolledMobileView("tree");
    }
  }, [controlledMobileView, onRequestOpenExplorer]);
  const handleMobileViewerBack = useCallback(() => {
    if (fileViewerReturnTarget === "assistant") {
      handleOpenChat();
      return;
    }
    handleBackToFileList();
  }, [fileViewerReturnTarget, handleBackToFileList, handleOpenChat]);
  const handleOpenWorkspaceFileEvent = useCallback((detail: OpenWorkspaceFileEventDetail) => {
    setFileViewerReturnTarget(detail.returnTarget === "assistant" ? "assistant" : null);
  }, []);
  const [saveMode, setSaveMode] = useState<null | "draft" | "version">(null);
  const resetTrackingRef = useRef<{ projectId: string | null; initialRoot: string }>({
    projectId: activeProjectId ?? null,
    initialRoot: normalizePath(initialRootPath ?? "")
  });

  const normalizedRootPath = useMemo(() => normalizePath(rootPath), [rootPath]);
  const explorerPortalEnabled = explorerPortalTarget !== null && explorerPortalTarget !== undefined;
  const showExplorerInline = showExplorer && !explorerPortalEnabled;

  const activeFile = useMemo(() => {
    if (!workspace.activeFileId) {
      return null;
    }
    if (embeddedOpenRequest !== undefined && workspace.activeFileId !== embeddedOpenRequest?.path) return null;
    return workspace.files.find((file) => file.id === workspace.activeFileId) ?? null;
  }, [embeddedOpenRequest, workspace.activeFileId, workspace.files]);

  const {
    markdownView,
    setMarkdownView,
    markdownOutlines,
    markdownOutlineLoadingPaths,
    expandedMarkdownPaths,
    collapsedMarkdownSectionKeys,
    handleToggleMarkdownOutline,
    handleToggleMarkdownSectionCollapse,
    queueMarkdownHeadingJump,
  } = useFilesPanelMarkdownState({
    activeFile,
    activeProjectId,
    effectiveRuntimeId,
    markdownPreviewContainerRef,
    normalizePath,
    isMarkdownWorkspacePath,
  });

  const getActiveEditorValue = useCallback((): string | null => {
    const container = editorContainerRef.current;
    // Switching to Markdown preview detaches Monaco. Its disposed instance
    // can still return an empty string, even when the saved file isn't empty.
    if (!container?.isConnected) return null;
    const instance =
      (container as unknown as { __studioEditorInstance?: unknown }).__studioEditorInstance;

    if (!instance || typeof instance !== "object") {
      return null;
    }

    const directGetValue = (instance as { getValue?: () => string }).getValue;
    if (typeof directGetValue === "function") {
      try {
        const value = directGetValue.call(instance);
        return typeof value === "string" ? value : null;
      } catch {
        return null;
      }
    }

    const model = (instance as { getModel?: () => unknown }).getModel?.();
    const modelGetValue = model && typeof model === "object" ? (model as { getValue?: () => string }).getValue : null;
    if (typeof modelGetValue === "function") {
      try {
        const value = modelGetValue.call(model);
        return typeof value === "string" ? value : null;
      } catch {
        return null;
      }
    }

    return null;
  }, []);

  const getPendingActiveFileContent = useCallback((): string | null => {
    if (!activeFile) {
      return null;
    }
    const fromEditor = getActiveEditorValue();
    if (typeof fromEditor === "string") {
      return fromEditor;
    }
    if (
      activeFileDraftRef.current.fileId === activeFile.id &&
      typeof activeFileDraftRef.current.value === "string"
    ) {
      return activeFileDraftRef.current.value;
    }
    return activeFile.modified;
  }, [activeFile, getActiveEditorValue]);

  useEffect(() => {
    if (!activeFile) {
      activeFileDraftRef.current = { fileId: null, value: null };
      activeFileGeneratedRef.current = { fileId: null, value: null };
      return;
    }
    activeFileDraftRef.current = { fileId: activeFile.id, value: activeFile.modified };
    activeFileGeneratedRef.current = { fileId: activeFile.id, value: activeFile.generated };
  }, [activeFile]);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId ?? null;
  }, [activeProjectId]);

  const activeFilePath = activeFile?.path ?? null;
  useEffect(() => {
    activeFilePathRef.current = activeFilePath;
    const container = editorContainerRef.current;
    if (container) {
      if (activeFilePath) {
        container.setAttribute("data-studio-editor", "true");
        container.setAttribute("data-studio-editor-path", activeFilePath);
      } else {
        container.removeAttribute("data-studio-editor-path");
      }
    }
    if (typeof window === "undefined" || !import.meta.env.DEV) {
      return;
    }
    const registryKey = activeFilePath;
    return () => {
      if (!registryKey) {
        return;
      }
      const globalObject = window as unknown as { __STUDIO_MONACO__?: Map<string, unknown> };
      globalObject.__STUDIO_MONACO__?.delete(registryKey);
    };
  }, [activeFilePath]);

  const dirtyFileIds = useMemo(() => {
    const ids = new Set<string>();
    workspace.files.forEach((file) => {
      if (isFileBufferDirty(file)) {
        ids.add(file.id);
      }
    });
    return ids;
  }, [workspace.files]);
  const workspaceFilesRef = useRef(workspace.files);
  workspaceFilesRef.current = workspace.files;
  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  // Writes need a ready runtime in legacy mode; in the versioned modes they
  // go to the default origin, so they need that origin and write access.
  const writeReady = !workspaceWritesBlocked && (versioned ? originAvailable : runtimeReady);

  const presentWriteFailure = useCallback(
    (copy: SaveCopy, retry: () => void) => {
      const action = copy.action;
      const onAction =
        action?.kind === "resolve"
          ? () => {
              if (onReviewConflict) return onReviewConflict();
              requestUrlPush();
              openPanelTab("chat", { activate: true });
            }
          : action?.kind === "open_secrets"
            ? () => {
                requestUrlPush();
                openPanelTab("secrets", { activate: true });
              }
            : action?.kind === "retry"
              ? retry
              : null;
      showStatus(
        copy.message,
        "error",
        8000,
        action && onAction ? { actionLabel: action.label, onAction } : undefined,
      );
    },
    [onReviewConflict, openPanelTab, requestUrlPush, showStatus],
  );

  const discardBuffers = useCallback(
    (path: string) => {
      const prefix = `${path}/`;
      updateWorkspace(
        (current) => {
          const files = current.files.filter((file) => file.path !== path && !file.path.startsWith(prefix));
          if (files.length === current.files.length) {
            return current;
          }
          const activeKept = files.some((file) => file.id === current.activeFileId);
          return { ...current, files, activeFileId: activeKept ? current.activeFileId : null };
        },
        { recordHistory: false },
      );
    },
    [updateWorkspace],
  );

  const treeVersionedOptions = useMemo<FilesTreeVersionedOptions | null>(
    () =>
      versioned
        ? {
            ownRevisions,
            // As this tab's last save left it, even before React shows it.
            getBuffer: (path) => {
              const buffer = workspaceFilesRef.current.find((file) => file.id === path) ?? null;
              return buffer ? ownRevisions.latest(activeProjectId, buffer) : null;
            },
            discardBuffers,
            writeReady: !projectWriteDisabled && !workspaceWritesBlocked && originAvailable,
            onWriteFailure: presentWriteFailure,
          }
        : null,
    [activeProjectId, discardBuffers, originAvailable, ownRevisions, presentWriteFailure, projectWriteDisabled, versioned, workspaceWritesBlocked],
  );
  const dirtyFileIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    dirtyFileIdsRef.current = dirtyFileIds;
  }, [dirtyFileIds]);

  const workspaceOriginOnline =
    localWorkspace?.status === "online" ||
    localWorkspace?.presenceStatus === "online" ||
    localWorkspace?.presenceStatus === "degraded" ||
    Boolean(
      desktopOrigin?.endpoint &&
        (desktopOrigin.mode ?? "").toLowerCase() === "hosted",
    );
  const workspaceBrowseReady = runtimeReady || workspaceOriginOnline;

  const {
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
  } = useFilesPanelWorkspaceTree({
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
    viewerStateRef: viewerStateBridgeRef,
    setViewerStateRef: setViewerStateBridgeRef,
    waitingForPreferredRuntime,
    workspaceBrowseReady,
    workspaceOwnerId: previewOwnerId,
    workspaceOwnerKey,
    onDirectoryEntriesLoaded,
    readOnly: projectWriteDisabled || workspaceWritesBlocked,
    versioning: filesVersioning,
    versionedOptions: treeVersionedOptions,
  });

  const refreshActiveFileVersionStatus = useCallback(
    async (path: string | null) => {
      const normalizedPath = normalizePath(path ?? "");
      // The per-file "has version changes" flag belongs to Save version; the
      // versioned modes save every edit as a version and never ask for it.
      if (versioned || !activeProjectId || !runtimeReady || !normalizedPath) {
        setActiveFileHasVersionChanges(null);
        return;
      }
      activeFileVersionEpochRef.current += 1;
      const epoch = activeFileVersionEpochRef.current;

      const status = await controllerClient.workspace.git.fetchStatus({
        projectId: activeProjectId,
        runtimeId: effectiveRuntimeId ?? null,
      }).catch(() => null);

      if (activeFileVersionEpochRef.current !== epoch) {
        return;
      }
      if (!status || !status.supported) {
        return;
      }

      setActiveFileHasVersionChanges(
        status.dirtyPaths.some((entry) => normalizePath(entry.path) === normalizedPath),
      );
    },
    [activeProjectId, effectiveRuntimeId, runtimeReady, versioned],
  );

  useEffect(() => {
    setActiveFileHasVersionChanges(null);
    void refreshActiveFileVersionStatus(activeFilePath);
  }, [activeFilePath, refreshActiveFileVersionStatus]);

  const previousIsLargeScreenRef = useRef<boolean | null>(null);
  useEffect(() => {
    const previous = previousIsLargeScreenRef.current;
    previousIsLargeScreenRef.current = isLargeScreen;
    if (isLargeScreen && previous === false) {
      setMobileView("tree");
    }
  }, [isLargeScreen, setMobileView]);

  useEffect(() => {
    return () => {
      inlineCompletionCleanupRef.current?.();
      inlineCompletionCleanupRef.current = null;
      const container = editorContainerRef.current;
      if (!container) {
        return;
      }
      container.removeAttribute("data-studio-editor");
      container.removeAttribute("data-studio-editor-path");
      delete (container as unknown as { __studioEditorInstance?: unknown }).__studioEditorInstance;
      editorContainerRef.current = null;
    };
  }, []);

  const handleEditorWillMount = useCallback((monaco: Monaco | null) => {
    ensureStudioMonacoThemes(monaco);
    if (monaco && !inlineCompletionCleanupRef.current) {
      inlineCompletionCleanupRef.current = registerProxyInlineCompletionProviders(monaco, {
        getProjectId: () => activeProjectIdRef.current,
        getFilePath: () => activeFilePathRef.current,
      });
    }

    if (monaco?.languages?.typescript) {
      monaco.languages.typescript.typescriptDefaults.setCompilerOptions({
        target: monaco.languages.typescript.ScriptTarget.ESNext,
        allowNonTsExtensions: true,
        allowJs: true,
        module: monaco.languages.typescript.ModuleKind.ESNext,
        moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
        jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
        jsxImportSource: "react",
        esModuleInterop: true,
        resolveJsonModule: true,
        skipLibCheck: true,
        noEmit: true,
        useDefineForClassFields: false,
        allowSyntheticDefaultImports: true
      });
      monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: false,
        noSuggestionDiagnostics: true,
        diagnosticCodesToIgnore: Array.from([1375, 1378, 2307, 7016, 8010])
      });
      monaco.languages.typescript.typescriptDefaults.setEagerModelSync(true);
    }
  }, []);

  const editorPath = onArtifactDetails ? activeFilePath : null;
  const [selectionEditor, setSelectionEditor] = useState<{ path: string; editor: SelectionEditor } | null>(null);
  const handleEditorDidMount = useCallback(
    (
      editorInstance: SelectionEditor & {
        getContainerDomNode?: () => HTMLElement | null;
        addCommand?: (keybinding: number, handler: () => void) => unknown;
        focus?: () => void;
      },
      monaco: Monaco | null
    ) => {
      if (editorPath) {
        setSelectionEditor({ path: editorPath, editor: editorInstance });
        editorInstance.onDidDispose(() => setSelectionEditor(current => current?.editor === editorInstance ? null : current));
      }
      const container = editorInstance?.getContainerDomNode?.();
      if (container) {
        editorContainerRef.current = container;
        container.setAttribute("data-studio-editor", "true");
        if (activeFilePathRef.current) {
          container.setAttribute("data-studio-editor-path", activeFilePathRef.current);
        }
        (container as unknown as { __studioEditorInstance?: typeof editorInstance }).__studioEditorInstance =
          editorInstance;
      }
      if (pendingEditorFocusRef.current && typeof editorInstance?.focus === "function") {
        pendingEditorFocusRef.current = false;
        window.setTimeout(() => {
          try {
            editorInstance.focus?.();
          } catch (error) {
            console.warn("[files-panel] failed to focus editor after mount", error);
          }
        }, 0);
      }
      if (monaco && typeof editorInstance?.addCommand === "function") {
        editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          const handler = saveVersionShortcutHandlerRef.current;
          if (handler) {
            void handler();
          }
        });
        editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => {
          const handler = saveDraftShortcutHandlerRef.current;
          if (handler) {
            void handler();
          }
        });
      }
      if (typeof window === "undefined" || !import.meta.env.DEV) {
        return;
      }
      const globalObject = window as unknown as {
        __STUDIO_MONACO__?: Map<string, { editor: typeof editorInstance }>;
      };
      if (!globalObject.__STUDIO_MONACO__) {
        globalObject.__STUDIO_MONACO__ = new Map();
      }
      const path = activeFilePathRef.current;
      if (path) {
        globalObject.__STUDIO_MONACO__!.set(path, { editor: editorInstance });
      }
    },
    [editorPath]
  );

  const focusEditorWhenReady = useCallback(() => {
    pendingEditorFocusRef.current = true;
    if (typeof window === "undefined") {
      return;
    }

    let attempts = 0;
    const maxAttempts = 8;
    const attemptFocus = () => {
      const container = editorContainerRef.current;
      const instance =
        container &&
        (container as unknown as { __studioEditorInstance?: { focus?: () => void } }).__studioEditorInstance
          ? (container as unknown as { __studioEditorInstance?: { focus?: () => void } }).__studioEditorInstance
          : null;

      if (!instance || typeof instance.focus !== "function") {
        if (attempts >= maxAttempts) {
          return;
        }
        attempts += 1;
        window.setTimeout(attemptFocus, 50);
        return;
      }

      pendingEditorFocusRef.current = false;
      try {
        instance.focus();
      } catch (error) {
        console.warn("[files-panel] failed to focus editor", error);
      }
    };

    attemptFocus();
  }, []);

  const beforeTextRefresh = useLiveEditorView(
    editorContainerRef, activeFile, JSON.stringify([previewOwnerId, activeProjectId, workspaceOwnerKey]),
  );
  const {
    viewerState,
    viewerStateRef,
    setViewerState,
    ensureEntryVisible,
    focusDirectory,
    markTextRefresh,
    openTextFile,
    openImageFile,
    openUnsupportedFile,
    openFileFromEvent,
  } = useFilesPanelViewerState({
    workspaceOwnerKey,
    beforeTextRefresh,
    getActiveEditorValue,
    embedded: embeddedOpenRequest !== undefined,
    acceptExternalOpenEvents: embeddedOpenRequest === undefined && renderMode !== "portal",
    activeFile,
    activeProjectId,
    directoryEntriesRef,
    editorContainerRef,
    effectiveRuntimeId,
    getParentPath,
    isImageEntry,
    isLargeScreen,
    isLikelyTextEntry,
    isMarkdownWorkspacePath,
    lastExplorerSelectionRef,
    loadDirectory,
    normalizePath,
    normalizedRootPath,
    onOpenWorkspaceFileEvent: handleOpenWorkspaceFileEvent,
    openFileTab: embeddedOpenRequest === undefined ? openFileTab : ignoreEmbeddedNavigation,
    previewOwnerId,
    queueMarkdownHeadingJump,
    requestUrlPush: embeddedOpenRequest === undefined ? requestUrlPush : ignoreEmbeddedNavigation,
    setActiveFile,
    setExpandedDirectories,
    setMarkdownView,
    setMobileView,
    setRootPath,
    setSearchTerm,
    showStatus,
    updateWorkspace,
    workspaceFiles: workspace.files,
    activeFilePathRef,
    versioning: filesVersioning,
    ownRevisions: versioned ? ownRevisions : null,
  });

  const originReady = versioningState.resolved || (!versioningState.originPending && !filesVersioning.originId);
  const embeddedOpenRef = useRef({ openFileFromEvent, onMissingFile });
  embeddedOpenRef.current = { openFileFromEvent, onMissingFile: originReady ? onMissingFile : undefined };
  const retryEmbedded = useRef<(() => void) | null>(null);
  const recheckPart = useRef<(() => void) | null>(null);
  const recheckingLink = useRef<OpenWorkspaceFileEventDetail | null>(null);
  useEffect(() => {
    if (!embeddedOpenRequest) return;
    const abort = new AbortController();
    const open = () => {
      const current = embeddedOpenRef.current;
      void current.openFileFromEvent({ ...embeddedOpenRequest, preserveDraft: true, signal: abort.signal },
        current.onMissingFile);
    };
    retryEmbedded.current = open;
    if (recheckPart.current) {
      recheckingLink.current = embeddedOpenRequest;
      recheckPart.current();
    } else open();
    return () => {
      abort.abort();
      retryEmbedded.current = null;
      recheckingLink.current = null;
    };
  }, [embeddedOpenRequest, effectiveRuntimeId, workspaceOwnerKey]);
  // A probe can switch the listing route mid-open. Retry an inconclusive
  // lookup, without remounting an already loaded editor and losing edits.
  const wasOriginReady = useRef(originReady);
  useEffect(() => {
    const justResolved = originReady && !wasOriginReady.current;
    wasOriginReady.current = originReady;
    const { mode } = viewerStateRef.current;
    if (justResolved && (mode === "loading" || mode === "error")) retryEmbedded.current?.();
  }, [originReady, viewerStateRef]);

  useLayoutEffect(() => {
    viewerStateBridgeRef.current = viewerState;
  }, [viewerState]);

  useEffect(() => {
    setViewerStateBridgeRef.current = setViewerState;
  }, [setViewerState]);

  useEffect(() => {
    const normalizedInitial = normalizePath(initialRootPath ?? "");
    const nextProjectId = activeProjectId ?? null;
    const previous = resetTrackingRef.current;
    const projectChanged = previous.projectId !== nextProjectId;
    const rootChanged = previous.initialRoot !== normalizedInitial;
    resetTrackingRef.current = { projectId: nextProjectId, initialRoot: normalizedInitial };

    if (!projectChanged && !rootChanged) {
      return;
    }

    const shouldPreserveSelection =
      !projectChanged &&
      normalizedInitial.length === 0 &&
      (workspace.activeFileId !== null || workspace.files.length > 0);

    if (shouldPreserveSelection) {
      return;
    }

    setActiveFile(null);
    setDirectoryEntries({});
    setDirectoryStatus({});
    setExpandedDirectories(new Set());
    setRootPath(normalizedInitial);
    setSearchTerm("");
    setViewerState({ mode: "idle", entry: null, error: null });
    setMobileView("tree");
  }, [
    activeProjectId,
    initialRootPath,
    setActiveFile,
    setDirectoryEntries,
    setDirectoryStatus,
    setExpandedDirectories,
    setMobileView,
    setViewerState,
    workspace.activeFileId,
    workspace.files.length,
  ]);

  const createVersionedOptions = useMemo<FilesCreateVersionedOptions | null>(
    () =>
      versioned
        ? {
            ownRevisions,
            directoryRevsRef,
            directoryEntriesRef,
            keepFoldersRef,
            hasBuffer: (path) => workspaceFilesRef.current.some((file) => file.id === path),
            createBuffer: (path) => {
              const label = path.split("/").pop() ?? path;
              updateWorkspace(
                (current) =>
                  current.files.some((file) => file.id === path)
                    ? current
                    : {
                        ...current,
                        files: [
                          ...current.files,
                          {
                            id: path,
                            path,
                            label,
                            directory: getParentPath(path),
                            kind: "file",
                            mimeType: null,
                            size: 0,
                            modifiedAt: null,
                            generated: "",
                            modified: "",
                            isNew: true,
                            originId: filesVersioning.originId,
                          },
                        ],
                      },
                { recordHistory: false },
              );
            },
            onWriteFailure: presentWriteFailure,
          }
        : null,
    [
      directoryEntriesRef,
      directoryRevsRef,
      filesVersioning.originId,
      keepFoldersRef,
      ownRevisions,
      presentWriteFailure,
      updateWorkspace,
      versioned,
    ],
  );

  const {
    createFileState,
    createFileInputRef,
    setCreateFileState,
    createFolderState,
    createFolderInputRef,
    setCreateFolderState,
    handleStartCreateFile,
    handleCancelCreateFile,
    handleCommitCreateFile,
    handleStartCreateFolder,
    handleCancelCreateFolder,
    handleCommitCreateFolder,
  } = useFilesPanelCreateEntries({
    activeProjectId,
    effectiveRuntimeId,
    isLargeScreen,
    expandedDirectories,
    emptyDirectoryPlaceholder: EMPTY_DIRECTORY_PLACEHOLDER,
    normalizePath,
    isSafeWorkspaceRelativePath,
    getParentPath,
    sortEntries,
    loadDirectory,
    showStatus,
    ensureEntryVisible,
    openTextFile,
    focusEditorWhenReady,
    onLocalCommit: (rev) => {
      lastLocalCommitRef.current = { rev, at: Date.now() };
    },
    setDirectoryEntries,
    setExpandedDirectories,
    setSearchTerm,
    setMobileView,
    clearExplorerMenu: () => setExplorerMenu(null),
    readOnly: projectWriteDisabled,
    writesBlocked: workspaceWritesBlocked,
    versioning: filesVersioning,
    versionedOptions: createVersionedOptions,
  });

  const handleSelectMarkdownSection = useCallback(
    async (entry: ControllerWorkspaceEntry, section: MarkdownOutlineItem) => {
      await openFileFromEvent({
        path: entry.path,
        projectId: activeProjectId,
        markdownView: markdownView === "preview" ? "preview" : "edit",
        headingSlug: section.slug,
        line: section.line,
      });
    },
    [activeProjectId, markdownView, openFileFromEvent]
  );

  useFilesPanelSaveShortcut({ editorContainerRef, markdownPreviewContainerRef, viewerStateRef,
    saveDraftHandlerRef: saveDraftShortcutHandlerRef, saveVersionHandlerRef: saveVersionShortcutHandlerRef });

  const handleSelectEntry = useCallback(
    async (entry: ControllerWorkspaceEntry, options?: { viaSearch?: boolean }) => {
      lastExplorerSelectionRef.current = entry;
      setFileViewerReturnTarget(null);
      if (entry.kind === "directory") {
        if (options?.viaSearch) {
          if (!await ensureEntryVisible(entry)) return;
        }
        setViewerState({ mode: "directory", entry, error: null });
        if (!isLargeScreen) {
          setMobileView("tree");
          await focusDirectory(entry.path);
        }
        return;
      }

      if (options?.viaSearch) {
        if (!await ensureEntryVisible(entry)) return;
      }

      if (isImageEntry(entry)) {
        if (handOffPortalPreview(entry)) {
          return;
        }
        await openImageFile(entry);
        if (!isLargeScreen && !onMobileViewChange) {
          onRequestCloseExplorer?.();
        }
        return;
      }

      if (isLikelyTextEntry(entry)) {
        await openTextFile(entry);
        if (!isLargeScreen && !onMobileViewChange) {
          onRequestCloseExplorer?.();
        }
        return;
      }

      if (handOffPortalPreview(entry)) {
        return;
      }
      await openUnsupportedFile(entry);
      if (!isLargeScreen && !onMobileViewChange) {
        onRequestCloseExplorer?.();
      }
    },
    [
      ensureEntryVisible,
      focusDirectory,
      handOffPortalPreview,
      isLargeScreen,
      lastExplorerSelectionRef,
      onMobileViewChange,
      onRequestCloseExplorer,
      openImageFile,
      openTextFile,
      setFileViewerReturnTarget,
      setMobileView,
      setViewerState,
      openUnsupportedFile
    ]
  );

  const writeActiveFileToWorkspace = useCallback(async (): Promise<ControllerWorkspaceWriteResponse> => {
    if (!activeProjectId || !activeFile) {
      throw new Error("Missing active file.");
    }
    if (!runtimeReady) {
      throw new Error("This space's machine isn't ready yet.");
    }
    if (workspaceWritesBlocked) throw new Error("Workspace is unavailable. Your edits are kept here.");
    if (projectWriteDisabled) {
      throw new Error("This space is read-only. Ask an admin for edit access.");
    }
    const pendingContent = getPendingActiveFileContent() ?? activeFile.modified;

    const response: ControllerWorkspaceWriteResponse | null =
      await controllerClient.workspace.files.write({
      projectId: activeProjectId,
      path: activeFile.path,
      content: pendingContent,
      runtimeId: effectiveRuntimeId ?? null
      });
    if (!response || !response.ok) {
      throw new Error("Controller rejected the write request.");
    }
    if (typeof response.rev === "string" && response.rev.trim().length > 0) {
      lastLocalCommitRef.current = { rev: response.rev.trim(), at: Date.now() };
    }
    const appliedAt = new Date().toISOString();
    updateWorkspace(
      (current) => ({
        ...current,
        files: current.files.map((file) =>
          file.id === activeFile.id
            ? {
                ...file,
                generated: pendingContent,
                modified: file.modified === activeFile.generated ? pendingContent : file.modified,
                size: response.size,
                modifiedAt: appliedAt
              }
            : file
        ),
        lastAppliedAt: appliedAt
      }),
      { recordHistory: false }
    );
    activeFileDraftRef.current = { fileId: activeFile.id, value: pendingContent };
    setDirectoryEntries((prev) =>
      updateEntryMetadata(prev, activeFile.path, {
        size: response.size,
        modified: appliedAt
      })
    );
    return response;
  }, [
    activeFile,
    activeProjectId,
    effectiveRuntimeId,
    getPendingActiveFileContent,
    runtimeReady,
    projectWriteDisabled,
    workspaceWritesBlocked,
    setDirectoryEntries,
    updateWorkspace,
  ]);

  // A buffer read from another origin (a Desktop folder that is offline now)
  // is never written through legacy routing, which would send it elsewhere.
  const legacySaveBlockedByOrigin = useCallback(() => {
    if (activeFile?.refreshIssue) return true;
    const bufferOrigin = activeFile?.originId ?? null;
    if (!bufferOrigin || bufferOrigin === filesVersioning.originId) {
      return false;
    }
    showStatus(SAVE_COPY.desktopUnreachable, "error", 6500);
    return true;
  }, [activeFile?.originId, activeFile?.refreshIssue, filesVersioning.originId, showStatus]);

  // Every legacy save asks the probe to look again: the gateway may have
  // switched to saving every edit as a version.
  const noteLegacySave = useCallback(() => {
    if (filesVersioning.originId) {
      controllerClient.workspace.versioning.noteSignal(filesVersioning.originId, "legacy_saved");
    }
  }, [filesVersioning.originId]);

  const handleSaveDraft = useCallback(async () => {
    if (!activeProjectId || !activeFile || projectWriteDisabled || workspaceWritesBlocked) {
      return;
    }
    const pendingContent = getPendingActiveFileContent() ?? activeFile.modified;
    if (saveMode || pendingContent === activeFile.generated) {
      return;
    }
    if (legacySaveBlockedByOrigin()) {
      return;
    }
    setSaveMode("draft");
    try {
      await writeActiveFileToWorkspace();
      setActiveFileHasVersionChanges(true);
      void refreshActiveFileVersionStatus(activeFile.path);
      showStatus("Draft saved to workspace", "success", 3000);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to save draft.";
      showStatus(message, "error", 4500);
    } finally {
      setSaveMode(null);
      noteLegacySave();
    }
  }, [
    activeFile,
    activeProjectId,
    getPendingActiveFileContent,
    legacySaveBlockedByOrigin,
    noteLegacySave,
    refreshActiveFileVersionStatus,
    projectWriteDisabled,
    workspaceWritesBlocked,
    saveMode,
    showStatus,
    writeActiveFileToWorkspace,
  ]);

  const handleSaveVersion = useCallback(async () => {
    if (!activeProjectId || !activeFile || projectWriteDisabled || workspaceWritesBlocked) {
      return;
    }
    if (saveMode) {
      return;
    }
    const pendingContent = getPendingActiveFileContent() ?? activeFile.modified;
    const hasUnsavedEdits = pendingContent !== activeFile.generated;
    if (!hasUnsavedEdits && activeFileHasVersionChanges === false) {
      return;
    }
    if (legacySaveBlockedByOrigin()) {
      return;
    }
    setSaveMode("version");
    try {
      if (hasUnsavedEdits) {
        await writeActiveFileToWorkspace();
        setActiveFileHasVersionChanges(true);
      }

      const fileLabel = activeFile.label ?? activeFile.path.split("/").pop() ?? activeFile.path;
      const result = await controllerClient.workspace.git.syncToRemote({
        projectId: activeProjectId,
        runtimeId: effectiveRuntimeId ?? null,
        message: `Save version: ${fileLabel}`,
        paths: [activeFile.path]
      });

      if (!result?.ok) {
        const detail =
          typeof result?.error === "string" && result.error.trim().length > 0
            ? result.error.trim()
            : null;

        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("instafy:workspace-git-sync-result", {
              detail: {
                projectId: activeProjectId,
                ok: false,
                conflict: result?.conflict === true,
                error: detail
              }
            })
          );
        }

        if (result?.errorInfo?.code === "write_unconfirmed") {
          showStatus(result.errorInfo.message, "warning", 6500);
        } else if (result?.conflict) {
          showStatus(detail ? `Conflicts detected. ${detail}` : "Conflicts detected while saving a version.", "error", 8000);
        } else {
          showStatus(detail ? `Unable to save version. ${detail}` : "Unable to save version.", "error", 6500);
        }
        return;
      }

      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("instafy:workspace-git-sync-result", {
            detail: { projectId: activeProjectId, ok: true, conflict: false, error: null }
          })
        );
      }
      setActiveFileHasVersionChanges(false);
      showStatus("Version saved", "success", 3000);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to save version.";
      showStatus(message, "error", 4500);
    } finally {
      setSaveMode(null);
      noteLegacySave();
    }
  }, [
    activeFile,
    activeProjectId,
    activeFileHasVersionChanges,
    effectiveRuntimeId,
    getPendingActiveFileContent,
    legacySaveBlockedByOrigin,
    noteLegacySave,
    projectWriteDisabled,
    workspaceWritesBlocked,
    saveMode,
    showStatus,
    writeActiveFileToWorkspace
  ]);

  const { save: handleSave, saving: versionedSaving, restore: restoreVersion, restoreModel } = useFilesPanelSave({
    enabled: versioned,
    versioning: filesVersioning,
    activeProjectId,
    readOnly: projectWriteDisabled || workspaceWritesBlocked,
    originAvailable,
    // Only once History has listed Unsaved work for this origin.
    unsavedWorkVisible: versioningState.recovery === "supported",
    getActiveFile: () => activeFileRef.current,
    getFile: (fileId) => workspaceFilesRef.current.find((file) => file.id === fileId) ?? null,
    getPendingContent: (file) =>
      file.id === activeFileRef.current?.id ? getPendingActiveFileContent() ?? file.modified : file.modified,
    updateWorkspace,
    directoryRevsRef,
    keepFoldersRef,
    loadDirectory,
    ownRevisions,
    presentFailure: presentWriteFailure,
  });
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveDraftButtonRef = useRef<HTMLButtonElement | null>(null);
  // Nothing to save. The button stays focusable then (aria-disabled, not
  // native disabled): a save started from it with the keyboard would
  // otherwise drop focus to the page the moment the buffer turns clean.
  const nothingToSave = !activeFile || !isFileBufferDirty(activeFile);
  useLayoutEffect(() => {
    // React Aria buttons drop aria-busy and aria-disabled, so both are set on
    // the element (after every render, so a remounted button gets them too),
    // before the browser paints it: a clean Save never shows undimmed.
    for (const [button, pending, clean] of [
      [saveButtonRef.current, versionedSaving || saveMode === "version", nothingToSave && (versioned || activeFileHasVersionChanges === false)],
      [saveDraftButtonRef.current, saveMode === "draft", nothingToSave],
    ] as const) {
      if (!button) continue;
      if (pending) button.setAttribute("aria-busy", "true");
      else button.removeAttribute("aria-busy");
      if (clean || pending && !versioned || activeFile?.refreshIssue) button.setAttribute("aria-disabled", "true");
      else button.removeAttribute("aria-disabled");
    }
  });

  // Cmd/Ctrl+S and Shift+Cmd/Ctrl+S: the two legacy saves, or the one Save
  // for both in the versioned modes (the browser's save dialog never opens).
  saveDraftShortcutHandlerRef.current = versioned ? handleSave : handleSaveDraft;
  saveVersionShortcutHandlerRef.current = versioned ? handleSave : handleSaveVersion;

  const handleChangeActiveFile = useCallback(
    (value: string | undefined) => {
      if (!activeFile || projectWriteDisabled) {
        return;
      }
      const nextValue = value ?? "";
      activeFileDraftRef.current = { fileId: activeFile.id, value: nextValue };
      updateFileContent(activeFile.id, nextValue);
    },
    [activeFile, projectWriteDisabled, updateFileContent]
  );

  const normalizedSearch = searchTerm.trim().toLowerCase();
  // Never-saved files keep their explorer row until their first Save.
  const explorerEntries = useMemo(
    () => (versioned ? mergeNewFileBuffers(directoryEntries, workspace.files, sortEntries) : directoryEntries),
    [directoryEntries, versioned, workspace.files],
  );

  const searchResults = useMemo(() => {
    if (!normalizedSearch) {
      return [];
    }
    const visited = new Set<string>();
    const results: ControllerWorkspaceEntry[] = [];
    const traverse = (path: string) => {
      if (visited.has(path)) {
        return;
      }
      visited.add(path);
      const entries = explorerEntries[path];
      if (!entries) {
        return;
      }
      entries.forEach((entry) => {
        const haystack = `${entry.name} ${entry.path}`.toLowerCase();
        if (haystack.includes(normalizedSearch)) {
          results.push(entry);
        }
        if (entry.kind === "directory") {
          traverse(normalizePath(entry.path));
        }
      });
    };
    traverse(normalizedRootPath);
    return results;
  }, [explorerEntries, normalizedRootPath, normalizedSearch]);

  const activePath = viewerState.entry?.path ?? activeFile?.path ?? null;

  const rootDirectoryStatus = directoryStatus[normalizedRootPath];
  const showRootDirectoryErrorCard = !workspaceIssue && workspaceBrowseReady && rootDirectoryStatus === "error";
  const rootEntries = explorerEntries[normalizedRootPath] ?? [];
  const rootLoadingLabel = getDirectoryLoadingLabel(normalizedRootPath);
  const showCenteredRootLoading =
    !workspaceIssue &&
    !showRootDirectoryErrorCard &&
    !normalizedSearch &&
    rootEntries.length === 0 &&
    (!workspaceBrowseReady || rootDirectoryStatus === "loading");
  const rootDirectoryStatusNode = showRootDirectoryErrorCard
    ? null
    : showCenteredRootLoading
      ? null
      : renderDirectoryStatus(normalizedRootPath);

  useEffect(() => {
    if (!showRootDirectoryErrorCard) {
      return;
    }
    const retryTimer = window.setTimeout(() => {
      void loadDirectory(normalizedRootPath, { force: true });
    }, 5000);
    return () => {
      window.clearTimeout(retryTimer);
    };
  }, [loadDirectory, normalizedRootPath, showRootDirectoryErrorCard]);

  const handleOpenRootExplorerMenu = useCallback(() => {
    const buttonBounds = rootExplorerMenuButtonRef.current?.getBoundingClientRect();
    openExplorerMenu({
      targetPath: resolveCreateEntryParentPath(),
      clientX: buttonBounds ? buttonBounds.left : window.innerWidth - 24,
      clientY: buttonBounds ? buttonBounds.bottom + 8 : 72,
    });
  }, [openExplorerMenu, resolveCreateEntryParentPath]);

  // Only the conversation's own, loaded file can contribute to its draft.
  // Editor text, model notes and signed URLs stay out of the conversation.
  const embeddedPath = activeProjectId && embeddedOpenRequest?.projectId === activeProjectId &&
    embeddedOpenRequest.path === viewerState.entry?.path ? embeddedOpenRequest.path : null;
  const textPath = viewerState.mode === "text" && activeFile?.path === embeddedPath &&
    (!activeFile.originId || activeFile.originId === filesVersioning.originId) ? embeddedPath : null;
  const modelPath = viewerState.mode === "unsupported" && viewerState.rawUrl &&
    embeddedPath && modelFormat(embeddedPath) ? embeddedPath : null;
  const dirty = Boolean(textPath && activeFile && isFileBufferDirty(activeFile));
  const blobOid = activeFile?.blobOid ?? undefined;
  const chatEditor = textPath && textPath === selectionEditor?.path &&
    !(activeFile && hasPreview(activeFile) && markdownView === "preview") ? selectionEditor.editor : null;
  useLayoutEffect(() => () => onArtifactDetails?.(null), [onArtifactDetails]);
  useLayoutEffect(() => {
    if (!onArtifactDetails || modelPath) return;
    if (activeFile?.refreshIssue) {
      onArtifactDetails(textPath ? { path: textPath, dirty, unavailable: true } : null);
      return;
    }
    if (!textPath || dirty || !chatEditor) {
      onArtifactDetails(textPath ? { path: textPath, blobOid, dirty } : null);
      return;
    }
    // A selection ending at column one excludes the next line. Ignore movement
    // within a line range to keep the chat from rendering on every pointer event.
    let previous: string | null = null;
    const publish = (selection: ReturnType<SelectionEditor["getSelection"]>) => {
      const startLine = selection && !selection.isEmpty() ? selection.startLineNumber : undefined;
      const endLine = selection && startLine ? Math.max(startLine,
        selection.endLineNumber - (selection.endColumn === 1 ? 1 : 0)) : undefined;
      const range = `${startLine}-${endLine}`;
      if (range === previous) return;
      previous = range;
      onArtifactDetails({ path: textPath, blobOid, startLine, endLine });
    };
    publish(chatEditor.getSelection());
    const subscription = chatEditor.onDidChangeCursorSelection(event => publish(event.selection));
    return () => subscription.dispose();
  }, [activeFile?.refreshIssue, blobOid, chatEditor, dirty, modelPath, onArtifactDetails, textPath]);

  const openConversationFile = useConversationFileOpener();
  const handleUseSavedCopy = useCallback((path: string) => {
    openConversationFile?.({ path, projectId: activeProjectId, returnTarget: "assistant" }, "chat");
  }, [activeProjectId, openConversationFile]);
  const arScope = JSON.stringify([previewOwnerId, activeProjectId, effectiveRuntimeId, workspaceOwnerKey, filesVersioning.originId]);
  // Use the bytes loaded by the current GLB editor, never a cached directory
  // listing. Its local note and transforms stay in the mounted editor.
  const historyModelPath = versioned && viewerState.mode === "unsupported" && viewerState.rawUrl &&
    activePath && modelFormat(activePath) === "glb" && (embeddedOpenRequest === undefined || modelPath === activePath)
    ? activePath : null;
  const [modelEditor, setModelEditor] = useState<ModelEditorState | null>(null);
  const [incoming, setIncoming] = useState<{
    scope: string; viewer: ViewerState; request: ModelRefresh | NonNullable<CodeFile["refreshIssue"]>;
  }>();
  const pending = incoming?.scope === arScope && incoming.viewer === viewerState ? incoming.request : undefined;
  const modelIssue = typeof pending === "string" ? pending : undefined;
  const modelRefresh = typeof pending === "object" ? pending : undefined;
  // Keep the old bytes for local edits, but never offer them as the new live
  // model. An aborted read alone is not evidence that the file is back.
  const modelChanged = !!modelRefresh && (!modelRefresh.blobOid || modelRefresh.blobOid !== modelEditor?.blobOid);
  const modelUnavailable = !!modelIssue || modelChanged;
  const reportTransform = useCallback((transform: { scalePercent: number; yaw: number; blobOid?: string } | null) => {
    if (!modelPath) return;
    if (modelUnavailable) {
      onArtifactDetails?.({ path: modelPath, unavailable: true });
      return;
    }
    const edited = transform && (transform.scalePercent !== 100 || transform.yaw !== 0);
    onArtifactDetails?.(transform ? { path: modelPath, blobOid: transform.blobOid,
      ...(edited ? { scalePercent: transform.scalePercent, yaw: transform.yaw } : {}) } : null);
  }, [modelPath, modelUnavailable, onArtifactDetails]);
  const partPath = historyModelPath && modelPartViewer?.path === historyModelPath ? historyModelPath : null;
  const partOrigin = filesVersioning.originId;
  const activePick = modelPartViewer?.pick;
  const partFocus = partPath ? modelPartViewer?.partFocus : undefined;
  const changePart = modelPartViewer?.change;
  const readyBlob = !modelUnavailable && modelEditor && !modelEditor.busy && !modelEditor.dirty ? modelEditor.blobOid : null;
  // Keep the stale marker in chat through a reload. Only the exact clean
  // viewer that supplied a pick may keep highlighting that part.
  const selectedPart = activePick && activePick.path === partPath && activePick.originId === partOrigin &&
    activePick.blobOid === readyBlob ? activePick.part : null;
  useLayoutEffect(() => {
    if (activePick && !selectedPart) changePart?.(activePick.path, "invalidate");
  }, [activePick, changePart, selectedPart]);
  // Following a link back to a picked GLB must not tear down the canvas
  // before we know whether the file changed. Recheck the rendered bytes
  // against the working and saved file through the normal selection check.
  useLayoutEffect(() => {
    recheckPart.current = selectedPart && activePick && changePart
      ? () => changePart(activePick.path, activePick) : null;
  }, [selectedPart, activePick, changePart]);
  useLayoutEffect(() => {
    if (!recheckingLink.current || recheckingLink.current !== embeddedOpenRequest || partFocus?.prompt === "checking") return;
    recheckingLink.current = null;
    if (partFocus?.prompt === "reselect" && readyBlob) retryEmbedded.current?.();
  }, [embeddedOpenRequest, partFocus?.prompt, readyBlob]);
  const pickPart = useCallback<NonNullable<ARWorkspaceProps["onPickPart"]>>((part, blob) => {
    if (!partPath || !partOrigin || !changePart) return;
    if (part === null) changePart(partPath, null);
    else if (part === "reselect" || !blob || blob !== readyBlob) changePart(partPath, "reselect");
    else changePart(partPath, { path: partPath, originId: partOrigin, part, blobOid: blob });
  }, [changePart, partOrigin, partPath, readyBlob]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [modelProtected, setModelProtected] = useState(false);
  const reportHistory = onViewProtectionChange ? setHistoryOpen : undefined;
  const reportModelProtection = onViewProtectionChange ? setModelProtected : undefined;
  // The text store is shared across panels. Protect this conversation's
  // requested buffer during the open as well as after it has loaded.
  const requestedBuffer = embeddedOpenRequest === undefined ? activeFile :
    onViewProtectionChange && embeddedOpenRequest && embeddedOpenRequest.projectId === activeProjectId
      ? workspace.files.find(file => file.path === embeddedOpenRequest.path) : null;
  const protectedView = Boolean(historyOpen || modelProtected || versionedSaving || saveMode ||
    (requestedBuffer && isFileBufferDirty(requestedBuffer)));
  useLayoutEffect(() => () => onViewProtectionChange?.(false), [onViewProtectionChange]);
  useLayoutEffect(() => {
    onViewProtectionChange?.(protectedView);
  }, [onViewProtectionChange, protectedView]);
  const [comparingModel, setComparingModel] = useState(false);
  useEffect(() => {
    // Drop the previous viewer and its temporary URL when the file or space changes.
    setIncoming(current => current?.scope === arScope && current.viewer === viewerState ? current : undefined);
  }, [arScope, viewerState]);
  const queueModelRefresh = useCallback<NonNullable<ViewerActionHandlers["refreshModel"]>>((entry, signal, rev) => {
    const originId = filesVersioning.originId;
    if (!activeProjectId || !historyModelPath || !originId || signal.aborted) return;
    if (typeof entry === "string") {
      setIncoming({ scope: arScope, viewer: viewerState, request: entry });
      return;
    }
    const { blobOid, path } = entry;
    if (path !== historyModelPath) return;
    if ((blobOid && modelEditor?.blobOid === blobOid) || ownRevisions.hasWrite(path, blobOid)) {
      setIncoming(undefined);
      return;
    }
    // The editor requests a short-lived URL only after editing or comparing.
    const request: ModelRefresh = {
      blobOid, signal,
      getUrl: () => controllerClient.workspace.files.getRawUrl({
        projectId: activeProjectId, originId, path, routing: "default", ...(rev ? { rev } : {}),
      }),
      onVerified: () => setIncoming(current => current?.request === request ? undefined : current),
    };
    setIncoming({ scope: arScope, viewer: viewerState, request });
  }, [activeProjectId, arScope, filesVersioning.originId, historyModelPath, modelEditor, ownRevisions, viewerState]);
  useLayoutEffect(() => {
    // The explorer portal refreshes its tree. Only the mounted viewer
    // should read the document and report a conflict for the same commit.
    viewerActionsRef.current = renderMode === "portal" ? null : {
      markTextRefresh,
      openImageFile,
      openTextFile,
      refreshModel: historyModelPath ? queueModelRefresh : undefined,
      openUnsupportedFile: async entry => { await openUnsupportedFile(entry); },
    };
  }, [historyModelPath, markTextRefresh, openImageFile, openTextFile, openUnsupportedFile, queueModelRefresh, renderMode]);
  const [arDialog, setArDialog] = useState<{ scope: string; directory: string } | null>(null);
  const arSave = useCallback((directory: string) => {
    if (!activeProjectId || !writeReady || projectWriteDisabled) return undefined;
    return async (format: ModelFormat | "json", bytes: Uint8Array) => {
      const path = await saveARCopy({
        projectId: activeProjectId, runtimeId: effectiveRuntimeId ?? null, versioning: filesVersioning, directory,
      }, format, bytes);
      if (activeProjectIdRef.current === activeProjectId) void loadDirectory(directory, { force: true });
      return path;
    };
  }, [activeProjectId, effectiveRuntimeId, filesVersioning, loadDirectory, projectWriteDisabled, writeReady]);

  const explorerToolbar = (
    <FilesExplorerToolbar
      headerPortalTarget={explorerHeaderPortalTarget}
      renderMobileHeader={renderMobileExplorerHeader}
      menuActions={runtimeControllerEnabled && activeProjectId ? [{
        label: "File actions", icon: <PagePlus className="h-5 w-5" aria-hidden="true" />,
        onPress: handleOpenRootExplorerMenu,
        testId: touchExplorer ? "files-explorer-touch-actions" : "files-explorer-actions",
      }] : undefined}
      rootPath={normalizedRootPath}
      onFocusDirectory={focusDirectory}
      searchTerm={searchTerm}
      onSearchTermChange={setSearchTerm}
      actions={
        <>
          {runtimeControllerEnabled && activeProjectId ? <>
            <IconButton
              variant="ghost"
              size="sm"
              radius="full"
              aria-label="New file"
              title="New file"
              data-testid="files-explorer-new-file"
              onPress={() => void handleStartCreateFile(resolveCreateEntryParentPath())}
              isDisabled={projectWriteDisabled || !writeReady || createFileState?.busy === true || createFolderState?.busy === true}
              tone="muted"
            >
              <PagePlus className="h-4 w-4" aria-hidden="true" />
            </IconButton>
            {isLargeScreen || !renderMobileExplorerHeader ? <IconButton
              ref={rootExplorerMenuButtonRef}
              variant="ghost"
              size="sm"
              radius="full"
              aria-label="More file actions"
              title="More"
              data-testid={touchExplorer ? "files-explorer-touch-actions" : "files-explorer-actions"}
              onPress={handleOpenRootExplorerMenu}
              tone="muted"
            >
              <MoreHoriz className="h-4 w-4" aria-hidden="true" />
            </IconButton> : null}
          </> : null}
          {onRequestCloseExplorer && (isLargeScreen || !renderMobileExplorerHeader) ? (
            <IconButton
              variant="ghost"
              size="sm"
              radius="full"
              aria-label="Close file explorer"
              title="Close"
              data-testid="files-explorer-close"
              onPress={onRequestCloseExplorer}
              tone="muted"
            >
              <Xmark className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          ) : null}
        </>
      }
    />
  );

  const treeContent = (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="files-explorer-tree"
    >
      {explorerToolbar}

      <div className="flex min-h-0 flex-1 flex-col px-4 pb-3">
        {showRootDirectoryErrorCard ? (
          <InlineNotice
            tone="danger"
            role="alert"
            className="mt-2"
            actions={<>
              <Button
                onPress={() => void loadDirectory(normalizedRootPath, { force: true })}
                variant="outline"
                size="xs"
                radius="full"
              >
                Retry
              </Button>
              <Button
                onPress={handleOpenChat}
                variant="outline"
                size="xs"
                radius="full"
              >
                Back to Assistant
              </Button>
            </>}
          >
            Unable to load files right now. Retrying in the background. You can retry now, or switch back to chat.
          </InlineNotice>
        ) : null}

        {workspaceIssue && rootEntries.length > 0 ? (
          <Text variant="caption" tone="muted" className="mt-2" data-testid="files-stale-notice">
            Showing previously loaded files.
          </Text>
        ) : null}

        {projectWriteDisabled && !workspaceIssue ? (
          <InlineNotice
            tone="warning"
            className="mt-2"
            data-testid="files-read-only-notice"
            role="status"
          >
            Read-only. You can browse files, but you can’t edit, create, or delete them.
          </InlineNotice>
        ) : null}

        <div
          className="-mx-4 mt-1 min-h-0 flex-1 overflow-y-auto scroll-py-1 px-2 py-1"
          data-testid="files-explorer-scroll"
          onContextMenu={(event) => {
            event.preventDefault();
            openExplorerMenu({ targetPath: normalizedRootPath, clientX: event.clientX, clientY: event.clientY });
          }}
        >
          {showCenteredRootLoading ? (
            <div className="flex h-full min-h-[220px] items-center justify-center">
              <LoadingStatus>{rootLoadingLabel}</LoadingStatus>
            </div>
          ) : normalizedSearch ? (
            <ul className={touchExplorer ? "space-y-1.5" : "space-y-1"}>
              {searchResults.length === 0 ? (
                <li>
                  <Card
                    tone="muted"
                    radius="2xl"
                    shadow="none"
                    padding="sm"
                    className="py-1.5 text-xs text-slate-500"
                  >
                    No loaded files matched “{searchTerm}”.
                  </Card>
                </li>
              ) : (
                  searchResults.map((entry) => (
                    <li key={entry.path}>
                      <Button
                        onPress={() => handleSelectEntry(entry, { viaSearch: true })}
                        variant="ghost"
                        size="sm"
                        radius="2xl"
                        fullWidth
                        className={`flex-col items-start justify-start gap-1 text-left ${touchExplorer ? "px-3.5 py-3 text-base" : "px-3 py-1.5"} ${listRowSurfaceToneClassName(activePath === entry.path)} ${LIST_ROW_SURFACE_BASE} ${LIST_ROW_FOCUS_RING}`}
                        data-testid={`files-entry-${entry.path.replace(/[^a-zA-Z0-9]/g, "-")}`}
                      >
                        <div className="flex w-full items-center justify-between">
                          <span>{entry.name}</span>
                          {dirtyFileIds.has(entry.path) ? (
                            <span className="text-xs text-rose-500" role="img" aria-label="Unsaved changes">●</span>
                          ) : null}
                        </div>
                        {/* Muted at rest; on the open file's or a hovered row's slate-100,
                            where slate-600 reads 4.4:1, a step darker. */}
                        <Text
                          as="p"
                          variant="caption"
                          tone={activePath === entry.path ? "secondary" : "muted"}
                          className="w-full break-words group-hover:text-slate-700 group-data-[hovered]:text-slate-700"
                        >
                          {entry.path}
                        </Text>
                      </Button>
                    </li>
                  ))
              )}
            </ul>
          ) : (
              <FilesExplorerTree
                rootPath={normalizedRootPath}
                entriesMap={explorerEntries}
                expandedDirectories={expandedDirectories}
                expandedMarkdownPaths={expandedMarkdownPaths}
                markdownOutlines={markdownOutlines}
                markdownOutlineLoadingPaths={markdownOutlineLoadingPaths}
                collapsedMarkdownSectionKeys={collapsedMarkdownSectionKeys}
                activePath={activePath}
                dirtyFileIds={dirtyFileIds}
                normalizePath={normalizePath}
                isInstafyManagedPath={isInstafyManagedPath}
                isMarkdownWorkspacePath={isMarkdownWorkspacePath}
                onSelect={handleSelectEntry}
                onToggle={toggleDirectory}
                renderDirectoryStatus={renderDirectoryStatus}
                onToggleMarkdownOutline={handleToggleMarkdownOutline}
                onSelectMarkdownSection={handleSelectMarkdownSection}
                onToggleMarkdownSectionCollapse={handleToggleMarkdownSectionCollapse}
                onFocus={focusDirectory}
                onEntryContextMenu={handleEntryContextMenu}
                createFile={createFileState}
                createFileInputRef={createFileInputRef}
                onCreateFileDraftChange={(value) =>
                  setCreateFileState((current) => (current ? { ...current, draft: value } : current))
                }
                onCreateFileCommit={handleCommitCreateFile}
                onCreateFileCancel={handleCancelCreateFile}
                createFolder={createFolderState}
                createFolderInputRef={createFolderInputRef}
                onCreateFolderDraftChange={(value) =>
                  setCreateFolderState((current) => (current ? { ...current, draft: value } : current))
                }
                onCreateFolderCommit={handleCommitCreateFolder}
                onCreateFolderCancel={handleCancelCreateFolder}
                touchDensity={touchExplorer}
                folderBehavior={isLargeScreen ? "expand" : "navigate"}
              />
            )}
          </div>
        {rootDirectoryStatusNode ? (
          <div className={`mt-2 border-t border-slate-200/70 px-1 pt-1.5 ${DARK_DIVIDER_BORDER_CLASS}`}>
            <div className="min-h-[1rem]">{rootDirectoryStatusNode}</div>
          </div>
        ) : null}
      </div>

      {arDialog?.scope === arScope && <ARDialog key={arScope}
        description={arDialog.directory || "Space files"} onClose={() => setArDialog(null)}
        saveCopy={arSave(arDialog.directory)} />}

      {explorerMenu ? (
          <div
            ref={explorerMenuRef}
            className="fixed z-[80] w-60 overflow-y-auto"
            style={{
              left: explorerMenu.x,
              top: explorerMenu.y,
              maxHeight: explorerMenu.maxHeight,
            }}
            data-testid="files-explorer-menu"
          >
              <Surface tone="floating" radius="2xl" shadow="lg" className="p-1">
                <Button
                  variant="ghost"
                  size="sm"
                  radius="lg"
                  fullWidth
                  className="justify-start gap-2"
                  onPress={() => {
                    setExplorerMenu(null);
                    void handleStartCreateFile(explorerMenu.targetPath);
                  }}
                  isDisabled={projectWriteDisabled || !writeReady || createFileState?.busy === true || createFolderState?.busy === true}
                  data-testid="files-explorer-menu-new-file"
                >
                  <PagePlus className="h-4 w-4" aria-hidden="true" />
                  New file
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  radius="lg"
                  fullWidth
                  className="justify-start gap-2"
                  onPress={() => {
                    setExplorerMenu(null);
                    void handleStartCreateFolder(explorerMenu.targetPath);
                  }}
                  isDisabled={projectWriteDisabled || !writeReady || createFileState?.busy === true || createFolderState?.busy === true}
                  data-testid="files-explorer-menu-new-folder"
                >
                  <FolderPlus className="h-4 w-4" aria-hidden="true" />
                  New folder
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  radius="lg"
                  fullWidth
                  className="justify-start gap-2"
                  onPress={() => {
                    setArDialog({ scope: arScope, directory: explorerMenu.targetPath });
                    setExplorerMenu(null);
                  }}
                  data-testid="files-explorer-menu-ar"
                >
                  <CubeScan className="h-4 w-4" aria-hidden="true" />
                  3D &amp; AR
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  radius="lg"
                  fullWidth
                  className="justify-start gap-2"
                onPress={() => {
                  setExplorerMenu(null);
                  void refreshFromWorkspaceCommit(null, { forceSync: true });
                }}
                isDisabled={!workspaceBrowseReady}
                  data-testid="files-explorer-menu-refresh"
                >
                  <Refresh className="h-4 w-4" aria-hidden="true" />
                  Refresh
                </Button>
                <div className={`my-1 h-px bg-slate-200 ${DARK_DIVIDER_CLASS}`} />
                <Button
                variant="ghost"
                size="sm"
                radius="lg"
                fullWidth
                className="justify-start gap-2"
                onPress={() => {
                  setExpandedDirectories(new Set());
                  setExplorerMenu(null);
                }}
                  data-testid="files-explorer-menu-collapse-all"
                >
                  <Collapse className="h-4 w-4" aria-hidden="true" />
                  Collapse all
                </Button>
                {explorerMenu.deleteEntry ? (
                  <>
                    <div className={`my-1 h-px bg-slate-200 ${DARK_DIVIDER_CLASS}`} />
                    <Button
                      variant="ghost"
                      tone="danger"
                      size="sm"
                      radius="lg"
                      fullWidth
                      className="justify-start gap-2"
                      onPress={() => {
                        const deleteTarget = explorerMenu.deleteEntry;
                        setExplorerMenu(null);
                        if (deleteTarget) {
                          void handleDeleteExplorerEntry(deleteTarget);
                        }
                      }}
                      isDisabled={projectWriteDisabled || !writeReady}
                      data-testid="files-explorer-menu-delete"
                    >
                      <Trash className="h-4 w-4" aria-hidden="true" />
                      Delete…
                    </Button>
                  </>
                ) : null}
              </Surface>
            </div>
          ) : null}
        </div>
      );

  const viewerHeader = useMemo(
    () => {
      const normalizeHeaderPath = (value: string) =>
        value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const extractBaseName = (value: string) => {
        const normalized = normalizeHeaderPath(value);
        if (!normalized) {
          return value;
        }
        const parts = normalized.split("/");
        return parts[parts.length - 1] ?? value;
      };
      const extractDisplayPath = (value: string) => {
        const normalized = normalizeHeaderPath(value);
        if (!normalized) {
          return null;
        }
        const parts = normalized.split("/");
        if (parts.length <= 1) {
          return null;
        }
        return normalized;
      };

      const rawPath = viewerState.entry?.path ?? activeFile?.path ?? "";
      const rawTitle = viewerState.entry?.name ?? activeFile?.label ?? "";
      const titleCandidate = rawTitle.trim().length > 0 ? rawTitle : rawPath;
      const title = titleCandidate.trim().length > 0 ? extractBaseName(titleCandidate) : "Select a file";
      const subtitle = rawPath.trim().length > 0 ? extractDisplayPath(rawPath) : null;
      const mobileViewerBackTarget =
        embeddedOpenRequest === undefined && !isLargeScreen && mobileView === "viewer"
          ? fileViewerReturnTarget === "assistant"
            ? "assistant"
            : showExplorerInline
              ? "file_list"
              : null
          : null;
      const mobileViewerBackLabel =
        mobileViewerBackTarget === "assistant" ? "Back to Assistant" : "Back to file list";

      const previewing = Boolean(activeFile && hasPreview(activeFile) && markdownView === "preview");
      const modeLabel = previewing
        ? (projectWriteDisabled ? "View source" : "Edit")
        : isPagePath(activeFile?.path) ? "Preview page" : "Preview markdown";
      const ModeIcon = previewing ? (projectWriteDisabled ? Code : EditPencil) : Eye;
      const ToolbarAction = isLargeScreen ? Button : IconButton;
      const draftDisabled = projectWriteDisabled || workspaceWritesBlocked || !activeFile || !!activeFile.refreshIssue || activeFile.modified === activeFile.generated;
      // Unknown version status still permits saving, but only known changes
      // earn primary emphasis. Keep that emphasis stable through the save.
      const hasSaveChanges = Boolean(activeFile && (
        isFileBufferDirty(activeFile) || (!versioned && activeFileHasVersionChanges === true)
      ));
      const saveVariant = hasSaveChanges || (versioned ? versionedSaving : saveMode === "version")
        ? "primary"
        : "ghost";
      const showBackToAssistant = embeddedOpenRequest === undefined && isLargeScreen && activePath && fileViewerReturnTarget === "assistant";

      return (
        <ContentHeader
          title={title}
          titleAs="h3"
          titleText={rawPath || title}
          titleHidden={embeddedOpenRequest !== undefined}
          subtitle={subtitle}
          truncateSubtitle
          data-testid="files-viewer-header"
          leading={mobileViewerBackTarget || showBackToAssistant ? <>
              {mobileViewerBackTarget ? (
                <IconButton
                  onPress={handleMobileViewerBack}
                  variant="ghost"
                  size="sm"
                  aria-label={mobileViewerBackLabel}
                  title={mobileViewerBackLabel}
                  data-testid={
                    mobileViewerBackTarget === "assistant"
                      ? "files-back-to-assistant-button"
                      : "files-back-button"
                  }
                >
                  <NavArrowLeft className="h-4 w-4" aria-hidden="true" />
                </IconButton>
              ) : null}
              {showBackToAssistant ? (
                <Button
                  onPress={handleOpenChat}
                  variant="ghost"
                  size="sm"
                  aria-label="Back to Assistant"
                  title="Back to Assistant"
                  tone="muted"
                >
                  <NavArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  Assistant
                </Button>
              ) : null}
          </> : undefined}
          titleAccessory={projectWriteDisabled ? (
                <Badge
                  tone="warning"
                  size="xs"
                  data-testid="files-viewer-read-only-badge"
                  title="You can review files but cannot change them"
                >
                  Read-only
                </Badge>
              ) : null}
          actions={historyModelPath && modelEditor && activeProjectId && filesVersioning.originId ? (
            <>
              <SavedModelActions key={arScope} projectId={activeProjectId} originId={filesVersioning.originId}
                path={historyModelPath} editor={modelEditor} unavailable={!!modelIssue || projectWriteDisabled || !writeReady || versionedSaving}
                changed={modelChanged} />
              <FileHistory
                key={JSON.stringify([arScope, historyModelPath])} kind="model"
                projectId={activeProjectId} originId={filesVersioning.originId}
                file={{ path: historyModelPath, ...modelEditor }}
                compact={!isLargeScreen} readOnly={!!modelIssue || projectWriteDisabled || !writeReady}
                saving={versionedSaving} restore={restoreModel} onViewing={setComparingModel}
                modelTabs={modelTabs}
                changed={modelChanged}
                onUseVersion={onUseVersion}
                reload={() => {
                  const entry = viewerStateRef.current.entry;
                  if (entry?.path === historyModelPath) {
                    // A peer may have saved again before our restore response
                    // arrived. Read the current file instead of the old commit.
                    void refreshFromWorkspaceCommit(activeProjectId);
                  }
                }}
              />
            </>
          ) : viewerState.mode === "text" && activeFile ? (
            <>
              {!projectWriteDisabled && !previewing && isLargeScreen ? <HistoryControls /> : null}
              {versioned && activeProjectId && filesVersioning.originId && !activeFile.isNew &&
                (embeddedOpenRequest === undefined || textPath === rawPath) &&
                activeFile.path === rawPath && activeFile.originId === filesVersioning.originId ? (
                <>
                  {isMapConfigPath(activeFile.path) && (
                    <MapHistory projectId={activeProjectId} originId={filesVersioning.originId} path={activeFile.path}
                      compact={!isLargeScreen} readOnly={projectWriteDisabled || !writeReady || !!activeFile.refreshIssue} saving={versionedSaving}
                      onUseVersion={onUseVersion} />
                  )}
                  <FileHistory
                    kind="document"
                    key={JSON.stringify([activeProjectId, filesVersioning.originId, activeFile.id, rawPath])}
                    projectId={activeProjectId} originId={filesVersioning.originId} file={activeFile}
                    compact={!isLargeScreen} readOnly={projectWriteDisabled || !writeReady || !!activeFile.refreshIssue}
                    saving={versionedSaving} restore={restoreVersion} onUseVersion={onUseVersion}
                  />
                </>
              ) : null}
              {hasPreview(activeFile) ? (
                <ToolbarAction
                  onPress={() => setMarkdownView((current) => (current === "preview" ? "edit" : "preview"))}
                  variant="ghost"
                  size="sm"
                  aria-label={modeLabel}
                  title={modeLabel}
                  data-testid="files-viewer-mode"
                >
                  <ModeIcon className="h-4 w-4" aria-hidden="true" />
                  {isLargeScreen ? (previewing ? (projectWriteDisabled ? "Source" : "Edit") : "Preview") : null}
                </ToolbarAction>
              ) : null}
              {!projectWriteDisabled && !versioned && isLargeScreen && !previewing ? (
                <Button
                  ref={saveDraftButtonRef}
                  onPress={handleSaveDraft}
                  isDisabled={workspaceWritesBlocked || !!activeFile.refreshIssue || saveMode === "version"}
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-60"
                  isPending={saveMode === "draft"}
                  icon={<FloppyDisk className="h-4 w-4" aria-hidden="true" />}
                  variant="ghost"
                  tone="muted"
                  size="sm"
                  data-testid="code-save-draft-button"
                  aria-label={saveMode === "draft" ? "Saving draft" : "Save draft"}
                  title="Save to the workspace without creating a version"
                >
                  Save draft
                </Button>
              ) : null}
              {!projectWriteDisabled ? (versioned ? (
                <ToolbarAction
                  ref={saveButtonRef}
                  onPress={() => { if (isFileBufferDirty(activeFile)) void handleSave(); }}
                  isDisabled={workspaceWritesBlocked || !originAvailable || !!activeFile.refreshIssue}
                  variant={saveVariant}
                  elevation="none"
                  size="sm"
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-60"
                  data-testid="code-save-button"
                  aria-label={versionedSaving ? "Saving" : "Save"}
                  title={`Save (${SAVE_SHORTCUT_LABEL})`}
                >
                  {versionedSaving ? <Refresh className="h-4 w-4 animate-spin" aria-hidden="true" /> : <FloppyDisk className="h-4 w-4" aria-hidden="true" />}
                  {isLargeScreen ? "Save" : null}
                </ToolbarAction>
              ) : (
                <ToolbarAction
                  ref={saveButtonRef}
                  onPress={handleSaveVersion}
                  isDisabled={workspaceWritesBlocked || !!activeFile.refreshIssue || saveMode === "draft"}
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-60"
                  isPending={saveMode === "version"}
                  variant={saveVariant}
                  elevation="none"
                  size="sm"
                  data-testid="code-save-button"
                  aria-label={saveMode === "version" ? "Saving version" : "Save version"}
                  title="Save to the workspace and create a version"
                >
                  <CloudUpload className="h-4 w-4" aria-hidden="true" />
                  {isLargeScreen ? "Save version" : null}
                </ToolbarAction>
              )) : null}
              {!projectWriteDisabled && ((!isLargeScreen && !previewing) || (!versioned && (!isLargeScreen || previewing))) ? (
                <MenuTrigger>
                  <IconButton variant="ghost" size="sm" isPending={saveMode === "draft"} aria-label={saveMode === "draft" ? "Saving draft" : "File editing actions"} title={saveMode === "draft" ? "Saving draft" : "File editing actions"} data-testid="files-viewer-more">
                    <MoreHoriz className="h-4 w-4" aria-hidden="true" />
                  </IconButton>
                  <StudioPopover layout="menu" placement="bottom end">
                    <StudioMenu aria-label="File editing actions">
                      {!isLargeScreen && !previewing ? <>
                        <StudioMenuItem id="undo" onAction={undo} isDisabled={historyLength === 0}>Undo</StudioMenuItem>
                        <StudioMenuItem id="redo" onAction={redo} isDisabled={futureLength === 0}>Redo</StudioMenuItem>
                      </> : null}
                      {!versioned ? (
                        <StudioMenuItem id="draft" onAction={() => { void handleSaveDraft(); }} isDisabled={draftDisabled || saveMode !== null} textValue="Save draft" data-testid="code-save-draft-button">
                          <div className="flex flex-col">
                            <Text variant="bodyCompact">Save draft</Text>
                            <Text variant="caption" tone="muted">Save without creating a version</Text>
                          </div>
                        </StudioMenuItem>
                      ) : null}
                    </StudioMenu>
                  </StudioPopover>
                </MenuTrigger>
              ) : null}
            </>
          ) : null}
        />
      );
    },
    [
      activeFile,
      activePath,
      activeProjectId,
      arScope,
      filesVersioning.originId,
      historyModelPath,
      modelEditor,
      modelTabs,
      onUseVersion,
      modelChanged,
      modelIssue,
      refreshFromWorkspaceCommit,
      restoreModel,
      restoreVersion,
      textPath,
      viewerStateRef,
      writeReady,
      undo,
      redo,
      historyLength,
      futureLength,
      embeddedOpenRequest,
      fileViewerReturnTarget,
      handleOpenChat,
      handleMobileViewerBack,
      handleSave,
      handleSaveDraft,
      handleSaveVersion,
      isLargeScreen,
      mobileView,
      originAvailable,
      projectWriteDisabled,
      workspaceWritesBlocked,
      showExplorerInline,
      activeFileHasVersionChanges,
      saveMode,
      versioned,
      versionedSaving,
      viewerState,
      markdownView,
      setMarkdownView
    ]
  );

  // A link in a page to another file of the space: beside the chat it opens as
  // any file of the chat does, else in this panel. Another page opens as a page.
  const openLinkedFile = useCallback((path: string) => {
    const detail = { path, projectId: activeProjectId, markdownView: fileViewFromChat({ path }) };
    if (embeddedOpenRequest !== undefined && openConversationFile) openConversationFile({ ...detail, returnTarget: "assistant" });
    else void openFileFromEvent(detail);
  }, [activeProjectId, embeddedOpenRequest, openConversationFile, openFileFromEvent]);

  const renderTextViewer = useCallback(() => {
    if (!activeFile) {
      return (
        <div className="flex h-full items-center justify-center text-sm text-slate-500 dark:text-slate-400">
          Select a file to start editing.
        </div>
      );
    }
    activeFilePathRef.current = activeFile.path ?? null;
    const isMarkdown = isMarkdownWorkspacePath(activeFile.path);
    if (isMarkdown && markdownView === "preview") {
      return (
        <div ref={markdownPreviewContainerRef} className="h-full overflow-y-auto px-6 py-5">
          <MarkdownPreview value={activeFile.modified} />
        </div>
      );
    }
    if (activeProjectId && markdownView === "preview" && isPagePath(activeFile.path) && hasPreview(activeFile)) {
      return (
        <WorkspacePagePreview
          projectId={activeProjectId}
          runtimeId={effectiveRuntimeId}
          path={activeFile.path}
          html={activeFile.modified}
          title={activeFile.label ?? activeFile.path}
          onOpenFile={openLinkedFile}
        />
      );
    }
    const editorKey = activeFile.path ?? "files-editor";
    return (
      <CodeEditor
        key={editorKey}
        loading={
          <div className="flex h-full items-center justify-center">
            <LoadingStatus>Loading file…</LoadingStatus>
          </div>
        }
        path={activeFile.path}
        defaultLanguage={getEditorLanguage(activeFile.path)}
        theme={resolvedTheme === "dark" ? STUDIO_MONACO_DARK_THEME : STUDIO_MONACO_LIGHT_THEME}
        value={activeFile.modified}
        onChange={handleChangeActiveFile}
        options={{
          readOnly: projectWriteDisabled,
          domReadOnly: projectWriteDisabled,
          minimap: { enabled: false },
          fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular",
          fontSize: 14,
          lineNumbers: shouldShowEditorLineNumbers(activeFile.path) ? "on" : "off",
          // In syntax colours, a suggestion would look like text that is already in the file.
          inlineSuggest: { enabled: true, syntaxHighlightingEnabled: false },
          quickSuggestions: { other: true, comments: true, strings: true },
          suggestOnTriggerCharacters: true,
          wordBasedSuggestions: "off",
          tabCompletion: "on",
          acceptSuggestionOnEnter: "smart",
          suggest: {
            preview: false,
            selectionMode: "whenQuickSuggestion",
          },
          // Curly quotes and other common prose punctuation should not look like editor errors.
          unicodeHighlight: {
            nonBasicASCII: false,
            ambiguousCharacters: false,
            invisibleCharacters: true,
          },
          automaticLayout: true,
          smoothScrolling: true,
          scrollBeyondLastLine: false,
          // Not every #123 is a colour. Style sheets still mark theirs.
          defaultColorDecorators: "never",
          // Studio recognises a focused text field by its textarea, for the phone keyboard among others.
          editContext: false
        }}
        beforeMount={handleEditorWillMount}
        onMount={handleEditorDidMount}
        wrapperProps={{
        "data-testid": "monaco-editor",
        "data-file": activeFile.path
      }}
    />
    );
  }, [activeFile, activeProjectId, effectiveRuntimeId, handleChangeActiveFile, handleEditorDidMount, handleEditorWillMount, markdownView, openLinkedFile, projectWriteDisabled, resolvedTheme]);

  // The model editor can now show newer bytes than the original directory entry.
  const viewedModel = historyModelPath ? modelEditor : null;
  const viewerSize = viewedModel?.byteLength ?? viewerState.entry?.size ?? activeFile?.size ?? null;
  const viewerModifiedAt = viewedModel && viewedModel.blobOid !== viewerState.entry?.blobOid
    ? null : viewerState.entry?.modified ?? activeFile?.modifiedAt ?? null;
  const refreshIssue = viewerState.mode === "text" && activeFile?.path === viewerState.entry?.path
    ? activeFile?.refreshIssue : undefined;
  const hasConflict = conflictNotice && conflictNotice.path === textPath &&
    currentConflictText(conflictNotice, activeProjectId, filesVersioning.originId, activeFile) !== undefined;
  const viewerModel = viewerState.mode === "unsupported" && viewerState.rawUrl ? modelFormat(viewerState.entry?.path ?? "") : null;
  // The listing can describe a replacement instead of the visible copy.
  const viewerFacts = useMemo(() => refreshIssue || hasConflict || modelIssue ? [] : describeFileViewerFacts({
    size: viewerSize,
    modified: viewerModifiedAt,
    mimeType: viewerState.entry?.mimeType,
  }), [refreshIssue, hasConflict, modelIssue, viewerSize, viewerModifiedAt, viewerState.entry?.mimeType]);

  const viewerBody = useMemo(() => {
    switch (viewerState.mode) {
      case "loading":
        return (
          <div className="flex h-full items-center justify-center">
            <LoadingStatus>Loading file…</LoadingStatus>
          </div>
        );
      case "text":
        return renderTextViewer();
      case "image":
        return viewerState.imageUrl ? (
          <div className={`flex h-full items-center justify-center bg-slate-50 ${DARK_PANEL_BG_CLASS}`}>
            <img
              src={viewerState.imageUrl}
              alt={viewerState.entry?.name ?? "Preview"}
              className={`max-h-full max-w-full rounded-xl border border-slate-200 bg-white shadow-sm ${DARK_DIVIDER_BORDER_CLASS} ${DARK_PANEL_BG_CLASS}`}
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-slate-500">
            Unable to load image preview.
          </div>
        );
      case "unsupported": {
        const path = viewerState.entry?.path ?? "";
        if (viewerModel && viewerState.rawUrl) {
          return (
            <Suspense fallback={<LoadingStatus>Loading 3D tools…</LoadingStatus>}>
              <ARWorkspace key={JSON.stringify([arScope, path, viewerState.entry?.modified, viewerState.entry?.blobOid])}
                refresh={historyModelPath ? modelRefresh : undefined} comparing={comparingModel}
                onViewProtectionChange={reportModelProtection}
                onEditorState={historyModelPath ? setModelEditor : undefined}
                selectedPart={selectedPart}
                selectedPartBlobOid={activePick?.blobOid}
                partFocus={partFocus}
                onPickPart={!modelUnavailable && partPath && partOrigin ? pickPart : undefined}
                onTransform={modelPath && onArtifactDetails ? reportTransform : undefined}
                onUseSavedCopy={modelPath && openConversationFile && onArtifactDetails ? handleUseSavedCopy : undefined}
                fileDetails={<FileDetailsButton facts={viewerFacts} />}
                source={{ format: viewerModel, path, url: viewerState.rawUrl }} saveCopy={arSave(getParentPath(path) ?? "")} />
            </Suspense>
          );
        }
        return (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
            <Badge size="sm" className="px-4 py-2 text-sm">
              {viewerState.entry?.mimeType ?? "Unsupported file type"}
            </Badge>
            <Text as="p" variant="body" tone="muted" className="max-w-sm">
              This file cannot be opened directly in the studio. Download it or open it in a new tab to preview.
            </Text>
            <div className="flex gap-3">
              <a
                href={viewerState.rawUrl ?? "#"}
                target="_blank"
                rel="noreferrer"
                className={`rounded-full border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 ${DARK_PANEL_BORDER_CLASS} dark:text-slate-200 ${DARK_RAIL_HOVER_CLASS}`}
              >
                Open in new tab
              </a>
            </div>
          </div>
        );
      }
      case "directory":
        return (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center text-sm text-slate-500">
            <Text as="p" variant="body" tone="inherit">
              Focus on this folder to browse its contents independently or keep using the space root tree.
            </Text>
            <div className="flex gap-3">
              <Button
                onPress={() => focusDirectory(viewerState.entry?.path ?? "")}
                variant="outline"
                size="sm"
                radius="full"
              >
                Focus here
              </Button>
              {normalizedRootPath ? (
                <Button
                  onPress={() => focusDirectory("")}
                  variant="outline"
                  size="sm"
                  radius="full"
                >
                  Reset to space root
                </Button>
              ) : null}
            </div>
          </div>
        );
      case "error":
        return (
          <div className="p-4">
            <InlineNotice tone="danger" role="alert" title="Couldn't open this file" actions={viewerState.entry ? (
              <Button variant="outline" elevation="none" onPress={() => {
                if (embeddedOpenRequest !== undefined) retryEmbedded.current?.();
                else if (viewerState.entry) void handleSelectEntry(viewerState.entry);
              }}>Retry</Button>
            ) : undefined}>
              {viewerState.error ?? "Something went wrong while opening this file."}
            </InlineNotice>
          </div>
        );
      default:
        return (
          <div className="flex h-full items-center justify-center text-sm text-slate-500">
            Select a file to start editing.
          </div>
        );
    }
  }, [arSave, arScope, embeddedOpenRequest, focusDirectory, handleSelectEntry, historyModelPath, modelPath, normalizedRootPath, onArtifactDetails,
    comparingModel, modelRefresh, modelUnavailable, openConversationFile, partPath, partOrigin, pickPart, selectedPart, partFocus, activePick?.blobOid, renderTextViewer,
    reportModelProtection, reportTransform, handleUseSavedCopy, viewerFacts, viewerModel, viewerState]);

  const viewerPanel = useMemo(
    () => (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        <FileHistoryOpenContext.Provider value={reportHistory}>{viewerHeader}</FileHistoryOpenContext.Provider>
        {modelIssue && (
          <InlineNotice role="status" appearance="bar" tone="warning" data-testid="model-refresh-issue"
            actions={<Button size="xs" variant="outline" data-testid="model-refresh-retry"
              onPress={() => void refreshFromWorkspaceCommit(activeProjectId)}>Retry</Button>}>
            {modelIssue === "missing" ? "This model is no longer available at this path." : "Couldn't check the latest model."}
            {" "}Your copy stays open here.
          </InlineNotice>
        )}
        {refreshIssue && activeFile && (
          <InlineNotice role="status" appearance="bar" tone="warning" data-testid="document-refresh-issue"
            actions={<>
              <Button size="xs" variant="outline" onPress={() => {
                const url = URL.createObjectURL(new Blob([getPendingActiveFileContent() ?? activeFile.modified], { type: "text/plain" }));
                const link = document.createElement("a");
                link.href = url;
                link.download = activeFile.path.split("/").pop() || "document.txt";
                link.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}>Download copy</Button>
              <Button size="xs" variant="outline" data-testid="document-refresh-retry"
                onPress={() => void refreshFromWorkspaceCommit(activeProjectId)}>Retry</Button>
            </>}>
            {refreshIssue === "missing" ? "This file is no longer available at this path." : "Couldn't check the latest version."}
            {" "}Your copy stays open here.
          </InlineNotice>
        )}
        {hasConflict && onReviewConflict && (
          <InlineNotice
            role="status"
            appearance="bar"
            tone="warning"
            data-testid="document-conflict"
            actions={
              <Button size="xs" variant="outline" data-testid="review-document-conflict" onPress={onReviewConflict}>
                Review in chat
              </Button>
            }
          >
            A newer version was saved. Your edits are still here.
          </InlineNotice>
        )}
        <div className={`flex-1 min-h-0 overflow-hidden bg-white ${DARK_PANEL_BG_CLASS}`}>{viewerBody}</div>
        {!viewerModel && viewerState.entry?.kind === "file" ? (
          <FileDetailsFooter
            key={viewerState.entry.path}
            status={viewerState.mode === "text" && activeFile && !projectWriteDisabled
              ? versionedSaving || saveMode ? "Saving…" : isFileBufferDirty(activeFile) ? "Unsaved changes" :
                refreshIssue ? "Local copy" : !versioned && activeFileHasVersionChanges ? "Draft saved · version pending" : "Saved"
              : null}
            facts={viewerFacts}
          />
        ) : null}
      </div>
    ),
    [activeFile, activeProjectId, getPendingActiveFileContent, refreshFromWorkspaceCommit, refreshIssue, hasConflict, onReviewConflict, modelIssue,
      viewerBody, viewerHeader, viewerModel, viewerFacts, viewerState.entry, viewerState.mode, projectWriteDisabled, reportHistory, versionedSaving, saveMode, versioned, activeFileHasVersionChanges]
  );

  useEffect(() => {
    setViewerState((current) => {
      // The workspace can also have another panel's file active. Only an
      // explicit conversation open can promote its cached buffer to a viewer.
      if (embeddedOpenRequest !== undefined && (current.mode !== "text" ||
          current.entry?.path !== embeddedOpenRequest?.path)) return current;
      if (!activeFile) {
        return resolveViewerStateWithoutActiveFile(current, viewerStateBridgeRef.current);
      }
      if (current.mode === "loading" && current.entry?.path === activeFile.path) {
        return current;
      }
      const entryFromDirectory =
        findEntryByPath(directoryEntriesRef.current, activeFile.path) ??
        (current.entry?.path === activeFile.path ? current.entry : null);
      const nextEntry = entryFromDirectory?.kind === "file" ? entryFromDirectory : createEntryFromCodeFile(activeFile);
      const shouldUpdate =
        current.mode !== "text" ||
        !current.entry ||
        current.entry.path !== nextEntry.path ||
        current.entry.name !== nextEntry.name ||
        current.entry.size !== nextEntry.size ||
        current.entry.modified !== nextEntry.modified ||
        current.entry.mimeType !== nextEntry.mimeType;
      if (!shouldUpdate) {
        return current;
      }
      return {
        mode: "text",
        entry: nextEntry,
        error: null
      };
    });
  }, [activeFile, directoryEntries, directoryEntriesRef, embeddedOpenRequest, setViewerState]);

  if (!runtimeControllerEnabled) {
    const message = (
      <div className="flex h-full flex-col text-sm text-slate-600 dark:text-slate-300">
        {explorerToolbar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
          <Text variant="body" tone="muted" className="max-w-[22rem]">
            Connect the runtime controller to browse space files.
          </Text>
          <div className="flex flex-wrap justify-center gap-2">
            <Button onPress={handleOpenChat} variant="outline" size="sm" radius="full">
              Back to Assistant
            </Button>
          </div>
        </div>
      </div>
    );

    if (renderMode === "portal") {
      return showExplorer && explorerPortalTarget && typeof document !== "undefined"
        ? createPortal(message, explorerPortalTarget)
        : null;
    }

    return message;
  }

  if (!activeProjectId) {
    const message = (
      <div className="flex h-full flex-col text-sm text-slate-600 dark:text-slate-300">
        {explorerToolbar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
          <Text variant="body" tone="muted" className="max-w-[22rem]">
            Select or create a space to view its files.
          </Text>
          <div className="flex flex-wrap justify-center gap-2">
            <Button onPress={handleOpenProjects} variant="primary" size="sm" radius="full">
              Browse spaces
            </Button>
            <Button onPress={handleOpenChat} variant="outline" size="sm" radius="full">
              Back to Assistant
            </Button>
          </div>
        </div>
      </div>
    );

    if (renderMode === "portal") {
      return showExplorer && explorerPortalTarget && typeof document !== "undefined"
        ? createPortal(message, explorerPortalTarget)
        : null;
    }

    return message;
  }

  const explorerPortal =
    showExplorer && explorerPortalEnabled && explorerPortalTarget && typeof document !== "undefined"
      ? createPortal(treeContent, explorerPortalTarget)
      : null;

  let mainContent: JSX.Element;
  if (!isLargeScreen) {
    if (!showExplorerInline) {
      mainContent = (
        <div className="flex h-full min-h-0 flex-col">
          {tabsSlot}
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="flex flex-1 min-h-0 overflow-hidden">{viewerPanel}</div>
          </div>
        </div>
      );
    } else {
      mainContent = (
        <div className="flex h-full min-h-0 flex-col overflow-hidden">
          {/* Keep the list mounted so Back returns to its folder and scroll position. */}
          <div className="h-full min-h-0" hidden={mobileView !== "tree"}>
            {treeContent}
          </div>
          {mobileView === "viewer" ? viewerPanel : null}
        </div>
      );
    }
  } else if (!showExplorerInline) {
    mainContent = (
      <div className="flex h-full min-h-0 flex-col">
        {tabsSlot}
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="flex flex-1 min-h-0 overflow-hidden">{viewerPanel}</div>
        </div>
      </div>
    );
  } else {
    mainContent = (
      <div className="flex h-full min-h-0 overflow-hidden">
        <div className={`w-[260px] flex-shrink-0 border-r border-slate-200/70 bg-slate-50/40 ${DARK_DIVIDER_BORDER_CLASS} ${DARK_PANEL_BG_CLASS} lg:w-[300px] xl:w-[340px]`}>
          {treeContent}
        </div>
        <div className={`flex-1 min-w-0 flex flex-col bg-white ${DARK_PANEL_BG_CLASS}`}>
          {tabsSlot}
          <div className="flex-1 min-h-0 flex flex-col">{viewerPanel}</div>
        </div>
      </div>
    );
  }

  if (renderMode === "portal") {
    return explorerPortal;
  }

  return (
    <>
      {explorerPortal}
      {mainContent}
      {modelTabs && activeProjectId && filesVersioning.originId && versioningState.historyReady &&
        !projectWriteDisabled && writeReady && !versionedSaving && !historyOpen && !comparingModel &&
        !modelProtected && !modelEditor?.dirty && !modelEditor?.busy && !modelUnavailable && (
        <ModelLinkReceivers key={JSON.stringify([arScope, modelTabs.conversationId])}
          tabs={modelTabs} projectId={activeProjectId} originId={filesVersioning.originId}
          activePath={embeddedOpenRequest?.path ?? null} activeBlob={historyModelPath ? readyBlob : null} />
      )}
    </>
  );
}

function updateEntryMetadata(
  map: DirectoryEntries,
  path: string,
  metadata: Partial<Pick<ControllerWorkspaceEntry, "size" | "modified">>
): DirectoryEntries {
  const parent = getParentPath(path) ?? "";
  const entries = map[parent];
  if (!entries) {
    return map;
  }
  return {
    ...map,
    [parent]: entries.map((entry) =>
      entry.path === path
        ? {
            ...entry,
            size: metadata.size ?? entry.size,
            modified: metadata.modified ?? entry.modified
          }
        : entry
    )
  };
}

function findEntryByPath(map: DirectoryEntries, path: string): ControllerWorkspaceEntry | null {
  const normalized = normalizePath(path);
  const entries = map[getParentPath(normalized) ?? ""];
  if (!entries) {
    return null;
  }
  return entries.find((entry) => normalizePath(entry.path) === normalized) ?? null;
}
