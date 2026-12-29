import { openInCodePanel } from "./openInCodePanel";
import { fileViewFromChat, pageToView } from "./pagePreview";
import { useConversationFileOpener } from "../../../workspace/ConversationFileContext";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppWindow, Eye, NavArrowRight, OpenNewWindow, Page, Undo, WarningTriangle } from "iconoir-react";
import { modelFormat } from "../../../ar/modelFile";
import { Button, IconButton } from "../../../components/Button";
import { StudioDialogBody } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import { isChatSaveRevision, isExcludedFromSpaceHistoryPath } from "../../../conversations/conversationMessageUtils";
import { runtimeEntryIsReady } from "../../../runtime/utils/runtimeEntry";
import type { ChatReviewChange } from "../../../workspace/gitReviewTypes";
import { useStatus } from "../../../status/useStatus";
import { controllerClient } from "../../../sdk/instafy";
import { WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS } from "../../../services/runtimeController/workspaceSave";
import { recordChangeUndone } from "../../../services/runtimeController/changeUndone";
import {
  isTransientWorkspaceBusyError,
  type RevertWorkspaceGitCommitResult,
} from "../../../services/runtimeController/workspaceGit";
import { useRuntime } from "../../../runtime/useRuntime";
import { useOptionalProjectAccess } from "../../../projects/ProjectAccessProvider";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { isArtifactPath } from "../../../workspace/artifactPath";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { useWorkspaceVersioningForProject } from "../../../workspace/useActiveWorkspaceVersioning";
import { getUnifiedDiffRowClass, parseUnifiedDiff, splitUnifiedDiffHeader } from "../../../utils/unifiedDiff";
import type {
  ChatMessageCommitRange,
  ChatMessageFileChange,
  ChatMessageFileChangeType,
  ChatMessageFileLineRange,
  ChatMessageUnsavedReason,
} from "../types";
import { truncateMultiline } from "./chatContentHelpers";
import { ArtifactReviewMenu, CompareVersions } from "./ArtifactReviewActions";
import { renamedFile, wholeFileLines } from "./renamedFile";
import { savedArtifactReview } from "./savedArtifactReview";
import { ChatModelReference } from "./ChatModelReference";
import {
  REVERT_CHECKING_MESSAGE,
  REVERT_RUNNING_MESSAGE,
  REVERT_STILL_RUNNING_MESSAGE,
  REVERT_WAITING_AGAIN_MESSAGE,
  STOPPED_CHANGE_SAVED_LATER_LABEL,
  STOPPED_CHANGE_SAVED_LATER_MESSAGE,
  UNSAVED_REVERT_CONFIRM_MESSAGE,
  UNSAVED_REVERT_MACHINE_OFF_MESSAGE,
  autoRetryDelayMs,
  describeChangeRevertOutcome,
  describeFileNotSaved,
  describeRevertCombined,
  describeRevertConfirm,
  describeRevertOtherWork,
  describeUnsavedChanges,
  describeUnsavedRevertOtherWork,
  describeUnsavedRevertOutcome,
  revertAnswerCode,
  revertCheckFailedCopy,
  revertRetryDelayMs,
  unsavedWorkPlacementFor,
} from "./versioningCopy";
import { REQUEST_MESSAGE_UNDO_EVENT, type MessageUndoRequestDetail } from "./messageUndoRequest";
import { pageFolderOf, useChatSite, useChatSiteSettled, useChatSiteSoFar, type ChatSite } from "./chatSiteContext";
import { normalizeUndonePath, useChatLaterChanges } from "./chatLaterChanges";
import { isFolderRevertablePath, runtimeFolderOriginId, undoFolderRuntimeId } from "./unsavedChangeRevert";
import { followSavedRevision } from "./followSavedRevision";

const {
  fetchDiff: fetchWorkspaceGitDiffFromController,
  fetchHistoryReview: fetchWorkspaceGitHistoryReviewFromController,
  revertPaths: revertWorkspaceGitPathsFromController,
  revertCommit: revertWorkspaceGitCommitFromController,
} = controllerClient.workspace.git;
const { read: readWorkspaceFileFromController } = controllerClient.workspace.files;

// Rows that ask together are told apart within moments; a save takes seconds.
const BUSY_DIFF_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 2_000, 2_000, 2_000];

function resolveChangeMeta(changeType: ChatMessageFileChangeType): { label: string; badgeClass: string } {
  switch (changeType) {
    case "created":
      return {
        label: "Created",
        badgeClass:
          "border-primary-200/80 bg-primary-50/80 text-primary-700 dark:border-primary-400/25 dark:bg-primary-400/[0.07] dark:text-primary-200/85",
      };
    case "deleted":
      return {
        label: "Deleted",
        badgeClass:
          "border-rose-200/80 bg-rose-50/80 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/[0.07] dark:text-rose-200/85",
      };
    case "changed":
      return {
        label: "Updated",
        badgeClass:
          "border-secondary-200/80 bg-secondary-50/80 text-secondary-800 dark:border-secondary-400/25 dark:bg-secondary-400/[0.07] dark:text-secondary-200/85",
      };
    default:
      return {
        label: "Updated",
        badgeClass:
          "border-slate-200/70 bg-slate-100/80 text-slate-700 dark:border-white/[0.08] dark:bg-white/[0.045] dark:text-slate-300",
      };
  }
}

type ChatFileDiffStat =
  | { kind: "loading" }
  | {
      kind: "ready";
      added: number;
      removed: number;
      diffPreview: string;
      truncated: boolean;
      previewMode?: "diff" | "content";
      synthetic?: boolean;
      // The whole file, of one a change that may be a rename added or removed.
      lines?: string[] | null;
    }
  | { kind: "unsupported" }
  | { kind: "error"; error: string | null };

type ChatFileUndoStatus = "reverted" | "removed";

// What "Revert this change" would undo, checked before Revert is offered:
// the files the change's saved version itself touched.
type ChatChangeRevertScope =
  | { status: "checking" }
  // `paths` is everything the version touched; `unlistedPaths` the ones this
  // turn saved without listing them on the card; `renameSources` the card's
  // deleted files the review left out because it lists a rename by its new
  // path only.
  | { status: "ready"; paths: string[]; unlistedPaths: string[]; renameSources: string[] }
  | { status: "other_work"; otherPaths: string[] }
  // The version lists no files of its own: a merge, which the card cannot
  // bound to this turn's commits.
  | { status: "combined" }
  // A change a Stop left unsaved (see unsavedUndo): a later turn of the
  // chat changed `paths`, or the turn found them already changed, or no
  // machine serves the folder.
  | { status: "changed_later"; paths: string[] }
  | { status: "changed_before"; paths: string[] }
  | { status: "machine_off" }
  // `code`: the gateway's answer when it said to try again later: still
  // fetching the space's history or making its copy again (even after one
  // retry), or out of room (never retried).
  | { status: "failed"; code?: string | null };

type ResolvedChatFileChange = {
  file: ChatMessageFileChange;
  workspacePath: string;
};

const MAX_FILES_EXPANDED_BY_DEFAULT = 4;

// Brief lockout after dispatching a conversational undo request so a double
// click cannot fire two requests; the composer chain serializes the rest.
const UNDO_REQUEST_COOLDOWN_MS = 2500;

// How long "Revert this change" waits for the origin before it stops
// waiting (the request itself is never cancelled). The longest normal
// answer is a lease retry, a gateway fetch, a 5 s wait and a second try.
export const REVERT_WAIT_TIMEOUT_MS = 45_000;

const chipBaseClass =
  "inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-primary-300/80 dark:focus-visible:ring-offset-slate-950 disabled:pointer-events-none disabled:opacity-45";
// One distinguishing property per rail role: the summary is a borderless label,
// file chips are the only bordered pills, actions are ghost buttons.
// summaryToggleClass is the chat-wide disclosure vocabulary, reused by other chat surfaces.
// -ml-1.5 hangs the pill's own padding so the label TEXT aligns with the message text column.
export const summaryToggleClass = `${chipBaseClass} -ml-1.5 border-transparent px-1.5 font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-200 dark:hover:bg-white/[0.07]`;
const actionChipClass = `${chipBaseClass} border-transparent font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-white/[0.07] dark:hover:text-slate-100`;
const actionUndoChipClass = `${chipBaseClass} border-transparent font-medium text-slate-600 hover:bg-rose-50 hover:text-rose-700 dark:text-slate-300 dark:hover:bg-rose-400/[0.08] dark:hover:text-rose-200`;
// The save state reads as glyph + words, not a pill; it is a button only so
// touch and keyboard users can open the reason the hover title gives.
const unsavedStateClass =
  "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-1.5 text-xs font-medium text-secondary-800 transition hover:bg-secondary-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:text-secondary-200 dark:hover:bg-secondary-400/[0.08] dark:focus-visible:ring-primary-300/80 dark:focus-visible:ring-offset-slate-950";
const chipFileClass = `${chipBaseClass} border-slate-200/70 bg-white/75 font-mono text-slate-700 hover:border-slate-400/70 hover:bg-slate-100 hover:text-slate-900 dark:border-white/[0.09] dark:bg-white/[0.045] dark:text-slate-200 dark:hover:border-white/[0.16] dark:hover:bg-white/[0.10]`;
const chipFileActiveClass = `${chipBaseClass} border-primary-300/70 bg-primary-50/70 font-mono text-primary-800 hover:border-primary-300 hover:bg-primary-50 dark:border-primary-300/50 dark:bg-primary-300/[0.16] dark:text-primary-200 dark:hover:bg-primary-300/[0.20]`;
const chipFileRevertedClass = `${chipBaseClass} border-slate-200/70 bg-transparent font-mono text-slate-600 hover:border-slate-300 hover:bg-slate-50 dark:border-white/[0.07] dark:text-slate-400 dark:hover:bg-white/[0.05]`;
const chipFileRevertedActiveClass = `${chipBaseClass} border-slate-300 bg-slate-100/80 font-mono text-slate-700 hover:bg-slate-100 dark:border-white/[0.14] dark:bg-white/[0.07] dark:text-slate-300 dark:hover:bg-white/[0.09]`;

function LineDelta({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) {
    return null;
  }
  return (
    <>
      {/* translate-y-px baseline-aligns the 11px digits with the adjacent 12px labels */}
      <span className="inline-flex shrink-0 translate-y-px items-center gap-1 font-mono text-xxs" aria-hidden="true">
        {added > 0 || removed === 0 ? (
          <span className="text-emerald-700 dark:text-emerald-300/85">+{added}</span>
        ) : null}
        {removed > 0 ? <span className="text-rose-700 dark:text-rose-300/85">-{removed}</span> : null}
      </span>
      <span className="sr-only">{`${added} lines added, ${removed} lines removed`}</span>
    </>
  );
}

// Labels come from the workspace path: a runtime's file label is usually the
// bare name already, which would leave two index.ts chips looking the same.
function resolveChipLabels(entries: ResolvedChatFileChange[]): Map<string, string> {
  const baseNameCounts = new Map<string, number>();
  for (const entry of entries) {
    const baseName = entry.workspacePath.split("/").pop() || entry.workspacePath;
    baseNameCounts.set(baseName, (baseNameCounts.get(baseName) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const entry of entries) {
    const segments = entry.workspacePath.split("/");
    const baseName = segments.pop() || entry.workspacePath;
    const needsContext = (baseNameCounts.get(baseName) ?? 0) > 1 && segments.length > 0;
    labels.set(entry.workspacePath, needsContext ? `${segments.pop()}/${baseName}` : baseName);
  }
  return labels;
}

// Middle-truncate so the distinguishing suffix and extension survive; plain CSS
// end-truncation is kept on the span only as an overflow safety net.
function middleTruncateLabel(label: string, max = 28): string {
  if (label.length <= max) {
    return label;
  }
  const head = Math.ceil((max - 1) * 0.55);
  const tail = max - 1 - head;
  return `${label.slice(0, head)}…${label.slice(-tail)}`;
}

function normalizeWorkspacePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function resolveUniqueChatFileChanges(files: ChatMessageFileChange[]): ResolvedChatFileChange[] {
  const seen = new Set<string>();
  const entries: ResolvedChatFileChange[] = [];
  for (const file of files) {
    const workspacePath = normalizeWorkspacePath((file.workspacePath || file.path || "").trim());
    if (!workspacePath || seen.has(workspacePath)) {
      continue;
    }
    seen.add(workspacePath);
    entries.push({ file, workspacePath });
  }
  return entries;
}

function countUnifiedDiffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  const lines = diff.split(/\r?\n/);
  for (const line of lines) {
    if (!line) {
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      continue;
    }
    if (line.startsWith("+")) {
      added += 1;
      continue;
    }
    if (line.startsWith("-")) {
      removed += 1;
    }
  }
  return { added, removed };
}

function getNormalizedTextLines(value: string): string[] {
  if (value.length === 0) {
    return [];
  }
  const normalized = value.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function toReviewStatusCode(changeType: ChatMessageFileChangeType): string {
  switch (changeType) {
    case "created":
      return "A";
    case "deleted":
      return "D";
    case "changed":
      return "M";
    default:
      return "M";
  }
}

function formatFileCount(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

/**
 * The page the files make up, by its folder's name, when every one of them is
 * in the same page's folder (`sites/<name>/`); null otherwise.
 */
function pageOfFiles(entries: ResolvedChatFileChange[]): string | null {
  let page: string | null = null;
  for (const { workspacePath } of entries) {
    const name = pageFolderOf(workspacePath);
    if (name === null || (page !== null && name !== page)) {
      return null;
    }
    page = name;
  }
  return page;
}

const SITE_CREATED = "Created";

// Older sites lived outside sites/<name>/. Require an entry page or site
// manifest and keep the entire change under its folder. A preview in the
// chat alone says nothing about a sibling document or model.
function legacySiteFiles(entries: ResolvedChatFileChange[], madeTheSite: boolean): boolean {
  const [first] = entries;
  // Old creation reports could name just the new top-level folder.
  if (madeTheSite && entries.length === 1 && first?.file.changeType === "created" && !/[./]/u.test(first.workspacePath)) {
    return true;
  }
  const entry = entries.find(({ workspacePath }) => /(?:^|\/)(?:[^/]+\.html?|map\.config\.json|bound\.json)$/iu.test(workspacePath));
  if (!entry || pageFolderOf(entry.workspacePath)) return false;
  const folder = entry.workspacePath.slice(0, entry.workspacePath.lastIndexOf("/") + 1);
  return folder ? entries.every(({ workspacePath }) => workspacePath.startsWith(folder)) : entries.length === 1;
}

/**
 * What the row says for a page's or a site's files, never a file count or the
 * lines in them. Files that are all one page's name that page, in every chat,
 * by the title its card in this chat gives it ("Changed Three days in
 * Seville"), else as a page ("Changed a page"): never by its folder's name,
 * which is no word of the person's, also while the chat's cards are still
 * coming in, and never by a file in it ("data.json"). Other files of the
 * chat's site read "Changed the site". Either reads "Created" for the turn
 * that made the site, when it created every one of them. Null when the files
 * are no site's.
 */
function siteChangeLabel(
  site: ChatSite | null,
  madeSite: boolean,
  madeTheSite: boolean,
  files: ChatMessageFileChange[],
): string | null {
  const entries = resolveUniqueChatFileChanges(files);
  if (entries.length === 0) {
    return null;
  }
  const page = pageOfFiles(entries);
  // A card already linked to a page cannot account for another turn's
  // loose files, even an HTML document.
  const legacyPreview = madeSite || site?.pageTitles.size === 0;
  if (page === null && (!legacyPreview || !legacySiteFiles(entries, madeTheSite))) {
    return null;
  }
  const verb = (madeSite || site !== null) && madeTheSite && entries.every((entry) => entry.file.changeType === "created") ? SITE_CREATED : "Changed";
  return page === null ? `${verb} the site` : `${verb} ${site?.pageTitles.get(page) ?? "a page"}`;
}

function resolveChangeSetVerb(entries: ResolvedChatFileChange[]): string {
  if (entries.length === 0) {
    return "Edited";
  }
  const allCreated = entries.every((entry) => entry.file.changeType === "created");
  if (allCreated) {
    return "Created";
  }
  const allDeleted = entries.every((entry) => entry.file.changeType === "deleted");
  if (allDeleted) {
    return "Deleted";
  }
  return "Edited";
}

function buildSyntheticDiffPreview(
  path: string,
  contentText: string,
  changeType: ChatMessageFileChangeType,
): { diff: string; added: number; removed: number } {
  const normalizedPath = normalizeWorkspacePath(path);
  const lines = getNormalizedTextLines(contentText);

  if (changeType === "deleted") {
    return {
      diff: [
        `diff --git a/${normalizedPath} b/${normalizedPath}`,
        "deleted file mode 100644",
        "index 0000000..0000000",
        `--- a/${normalizedPath}`,
        "+++ /dev/null",
      ].join("\n"),
      added: 0,
      removed: 0,
    };
  }

  const hunkHeader = lines.length > 0 ? `@@ -0,0 +1,${lines.length} @@` : "@@ -0,0 +0,0 @@";
  return {
    diff: [
      `diff --git a/${normalizedPath} b/${normalizedPath}`,
      changeType === "created" ? "new file mode 100644" : "index 0000000..1111111 100644",
      changeType === "created" ? "--- /dev/null" : `--- a/${normalizedPath}`,
      `+++ b/${normalizedPath}`,
      hunkHeader,
      ...lines.map((line) => `+${line}`),
    ].join("\n"),
    added: lines.length,
    removed: 0,
  };
}

export function ChatFileChangeList({
  files,
  projectId,
  commitRange: turnRange,
  unsavedReason: turnUnsavedReason,
  messageId,
  messageTimestamp,
  madeSite = false,
}: {
  files: ChatMessageFileChange[];
  projectId?: string | null;
  // The run's base..head commits: pins diffs to what that run changed (real
  // edit diffs on snapshot-history origins, stable after later edits).
  commitRange?: ChatMessageCommitRange | null;
  // Set when the run's save failed or did not run, so the rail says "Not
  // saved" for the whole change. Files a partial save left out carry their
  // own `notSaved` instead.
  unsavedReason?: ChatMessageUnsavedReason | null;
  // Identity of the chat message these changes belong to. When present, the
  // Undo chip becomes a conversational affordance (#165): it asks the agent to
  // undo that message's change instead of silently reverting files. Without it
  // the chip falls back to the legacy file revert on a space that keeps
  // versions the old way, and to "Revert this change" alone elsewhere.
  messageId?: string | null;
  messageTimestamp?: number | null;
  // This turn opened a preview. Only its site's files get a site summary.
  madeSite?: boolean;
}) {
  // Undefined while the chat's history is still coming in: the row waits for
  // it (below), so it never names its page one way, then another.
  const chatSiteOrPending = useChatSite();
  const chatSite = chatSiteOrPending ?? null;
  const chatSiteSettled = useChatSiteSettled();
  const chatSiteSoFar = useChatSiteSoFar();
  // The turn that made the site: the one that opened its card, or the chat's
  // first change. A later turn whose files are all new (a page added, a list
  // written) changed the site.
  const madeTheSite =
    madeSite ||
    chatSite?.firstChangeAt == null ||
    messageTimestamp == null ||
    messageTimestamp <= chatSite.firstChangeAt;
  const { openPanelTab, requestUrlPush, openGitDiffTab } = useWorkspaceTabs();
  const { showStatus } = useStatus();
  const { effectiveRuntimeId, runtimeReady, runtimeStatuses } = useRuntime();
  const [confirmSave, setConfirmSave] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const [savedRetry, setSavedRetry] = useState<{
    key: string;
    range: ChatMessageCommitRange;
    recorded: boolean;
  } | null>(null);
  const changeKey = JSON.stringify([projectId, messageId, messageTimestamp, files.map((file) => file.workspacePath)]);
  const savedRange = savedRetry?.key === changeKey ? savedRetry.range : null;
  const commitRange = savedRange ?? turnRange;
  const unsavedReason = savedRange ? null : turnUnsavedReason;
  const laterChanges = useChatLaterChanges();
  const recordedRetry = messageId && laterChanges?.savedAfterRetry?.(messageId);
  const projectAccess = useOptionalProjectAccess();
  // How the space keeps versions. Instances share one probe and cache, and
  // the store's origin counts only when it belongs to this card's project.
  const versioning = useWorkspaceVersioningForProject({ projectId });
  const unsavedWorkPlacement = unsavedWorkPlacementFor(versioning);
  // Every save is a version on the stateless gateway and on a Desktop origin.
  // There the change is undone by reverting the version its save published
  // (the canonical range's head) as a new version, never by discarding
  // paths. Until a probe answers, the mode is legacy and the card behaves as
  // it always has.
  const savesAreVersions = versioning.mode === "stateless" || versioning.mode === "desktop";
  const revertRange = savesAreVersions && commitRange?.source === "git" ? commitRange : null;
  const projectWriteEnabled =
    projectAccess?.projectCapabilitiesResolved === true &&
    projectAccess.canWriteProject === true;
  const [undoing, setUndoing] = useState(false);
  const [undoRequestPending, setUndoRequestPending] = useState(false);
  const [expandedDiffByPath, setExpandedDiffByPath] = useState<Record<string, boolean>>({});
  const [statsByPath, setStatsByPath] = useState<Record<string, ChatFileDiffStat>>({});
  const [gitSupported, setGitSupported] = useState<boolean | null>(null);
  const [diffRefreshNonce, setDiffRefreshNonce] = useState(0);
  const [undoStatusByPath, setUndoStatusByPath] = useState<Record<string, ChatFileUndoStatus>>({});
  const [railExpanded, setRailExpanded] = useState(
    () => !siteChangeLabel(chatSite, madeSite, madeTheSite, files) && resolveUniqueChatFileChanges(files).length <= MAX_FILES_EXPANDED_BY_DEFAULT,
  );
  const [unsavedNoteOpen, setUnsavedNoteOpen] = useState(false);
  const [openNotSavedNotes, setOpenNotSavedNotes] = useState<Record<string, boolean>>({});
  const [revertConfirmOpen, setRevertConfirmOpen] = useState(false);
  const [revertingChange, setRevertingChange] = useState(false);
  // The files were undone by a saved revert version, not by a path discard.
  const [revertedByVersion, setRevertedByVersion] = useState(false);
  // The files were put back in the folder by Undo of a change no save took.
  const [revertedInFolder, setRevertedInFolder] = useState(false);
  const [revertScope, setRevertScope] = useState<ChatChangeRevertScope | null>(null);
  const revertScopeRequestRef = useRef(0);
  // The revert request this card has running, settled once its answer has
  // been shown. One at a time: a second request would only meet the first
  // one's lease, so the card waits for the first one again instead.
  const runningRevertRef = useRef<Promise<void> | null>(null);
  // The dialog reopened while that request still runs, after the card had
  // stopped waiting for it.
  const [revertWaitingAgain, setRevertWaitingAgain] = useState(false);
  // Set when the dialog closes after a revert request: focus goes back to
  // the card, never to the page body.
  const [returnFocusAfterRevert, setReturnFocusAfterRevert] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const revertChipRef = useRef<HTMLButtonElement | null>(null);
  const summaryToggleRef = useRef<HTMLButtonElement | null>(null);
  // The dialog's safe choice: focus goes back here whenever the control
  // that had it is replaced (Try again becomes Revert once a check passes).
  const revertCancelRef = useRef<HTMLButtonElement | null>(null);
  const cardIdBase = useId();

  const resolvedFiles = useMemo(() => resolveUniqueChatFileChanges(files), [files]);

  const uniquePaths = useMemo(
    () => resolvedFiles.map((entry) => entry.workspacePath),
    [resolvedFiles],
  );

  const changeTypeByPath = useMemo(() => {
    const next: Record<string, ChatMessageFileChangeType> = {};
    for (const entry of resolvedFiles) {
      next[entry.workspacePath] = entry.file.changeType;
    }
    return next;
  }, [resolvedFiles]);

  const uniquePathsKey = useMemo(() => uniquePaths.join("\n"), [uniquePaths]);

  // One file removed and one added may be a single file under another name.
  const mayBeRenamed = resolvedFiles.length === 2 &&
    resolvedFiles.some(({ file }) => file.changeType === "deleted") &&
    resolvedFiles.some(({ file }) => file.changeType === "created");

  useEffect(() => {
    if (uniquePaths.length === 0) {
      setUndoStatusByPath({});
      return;
    }
    setUndoStatusByPath((prev) => {
      let changed = false;
      const next: Record<string, ChatFileUndoStatus> = {};
      for (const path of uniquePaths) {
        const status = prev[path];
        if (!status) {
          continue;
        }
        next[path] = status;
      }
      if (Object.keys(prev).some((key) => !next[key])) {
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [uniquePaths, uniquePathsKey]);

  // The files the person already undid (the chat holds the lines an Undo
  // leaves, naming them) read as undone, with nothing left to review or undo,
  // after a reload or a switch back to the chat too. A file that Undo left as
  // it was (one the turn's save never took, say) keeps its state.
  const undonePathsInChat = messageId ? laterChanges?.undone?.(messageId) ?? null : null;
  const shownUndoStatusByPath = useMemo(() => {
    if (!undonePathsInChat || undonePathsInChat.size === 0) return undoStatusByPath;
    const undone: Record<string, ChatFileUndoStatus> = {};
    for (const { file, workspacePath } of resolvedFiles) {
      if (!undonePathsInChat.has(normalizeUndonePath(workspacePath))) continue;
      undone[workspacePath] = file.changeType === "created" ? "removed" : "reverted";
    }
    return { ...undone, ...undoStatusByPath };
  }, [resolvedFiles, undoStatusByPath, undonePathsInChat]);
  // How those files were undone, as the row knew it when its Undo answered:
  // a saved change by a new saved version, a change no save took in the
  // folder. Either way that Undo is spent, also after a reload; what it left
  // (a file the save never took) keeps the Undo that asks the agent.
  const undoneByLine = Boolean(undonePathsInChat && undonePathsInChat.size > 0);
  const shownRevertedByVersion = revertedByVersion || (undoneByLine && commitRange?.source === "git");
  const shownRevertedInFolder = revertedInFolder || (undoneByLine && commitRange?.source !== "git");

  const pendingEntries = useMemo(
    () => resolvedFiles.filter(({ workspacePath }) => !shownUndoStatusByPath[workspacePath]),
    [resolvedFiles, shownUndoStatusByPath],
  );

  const pendingPaths = useMemo(
    () => pendingEntries.map((entry) => entry.workspacePath),
    [pendingEntries],
  );

  const pendingCount = pendingPaths.length;
  const totalCount = uniquePaths.length;

  const revertedCount = totalCount - pendingCount;
  // Every file of the change is undone: the row is history.
  const allUndone = totalCount > 0 && pendingCount === 0;
  // Files the turn's save left out; reverted ones have nothing left to save.
  const notSavedCount = pendingEntries.filter((entry) => entry.file.notSaved).length;

  const siteLabel = revertedCount === 0 ? siteChangeLabel(chatSite, madeSite, madeTheSite, files) : null;
  const siteSummary = siteLabel !== null;
  // Stats load only from a ready runtime. A space whose machine is not running
  // (it waits until someone writes in the chat) is not loading anything, so
  // it shows no placeholder rather than one that never resolves.
  const statsLoading =
    runtimeReady &&
    pendingPaths.some((path) => {
      const stat = statsByPath[path];
      return !stat || stat.kind === "loading";
    });
  // What is in the two files says whether they are one: until both are read
  // the row waits for its words, rather than count two files and then name one.
  const renameKnowable = mayBeRenamed && Boolean(projectId) && revertedCount === 0 && !siteSummary;
  const renamePending = renameKnowable && statsLoading;
  const renamed = useMemo(
    () => renameKnowable
      ? renamedFile(resolvedFiles.map(({ file, workspacePath }) => {
          const stat = statsByPath[workspacePath];
          return {
            path: workspacePath,
            changeType: file.changeType,
            lines: stat?.kind === "ready" ? stat.lines ?? null : null,
          };
        }))
      : null,
    [renameKnowable, resolvedFiles, statsByPath],
  );
  const chipLabels = resolveChipLabels(resolvedFiles);
  const renameLabel = (() => {
    const [from, to] = (["deleted", "created"] as const).map((changeType) => {
      const path = resolvedFiles.find(({ file }) => file.changeType === changeType)?.workspacePath ?? "";
      return middleTruncateLabel(chipLabels.get(path) ?? path);
    });
    return `Renamed ${from} to ${to}`;
  })();
  // A page's row says nothing until its words are known: its title and
  // "Created" or "Changed" come from the page's card, which the chat's history
  // may still be bringing. Once the cards are all here, a page none of them
  // names (deleted, or another chat's) reads "a page".
  const pageOfTheFiles = siteSummary ? pageOfFiles(resolvedFiles) : null;
  // "Created" by the turn's own card is known. By being the chat's first
  // change it is not, until the history has settled: an older change may yet
  // arrive, and the row would turn to "Changed".
  const createdByOrderAlone = !madeSite && siteLabel !== null && siteLabel.startsWith(`${SITE_CREATED} `);
  const pageWordsPending = pageOfTheFiles !== null &&
    (chatSiteOrPending === undefined ||
      (!chatSiteSettled && (!chatSite?.pageTitles.has(pageOfTheFiles) || createdByOrderAlone)));
  // The words that row will most likely show, from the history loaded so far:
  // its placeholder takes their width, so the row keeps its size when they
  // come and nothing beside it moves. Never shown, and only for a page whose
  // title is in, never "a page".
  const likelySite = chatSiteOrPending === undefined ? chatSiteSoFar : chatSite;
  const likelyWords = pageWordsPending && pageOfTheFiles !== null && likelySite?.pageTitles.has(pageOfTheFiles)
    ? siteChangeLabel(
        likelySite,
        madeSite,
        madeSite || likelySite.firstChangeAt == null || messageTimestamp == null || messageTimestamp <= likelySite.firstChangeAt,
        files,
      )
    : null;
  // The chat's site can show up after these files did (a later turn opened its
  // card): its files then fold behind the site's line, unless the person opened them.
  // So do the files of a change that is undone, behind "Undone", before the row
  // is drawn, also when it was undone elsewhere or before a reload. A renamed
  // file's two names are in the row's words already.
  const railToggledByPerson = useRef(false);
  const namedByRow = siteSummary || allUndone || renamePending || renamed !== null;
  useLayoutEffect(() => {
    if (!railToggledByPerson.current) {
      setRailExpanded(!namedByRow && totalCount <= MAX_FILES_EXPANDED_BY_DEFAULT);
    }
  }, [namedByRow, totalCount]);
  const compactSummaryLabel = (() => {
    if (totalCount === 0) {
      return "No file changes";
    }
    // One word, so the reply above it no longer reads as how things are now.
    if (allUndone) {
      return "Undone";
    }
    const notSavedSuffix = notSavedCount > 0 ? ` · ${notSavedCount} not saved` : "";
    if (siteLabel) {
      return `${siteLabel}${notSavedSuffix}`;
    }
    if (renamed) {
      return `${renameLabel}${notSavedSuffix}`;
    }
    if (revertedCount > 0) {
      return `${resolveChangeSetVerb(pendingEntries)} ${formatFileCount(totalCount)} · ${revertedCount} undone${notSavedSuffix}`;
    }
    return `${resolveChangeSetVerb(pendingEntries)} ${formatFileCount(pendingCount)}${notSavedSuffix}`;
  })();

  const wordsPending = pageWordsPending || renamePending;
  const likelyLabel = likelyWords
    ? `${likelyWords}${notSavedCount > 0 ? ` · ${notSavedCount} not saved` : ""}`
    : renamePending ? renameLabel : null;

  // A change a Stop left unsaved that a later turn's save took with its own
  // (that turn's reply says which files): the row says so once a save took
  // every file it still shows that a save can take (never the files the
  // space's history leaves out). Until then one of them is still unsaved in
  // the folder, and the row keeps saying that.
  const savedLaterPaths = messageId ? laterChanges?.savedLater?.(messageId) ?? null : null;
  const savedLater = (() => {
    if (unsavedReason !== "stopped_before_save" || savedLaterPaths === null) return false;
    const savable = pendingPaths.filter((path) => !isExcludedFromSpaceHistoryPath(path));
    return savable.length > 0 && savable.every((path) => savedLaterPaths.has(normalizeUndonePath(path)));
  })();
  const ranOn = messageId ? laterChanges?.ranOn?.(messageId) ?? null : null;
  // A machine leaves the list ten minutes after it stopped, and other members never see a person's own.
  const ranOnMachine = ranOn === null ? undefined : runtimeStatuses.find((entry) => entry.runtimeId === ranOn);
  const onOwnComputer = ranOn !== null && !ranOnMachine ? "unknown" : ranOnMachine?.isPrivateSelfHosted === true;
  // Reverted files have nothing left to save, so the state follows the actions.
  const unsavedNote =
    unsavedReason && pendingCount > 0
      ? savedLater
        ? STOPPED_CHANGE_SAVED_LATER_MESSAGE
        : describeUnsavedChanges(unsavedReason, { ...unsavedWorkPlacement, onOwnComputer })
      : null;
  const unsavedNoteId = `${cardIdBase}-unsaved`;

  // Retry a failed publish only on the computer that ran the turn. Never
  // target whichever machine happens to be selected now or sync all paths.
  const saveFailed = unsavedReason === "save_failed" || unsavedReason === "save_not_started";
  const saveOwner = saveFailed && messageId ? laterChanges?.saveOwner?.(messageId) : null;
  const saveOriginId = runtimeFolderOriginId(runtimeStatuses, ranOn);
  const saveComputer = ranOnMachine?.displayName?.trim() || "the computer that ran this turn";
  const savePaths = pendingPaths.filter((path) => !isExcludedFromSpaceHistoryPath(path));
  const eligible = saveFailed && !revertedCount && !notSavedCount && savePaths.length > 0 &&
    savePaths.every((path) =>
      isFolderRevertablePath(path) &&
      !path.split("/").some((part) => !part || part === "." || part === "..")
    );
  const canRetrySave = eligible && saveOwner?.isViewer && projectWriteEnabled && projectId;
  const saveTarget = canRetrySave && saveOriginId && ranOn && runtimeEntryIsReady(ranOnMachine)
    ? JSON.stringify([changeKey, ranOn, saveOriginId, savePaths]) : null;
  const retrySave = async () => {
    if (!projectId || !messageId || !saveTarget || confirmSave !== saveTarget || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setConfirmSave(null);
    try {
      const result = await controllerClient.workspace.git.syncToRemote({
        projectId,
        runtimeId: ranOn,
        originId: saveOriginId,
        routing: "default",
        paths: savePaths,
        chatSaveMessageId: messageId,
        message: "Save changes from chat",
        leaseConflictRetryDelayMs: WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS,
      }).catch(() => null);
      const report = result?.report;
      const saved = result?.ok && !result.conflict && result.committed !== false &&
        !report?.conflictedPaths.length && !report?.rejectedPaths.length && !report?.failure &&
        (report?.gitSyncStatus === "published" || (!report?.gitSyncStatus && result.committed === true));
      if (saved && result.rev && result.baseRev && isChatSaveRevision(result.baseRev, result.rev)) {
        setSavedRetry({ key: changeKey, recorded: result.chatSaveRecorded === true, range: {
          base: result.baseRev, head: result.rev, source: "git", savedPaths: savePaths,
          originId: saveOriginId ?? undefined,
        } });
        showStatus("Saved as a new version.", "success", 3000);
      } else {
        showStatus(
          result?.ok || result?.errorInfo?.code === "write_unconfirmed"
            ? "Couldn't confirm that all these changes were saved. Check the files in History."
            : `Couldn't save from ${saveComputer}. Check its connection and try again.`,
          "warning", 6000,
        );
      }
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  // A single file needs no summary/toggle chip: the file chip carries
  // everything. A site the turn made has one, whatever its size, and so does
  // an undone change ("Undone"), its files one press away.
  const { issue, recoveryVersion } = useWorkspaceAvailability();
  const canReview = issue?.kind !== "access" && (!projectAccess || (projectAccess.projectCapabilitiesResolved &&
    !projectAccess.projectAccessBlocked && !projectAccess.projectAccessPending &&
    !projectAccess.projectAccessUnavailable && !projectAccess.projectAccessDeleted));
  const review = useMemo(() => !canReview || revertedCount || unsavedReason || pageWordsPending ? null
    : savedArtifactReview(projectId, versioning.originId, revertRange, resolvedFiles),
  [canReview, pageWordsPending, projectId, resolvedFiles, revertRange, revertedCount, unsavedReason, versioning.originId]);
  const [details, setDetails] = useState<{ key: string; expanded: boolean } | null>(null);
  // A history probe may finish after someone has already opened a file.
  const showingDetails = !!review && (details?.key === review.key ? details.expanded
    : Object.values(expandedDiffByPath).some(Boolean) || (railToggledByPerson.current && railExpanded));
  const compactArtifact = review && !showingDetails ? review.scope.group : null;
  const extraFiles = review ? totalCount - review.scope.group.paths.length : 0;
  const showSummaryToggle = siteSummary || (!review && (totalCount > 1 || allUndone));
  const filesExpanded = review ? showingDetails : railExpanded;
  const toggleReviewDetails = () => {
    if (review) setDetails({ key: review.key, expanded: !showingDetails });
  };
  const visibleChipEntries = compactArtifact && !siteSummary
    ? resolvedFiles.filter(entry => entry.workspacePath === compactArtifact.primaryPath)
    : filesExpanded || !showSummaryToggle ? resolvedFiles : [];

  useEffect(() => {
    if (compactArtifact || !projectId || !runtimeReady || uniquePaths.length === 0) {
      return;
    }

    let cancelled = false;

    setStatsByPath(() => Object.fromEntries(uniquePaths.map((path) => [path, { kind: "loading" } as const])));
    setGitSupported(null);

    // Another row of the chat may be asking at the same moment, or the space
    // is saving: its machine then says that it is busy.
    const askForDiff = async (path: string) => {
      for (const retryInMs of [...BUSY_DIFF_RETRY_DELAYS_MS, null]) {
        const result = await fetchWorkspaceGitDiffFromController({
          projectId,
          runtimeId: effectiveRuntimeId ?? null,
          path,
          base: commitRange?.base ?? null,
          commit: commitRange?.head ?? null,
        });
        if (cancelled || retryInMs === null || !isTransientWorkspaceBusyError(result?.error)) {
          return result;
        }
        await new Promise((resolve) => window.setTimeout(resolve, retryInMs));
        if (cancelled) {
          break;
        }
      }
      return null;
    };

    void (async () => {
      for (const path of uniquePaths) {
        if (cancelled) {
          return;
        }

        const result = await askForDiff(path);

        if (cancelled) {
          return;
        }

        if (!result) {
          setStatsByPath((prev) => ({
            ...prev,
            [path]: { kind: "error", error: null },
          }));
          continue;
        }

        if (!result.supported) {
          setGitSupported(false);
          setStatsByPath(() =>
            Object.fromEntries(uniquePaths.map((entryPath) => [entryPath, { kind: "unsupported" } as const])),
          );
          return;
        }

        setGitSupported(true);
        const diffValue = result.diff ?? "";
        const changeType = changeTypeByPath[path] ?? "changed";
        // A newly created file can return an empty diff during the brief window
        // before its change is committed/synced on the origin. Rather than
        // dead-ending on "No diff available", synthesize the added-lines diff from
        // the file's current contents, which is accurate for a create (every line is new).
        const shouldSynthesizeEmptyDiff =
          diffValue.trim().length === 0 &&
          !review && !modelFormat(path) &&
          (isExcludedFromSpaceHistoryPath(path) || changeType === "created");
        if (shouldSynthesizeEmptyDiff) {
          const fileResult = await readWorkspaceFileFromController({
            projectId,
            runtimeId: effectiveRuntimeId ?? null,
            path,
          });

          if (cancelled) {
            return;
          }

          if (fileResult?.isText && typeof fileResult.contentText === "string") {
            const syntheticPreview = buildSyntheticDiffPreview(
              path,
              fileResult.contentText,
              changeType,
            );
            const preview = truncateMultiline(syntheticPreview.diff, 4000);
            setStatsByPath((prev) => ({
              ...prev,
              [path]: {
                kind: "ready",
                added: syntheticPreview.added,
                removed: syntheticPreview.removed,
                diffPreview: preview.text,
                truncated: preview.truncated,
                previewMode: "diff",
                synthetic: true,
                lines: mayBeRenamed ? wholeFileLines(syntheticPreview.diff) : null,
              },
            }));
            continue;
          }
        }

        // No diff and a reason for it says nothing of the file: not that none
        // of its lines changed.
        const diffError = result.error;
        if (diffError && diffValue.trim().length === 0) {
          setStatsByPath((prev) => ({ ...prev, [path]: { kind: "error", error: diffError } }));
          continue;
        }

        const { added, removed } = countUnifiedDiffStats(diffValue);
        const preview = truncateMultiline(diffValue, 4000);
        setStatsByPath((prev) => ({
          ...prev,
          [path]: {
            kind: "ready",
            added,
            removed,
            diffPreview: preview.text,
            truncated: Boolean(result.truncated) || preview.truncated,
            previewMode: "diff",
            synthetic: false,
            lines: mayBeRenamed ? wholeFileLines(diffValue) : null,
          },
        }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    changeTypeByPath,
    compactArtifact,
    review,
    commitRange?.base,
    commitRange?.head,
    diffRefreshNonce,
    effectiveRuntimeId,
    mayBeRenamed,
    projectId,
    runtimeReady,
    uniquePaths,
    uniquePathsKey,
  ]);

  const totals = useMemo(() => {
    if (pendingPaths.length === 0) {
      return null;
    }
    // Only what changed on the way, not the whole file twice.
    if (renamed) {
      return { added: renamed.added, removed: renamed.removed };
    }
    const allReady = pendingPaths.every((path) => statsByPath[path]?.kind === "ready");
    if (!allReady) {
      return null;
    }
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const path of pendingPaths) {
      const stat = statsByPath[path];
      if (stat?.kind === "ready") {
        totalAdded += stat.added;
        totalRemoved += stat.removed;
      }
    }
    return { added: totalAdded, removed: totalRemoved };
  }, [pendingPaths, renamed, statsByPath]);

  const openConversationFile = useConversationFileOpener();
  // The page this turn made or changed, for the person to look at. A site with
  // a card of its own is seen there.
  const viewablePage = siteSummary || review
    ? null
    : pageToView(pendingEntries.filter(({ file }) => file.changeType !== "deleted").map(({ workspacePath }) => workspacePath));
  const handleNavigate = useCallback(
    (path: string, range?: ChatMessageFileLineRange | null) => {
      if (typeof window === "undefined") {
        return;
      }
      const trimmedPath = path.trim();
      if (!trimmedPath) {
        return;
      }
      const detail: {
        path: string;
        projectId?: string | null;
        returnTarget?: "assistant";
        line?: number;
        range?: { from: number; to: number };
      } = { path: trimmedPath };
      detail.returnTarget = "assistant";
      if (projectId) {
        detail.projectId = projectId;
      }
      if (range) {
        detail.line = range.from;
        detail.range = { from: range.from, to: range.to };
      }
      if (openConversationFile) {
        openConversationFile(detail);
        return;
      }
      openInCodePanel({ ...detail, markdownView: fileViewFromChat(detail) }, openPanelTab, requestUrlPush);
    },
    [openConversationFile, openPanelTab, projectId, requestUrlPush],
  );

  const handleOpenDiff = useCallback(
    (path: string) => {
      const normalizedPath = normalizeWorkspacePath(path.trim());
      if (!normalizedPath) {
        return;
      }
      // Same pinning as the card: the tab shows what this run changed.
      const saved = (!recordedRetry && !savedRange) || commitRange?.savedPaths?.includes(normalizedPath);
      openGitDiffTab({ path: normalizedPath, commitRange: saved ? commitRange ?? null : null });
    },
    [commitRange, openGitDiffTab, recordedRetry, savedRange],
  );

  const handleReview = useCallback(() => {
    const firstPath = pendingPaths[0] ?? null;
    if (!firstPath) {
      return;
    }
    const hasExcludedSelectedPaths = pendingPaths.some((path) => isExcludedFromSpaceHistoryPath(path));
    const reviewDetail = {
      review: hasExcludedSelectedPaths && !savedRange && !recordedRetry
        ? {
            kind: "workingTree" as const,
            title: "Review changes",
            entries: pendingPaths.map((path) => {
              const stat = statsByPath[path];
              return {
                path,
                code: toReviewStatusCode(changeTypeByPath[path] ?? "changed"),
                embeddedRepoRoot: null,
                diffPreview: stat?.kind === "ready" ? stat.diffPreview : "",
                previewMode: stat?.kind === "ready" ? stat.previewMode ?? "diff" : "diff",
                synthetic: stat?.kind === "ready" ? Boolean(stat.synthetic) : false,
                truncated: stat?.kind === "ready" ? stat.truncated : false,
              };
            }),
            initialPath: firstPath,
            initialMode: "all" as const,
          }
        : {
            kind: "workingTree" as const,
            title: "Review changes",
            entries: pendingEntries.map(({ workspacePath: path, file }) => ({
              path,
              code: "",
              embeddedRepoRoot: null,
              change: ((): ChatReviewChange | undefined => {
                if (file.notSaved || (unsavedReason && !savedLater) ||
                    ((savedRange || recordedRetry) && isExcludedFromSpaceHistoryPath(path))) return { state: "unsaved" };
                if (commitRange?.source === "git" && (!commitRange.savedPaths || commitRange.savedPaths.includes(path))) {
                  return { state: "saved", head: commitRange.head, base: commitRange.base };
                }
                return undefined;
              })(),
            })),
            initialPath: firstPath,
            initialMode: "all" as const,
          },
    };

    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("instafy:open-git-review", {
          detail: reviewDetail,
        }),
      );
    }
  }, [changeTypeByPath, commitRange, pendingEntries, pendingPaths, recordedRetry, savedLater, savedRange, statsByPath, unsavedReason]);

  const toggleFileCard = useCallback((path: string) => {
    setExpandedDiffByPath((prev) => ({ ...prev, [path]: !prev[path] }));
  }, []);

  const handleUndo = useCallback(
    async (pathsOverride?: string[]) => {
      if (!projectWriteEnabled) {
        showStatus(
          projectAccess?.projectCapabilitiesResolved === false
            ? "Checking your access to this space. Try again in a moment."
            : "This space is read-only. Ask an admin for edit access.",
          "warning",
          3500,
        );
        return;
      }
      const targetPaths = pathsOverride ?? pendingPaths;
      if (!projectId) {
        showStatus("Select a space before undoing changes.", "error", 4000);
        return;
      }
      if (!runtimeReady) {
        showStatus("This space's machine isn't ready yet.", "error", 4000);
        return;
      }
      if (gitSupported === false) {
        showStatus("This space is not using version tracking yet.", "error", 5000);
        return;
      }
      if (targetPaths.length === 0 || undoing) {
        return;
      }

      const confirmUndo =
        typeof window === "undefined"
          ? false
          : window.confirm(
              `Undo changes for ${targetPaths.length} file${targetPaths.length === 1 ? "" : "s"}? This cannot be undone.`,
            );
      if (!confirmUndo) {
        return;
      }

      setUndoing(true);
      try {
        const result = await revertWorkspaceGitPathsFromController({
          projectId,
          runtimeId: effectiveRuntimeId ?? null,
          paths: targetPaths,
        });

        if (!result?.ok) {
          const detail =
            typeof result?.error === "string" && result.error.trim().length > 0 ? result.error.trim() : null;
          if (result?.errorInfo?.code === "write_unconfirmed") {
            showStatus(result.errorInfo.message, "warning", 6500);
          } else {
            showStatus(detail ? `Undo failed. ${detail}` : "Undo failed.", "error", 6500);
          }
          return;
        }

        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId } }));
        }

        const removedFromResult = new Set(
          Array.isArray(result.removed) ? result.removed.map((path) => normalizeWorkspacePath(path)) : [],
        );
        setUndoStatusByPath((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const path of targetPaths) {
            const status: ChatFileUndoStatus = removedFromResult.has(path) ? "removed" : "reverted";
            if (next[path] !== status) {
              next[path] = status;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        showStatus("Undid changes.", "success", 4000);
        setDiffRefreshNonce((value) => value + 1);
      } finally {
        setUndoing(false);
      }
    },
    [
      effectiveRuntimeId,
      gitSupported,
      pendingPaths,
      projectAccess?.projectCapabilitiesResolved,
      projectWriteEnabled,
      projectId,
      runtimeReady,
      showStatus,
      undoing,
    ],
  );

  // Conversational undo (#165): ask the agent to undo this message's change
  // rather than silently reverting files. ChatPanel listens, fills the
  // composer, and sends, so the request lands in the thread like any user turn.
  const handleUndoRequest = useCallback(() => {
    if (!messageId || undoRequestPending || typeof window === "undefined") {
      return;
    }
    setUndoRequestPending(true);
    const detail: MessageUndoRequestDetail = {
      messageId,
      messageTimestamp: messageTimestamp ?? null,
      // A refused send (busy gate, missing credentials, no credits) shows its
      // own status message; end the double-click cooldown right away so the
      // chip is clickable again instead of looking like the request landed.
      onSettled: (submitted) => {
        if (!submitted) {
          setUndoRequestPending(false);
        }
      },
    };
    window.dispatchEvent(new CustomEvent(REQUEST_MESSAGE_UNDO_EVENT, { detail }));
  }, [messageId, messageTimestamp, undoRequestPending]);

  useEffect(() => {
    if (!undoRequestPending || typeof window === "undefined") {
      return;
    }
    const timer = window.setTimeout(() => setUndoRequestPending(false), UNDO_REQUEST_COOLDOWN_MS);
    return () => window.clearTimeout(timer);
  }, [undoRequestPending]);

  // One saved revert undoes the whole version; files it left alone (never
  // saved) are not something a second revert can reach.
  const canRevertChange = Boolean(projectId && projectWriteEnabled && revertRange && !shownRevertedByVersion);

  // A change a Stop left unsaved (the turn's save never ran) has no version
  // to revert. Its Undo puts the files back in the folder the turn ran in,
  // as the saved version has them: no message, no turn of Octo's, so no
  // credit and no message of the day's. Only while each file still holds
  // what the turn left, as its report recorded it (`folderUndo`), which the
  // folder's origin checks as it puts them back. What it undoes is kept
  // under Unsaved work, as a saved change's Undo keeps the version it undid.
  // The files the space's history leaves out (tmp, dependencies) stay as
  // they are, as that Undo leaves them. A failed save keeps the Undo that
  // asks the agent: its files are no turn's report.
  const unsavedRevertEntries = useMemo(
    () =>
      pendingEntries.filter(
        ({ workspacePath }) => isFolderRevertablePath(workspacePath) && !isExcludedFromSpaceHistoryPath(workspacePath),
      ),
    [pendingEntries],
  );
  const unsavedUndo = Boolean(
    projectId &&
      projectWriteEnabled &&
      savesAreVersions &&
      unsavedReason === "stopped_before_save" &&
      !revertRange &&
      !shownRevertedInFolder &&
      unsavedRevertEntries.length > 0 &&
      unsavedRevertEntries.every(({ file }) => file.folderUndo),
  );
  // That folder's origin: a Desktop space's folder, or the machine that ran
  // the turn (`undoFolderRuntimeId`; the origin checks the files either way).
  const turnRuntimeId = unsavedRevertEntries.find(({ file }) => file.folderUndo?.runtimeId)?.file.folderUndo?.runtimeId ?? null;
  const folderRuntimeId = undoFolderRuntimeId(runtimeStatuses, { runtimeId: turnRuntimeId }, effectiveRuntimeId);
  const folderOriginId =
    versioning.mode === "desktop" ? versioning.originId : runtimeFolderOriginId(runtimeStatuses, folderRuntimeId);
  const canUndo = canRevertChange || unsavedUndo;

  // The canonical range's head is the version this turn's save published.
  // Its own change (against its first parent) is what the revert undoes, and
  // it can hold more than this card's files: a save that publishes work an
  // earlier turn could not publish carries that work too. So the dialog
  // first lists the files that version touched, and offers Revert only when
  // every one of them is this turn's own: on the card, or among the files
  // the turn's save selected without listing them.
  const checkRevertScope = useCallback(async () => {
    const request = revertScopeRequestRef.current + 1;
    revertScopeRequestRef.current = request;
    if (!projectId || !revertRange) {
      setRevertScope({ status: "failed" });
      return;
    }
    setRevertScope({ status: "checking" });
    const reviewHead = () =>
      fetchWorkspaceGitHistoryReviewFromController({
        projectId,
        commit: revertRange.head,
        originId: versioning.originId,
        routing: "default",
      });
    let review = await reviewHead();
    if (revertScopeRequestRef.current !== request) {
      return;
    }
    // A gateway whose copy of the space is cold fetches first and asks for a
    // moment (503 fetch_pending); one whose copy was damaged makes it again
    // (503 mirror_reset). This check is the first request to meet either,
    // so it waits that moment and asks once more. A full disk (503
    // disk_full) is not asked again.
    const retryDelay = autoRetryDelayMs(review?.errorInfo);
    if (retryDelay !== null) {
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
      if (revertScopeRequestRef.current !== request) {
        return;
      }
      review = await reviewHead();
      if (revertScopeRequestRef.current !== request) {
        return;
      }
    }
    if (!review || !review.supported || review.busy || review.error) {
      setRevertScope({ status: "failed", code: review?.errorInfo?.code ?? null });
      return;
    }
    const cardPaths = new Set(uniquePaths);
    const savedPaths = new Set((revertRange.savedPaths ?? []).map(normalizeWorkspacePath));
    const turnPaths = new Set([...uniquePaths, ...savedPaths]);
    const paths = Array.from(
      new Set(review.entries.map((entry) => normalizeWorkspacePath(entry.path)).filter((path) => path.length > 0)),
    );
    // A turn's own save always changes files. A version that lists none is
    // a merge whose combined review is empty (a Desktop origin's review of a
    // clean merge), and a revert of it would need a base the card cannot
    // bound to this turn: ask the agent instead.
    if (paths.length === 0) {
      setRevertScope({ status: "combined" });
      return;
    }
    const otherPaths = paths.filter((path) => !turnPaths.has(path));
    if (otherPaths.length > 0) {
      setRevertScope({ status: "other_work", otherPaths });
      return;
    }
    // The runtime records a moved file as two changes (old path deleted, new
    // path created), but the origin's review detects the rename and lists
    // only the new path. The revert brings the old path back too: a deleted
    // card file the turn's own save selected, and that the review left out,
    // is that rename's source.
    const reviewPaths = new Set(paths);
    const listsRename = review.entries.some((entry) => entry.code.trim().toUpperCase().startsWith("R"));
    const renameSources = listsRename
      ? uniquePaths.filter(
          (path) => changeTypeByPath[path] === "deleted" && savedPaths.has(path) && !reviewPaths.has(path),
        )
      : [];
    setRevertScope({
      status: "ready",
      paths,
      unlistedPaths: paths.filter((path) => !cardPaths.has(path)),
      renameSources,
    });
  }, [changeTypeByPath, projectId, revertRange, uniquePaths, versioning.originId]);

  // Undo of a change a Stop left unsaved puts nothing back where that would
  // also take back work that is not the turn's: a later turn of the chat
  // changed one of the files, or the turn found one already changed (the
  // person's own edit, an earlier turn's unsaved work). The folder's origin
  // checks the rest as it puts the files back: each must still hold what the
  // turn left.
  const unsavedRevertBlocker = useCallback((): ChatChangeRevertScope | null => {
    const changedLater =
      messageId && laterChanges
        ? unsavedRevertEntries
            .map(({ workspacePath }) => workspacePath)
            .filter((path) => laterChanges(messageId, [path]))
        : [];
    if (changedLater.length > 0) {
      return { status: "changed_later", paths: changedLater };
    }
    const changedBefore = unsavedRevertEntries
      .filter(({ file }) => file.folderUndo?.changedBefore)
      .map(({ workspacePath }) => workspacePath);
    if (changedBefore.length > 0) {
      return { status: "changed_before", paths: changedBefore };
    }
    if (!projectId || !folderOriginId) {
      return { status: "machine_off" };
    }
    return null;
  }, [folderOriginId, laterChanges, messageId, projectId, unsavedRevertEntries]);

  const checkUnsavedRevertScope = useCallback(() => {
    revertScopeRequestRef.current += 1;
    setRevertScope(
      unsavedRevertBlocker() ?? {
        status: "ready",
        paths: unsavedRevertEntries.map(({ workspacePath }) => workspacePath),
        unlistedPaths: [],
        renameSources: [],
      },
    );
  }, [unsavedRevertBlocker, unsavedRevertEntries]);

  // Waits for the running revert with the dialog busy and the chip
  // "Reverting…", but only for REVERT_WAIT_TIMEOUT_MS. Then the card stops
  // waiting: it says the revert may still finish and frees the chip. The
  // request is never cancelled, and its answer is shown whenever it comes.
  const waitForRevert = useCallback(
    async (running: Promise<void>) => {
      setRevertingChange(true);
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const stoppedWaiting = new Promise<"timeout">((resolve) => {
        waitTimer = setTimeout(() => resolve("timeout"), REVERT_WAIT_TIMEOUT_MS);
      });
      const answered = () => "answered" as const;
      const first = await Promise.race([running.then(answered, answered), stoppedWaiting]);
      clearTimeout(waitTimer);
      setRevertingChange(false);
      setRevertConfirmOpen(false);
      setReturnFocusAfterRevert(true);
      if (first === "timeout") {
        showStatus(REVERT_STILL_RUNNING_MESSAGE, "warning", 9000);
      }
    },
    [showStatus],
  );

  const openRevertDialog = useCallback(() => {
    // The chip stays focusable while a revert runs, but opens nothing.
    if (revertingChange) {
      return;
    }
    const running = runningRevertRef.current;
    setRevertWaitingAgain(running !== null);
    setRevertConfirmOpen(true);
    if (running) {
      // The card stopped waiting for this request, but it still runs: wait
      // for it again rather than check and offer a second revert.
      void waitForRevert(running);
      return;
    }
    if (unsavedUndo) checkUnsavedRevertScope();
    else void checkRevertScope();
  }, [checkRevertScope, checkUnsavedRevertScope, revertingChange, unsavedUndo, waitForRevert]);

  const closeRevertDialog = useCallback(() => {
    revertScopeRequestRef.current += 1;
    setRevertConfirmOpen(false);
  }, []);

  // Closing the dialog never cancels a revert that is already running: the
  // request keeps going, the chip says "Reverting…", and the result shows
  // as a toast when it settles. Focus goes back to the card.
  const dismissRevertDialog = useCallback(() => {
    closeRevertDialog();
    if (revertingChange) {
      setReturnFocusAfterRevert(true);
    }
  }, [closeRevertDialog, revertingChange]);

  const askAgentFromRevertDialog = useCallback(() => {
    closeRevertDialog();
    handleUndoRequest();
  }, [closeRevertDialog, handleUndoRequest]);

  // Try again is replaced by Revert (or by the agent offer) when the check
  // answers. Focus moves to Cancel first, so a second Enter can never land
  // on a Revert the user did not move to.
  const retryRevertScopeCheck = useCallback(() => {
    revertCancelRef.current?.focus();
    if (unsavedUndo) checkUnsavedRevertScope();
    else void checkRevertScope();
  }, [checkRevertScope, checkUnsavedRevertScope, unsavedUndo]);

  // What a revert answered: mark the files it undid and say so. Also runs
  // for an answer that arrives after the card stopped waiting for it.
  const applyRevertOutcome = useCallback(
    (
      result: RevertWorkspaceGitCommitResult | null,
      revertedVersionPaths: ReadonlySet<string>,
      retriedAfter: string | null,
    ) => {
      const outcome = describeChangeRevertOutcome(result, { retriedAfter });
      if (outcome.reverted) {
        const left = new Set(outcome.unrevertedPaths.map((path) => normalizeWorkspacePath(path)));
        // A version revert only undoes what that version touched. Files the
        // turn's save left out (Not saved) and folders that are never saved
        // stay as they are, and keep their state on the card.
        const targetPaths = pendingEntries
          .filter(
            ({ file, workspacePath }) =>
              revertedVersionPaths.has(workspacePath) &&
              !left.has(workspacePath) &&
              !file.notSaved &&
              !isExcludedFromSpaceHistoryPath(workspacePath),
          )
          .map(({ workspacePath }) => workspacePath);
        setRevertedByVersion(true);
        setUndoStatusByPath((prev) => {
          const next = { ...prev };
          for (const path of targetPaths) {
            // Reverting a run that created a file removes it again.
            next[path] = changeTypeByPath[path] === "created" ? "removed" : "reverted";
          }
          return next;
        });
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId } }));
        }
        // One line in the chat's history names the files it undid, for the
        // next turn and its routing, and for this row after a reload.
        if (projectId && messageId && targetPaths.length > 0) {
          void recordChangeUndone({ projectId, messageId, paths: targetPaths });
        }
      }
      const askAgent = outcome.offerAgentUndo && messageId ? handleUndoRequest : null;
      showStatus(
        outcome.message,
        outcome.intent,
        askAgent ? 9000 : outcome.intent === "success" || outcome.intent === "info" ? 4000 : 6500,
        askAgent ? { actionLabel: "Ask the agent to undo it", onAction: askAgent } : undefined,
      );
    },
    [changeTypeByPath, handleUndoRequest, messageId, pendingEntries, projectId, showStatus],
  );

  // A late answer is shown with the card as it is then, not as it was when
  // the request started.
  const applyRevertOutcomeRef = useRef(applyRevertOutcome);
  useEffect(() => {
    applyRevertOutcomeRef.current = applyRevertOutcome;
  }, [applyRevertOutcome]);

  // What Undo of a change a Stop left unsaved answered: mark the files it put
  // back, and say so. Also runs for an answer that arrives after the card
  // stopped waiting for it.
  const applyUnsavedRevertOutcome = useCallback(
    (result: Awaited<ReturnType<typeof revertWorkspaceGitPathsFromController>>, targetPaths: readonly string[]) => {
      const outcome = describeUnsavedRevertOutcome(result);
      if (outcome.reverted) {
        const reverted = new Set((result?.reverted ?? []).map((path) => normalizeWorkspacePath(path)));
        const removed = new Set((result?.removed ?? []).map((path) => normalizeWorkspacePath(path)));
        const undone = targetPaths.filter((path) => reverted.has(path) || removed.has(path));
        setRevertedInFolder(true);
        setUndoStatusByPath((prev) => {
          const next = { ...prev };
          for (const path of undone) {
            next[path] = removed.has(path) ? "removed" : "reverted";
          }
          return next;
        });
        if (projectId && messageId && undone.length > 0) void recordChangeUndone({ projectId, messageId, paths: undone });
      }
      const askAgent = outcome.offerAgentUndo && messageId ? handleUndoRequest : null;
      showStatus(
        outcome.message,
        outcome.intent,
        askAgent ? 9000 : outcome.intent === "success" ? 4000 : 6500,
        askAgent ? { actionLabel: "Ask the agent to undo it", onAction: askAgent } : undefined,
      );
    },
    [handleUndoRequest, messageId, projectId, showStatus],
  );

  const applyUnsavedRevertOutcomeRef = useRef(applyUnsavedRevertOutcome);
  useEffect(() => {
    applyUnsavedRevertOutcomeRef.current = applyUnsavedRevertOutcome;
  }, [applyUnsavedRevertOutcome]);

  // Undo of a change a Stop left unsaved: the files go back in the folder as
  // the saved version has them (`/git/revert` on the folder's own origin),
  // with what the turn left in each (`expected`): the origin puts nothing
  // back unless every file still holds it, and keeps what it undoes on a
  // recovery ref. What the chat shows is checked again first, as it may have
  // changed while the dialog was open. Like "Revert this change", the dialog
  // stays busy while it runs, and the answer is shown when it settles.
  const handleRevertUnsaved = useCallback(async () => {
    if (revertingChange || runningRevertRef.current || revertScope?.status !== "ready") {
      return;
    }
    if (!unsavedUndo || !projectId || !folderOriginId) {
      closeRevertDialog();
      setReturnFocusAfterRevert(true);
      return;
    }
    const blocker = unsavedRevertBlocker();
    if (blocker) {
      setRevertScope(blocker);
      return;
    }
    const targetPaths = revertScope.paths;
    const expected: Record<string, string | null> = {};
    for (const { file, workspacePath } of unsavedRevertEntries) {
      if (targetPaths.includes(workspacePath) && file.folderUndo) {
        expected[workspacePath] = file.folderUndo.leftAs;
      }
    }
    const answer = revertWorkspaceGitPathsFromController({
      projectId,
      paths: targetPaths,
      runtimeId: folderRuntimeId,
      originId: folderOriginId,
      routing: "default",
      // A turn's save holds the space's lease for a moment: retry once.
      leaseConflictRetryDelayMs: WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS,
      keep: true,
      expected,
    }).catch(() => null);
    const running = answer.then((result) => {
      runningRevertRef.current = null;
      applyUnsavedRevertOutcomeRef.current(result, targetPaths);
    });
    runningRevertRef.current = running;
    setRevertWaitingAgain(false);
    await waitForRevert(running);
  }, [
    closeRevertDialog,
    folderOriginId,
    folderRuntimeId,
    projectId,
    revertScope,
    revertingChange,
    unsavedRevertBlocker,
    unsavedRevertEntries,
    unsavedUndo,
    waitForRevert,
  ]);

  // Undo of a saved change saves a version that undoes it, but the machine's
  // folder, which serves the page the person sees, still holds the change
  // until its next turn. So the folder follows that version at once, as a
  // refresh does (`/git/revert` with `saved` on the folder's own origin): it
  // keeps every local edit, moves only when nothing is in the way, and its
  // machine then sends the page's reload to every view open on it and
  // pictures it again. That folder is on the machine the change was saved
  // from (`undoFolderRuntimeId`), as for the Undo of a change no save took. A
  // Desktop folder whose own origin saved the version holds it already. One
  // that can't be reached follows before its next turn.
  const savedFolderRuntimeId = undoFolderRuntimeId(runtimeStatuses, { originId: revertRange?.originId }, effectiveRuntimeId);
  const savedFolderOriginId =
    versioning.mode === "desktop" ? null : runtimeFolderOriginId(runtimeStatuses, savedFolderRuntimeId);
  const followSavedRevertInFolder = useCallback(
    (saved: string | null | undefined) => {
      if (!projectId || !saved || !savedFolderRuntimeId || !savedFolderOriginId || savedFolderOriginId === versioning.originId) {
        return;
      }
      void followSavedRevision({ projectId, runtimeId: savedFolderRuntimeId, originId: savedFolderOriginId, saved });
    },
    [projectId, savedFolderOriginId, savedFolderRuntimeId, versioning.originId],
  );

  // "Revert this change": a new version that undoes the saved version the
  // dialog checked (`{commit: head}`, no base, so the origin reverts exactly
  // that commit's own change), on the origin the versioning probe described.
  // The dialog stays open and busy while the request runs, so focus stays on
  // a control that is there; the user can close it at any time without
  // cancelling the request. The answer is shown when the request settles,
  // also after the card stopped waiting for it (see waitForRevert).
  const handleRevertChange = useCallback(async () => {
    if (revertingChange || runningRevertRef.current || revertScope?.status !== "ready") {
      return;
    }
    if (!canRevertChange || !projectId || !revertRange) {
      // The change stopped being revertable here while the dialog was open
      // (the space's mode or write access changed): close it rather than
      // leave a Revert that does nothing.
      closeRevertDialog();
      setReturnFocusAfterRevert(true);
      return;
    }
    const revertedVersionPaths = new Set([...revertScope.paths, ...revertScope.renameSources]);
    const revert = () =>
      revertWorkspaceGitCommitFromController({
        projectId,
        commit: revertRange.head,
        originId: versioning.originId,
        routing: "default",
        // An agent checkpoint holds the project lease briefly: retry once.
        leaseConflictRetryDelayMs: WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS,
      });
    const answer = (async () => {
      try {
        let result = await revert();
        let retriedAfter: string | null = null;
        // A gateway still fetching the space's history, out of write slots
        // or making its copy again asks for a moment, and the card asks once
        // more after that delay (never for a full disk). The first revert
        // may have landed even so (its push's answer was lost); a retry is
        // still safe, because a revert main already holds writes nothing.
        const retryDelay = revertRetryDelayMs(result);
        if (retryDelay !== null) {
          retriedAfter = revertAnswerCode(result);
          await new Promise((resolve) => setTimeout(resolve, retryDelay));
          result = await revert();
        }
        return { result, retriedAfter };
      } catch {
        return { result: null, retriedAfter: null };
      }
    })();
    const running = answer.then(({ result, retriedAfter }) => {
      runningRevertRef.current = null;
      applyRevertOutcomeRef.current(result, revertedVersionPaths, retriedAfter);
      // Then the page the machine serves follows the new saved version. The
      // card and the chat's history already say the change is undone; this
      // never holds them back.
      if (result?.ok) followSavedRevertInFolder(result.rev);
    });
    runningRevertRef.current = running;
    setRevertWaitingAgain(false);
    await waitForRevert(running);
  }, [
    canRevertChange,
    closeRevertDialog,
    followSavedRevertInFolder,
    projectId,
    revertRange,
    revertScope,
    revertingChange,
    versioning.originId,
    waitForRevert,
  ]);

  // The dialog belongs to "Revert this change". When the change stops being
  // revertable while it is open (a re-probe answers that the space keeps
  // versions the old way, or write access is re-resolving), the chip behind
  // it is gone: close the dialog and return focus to the card.
  useEffect(() => {
    if (revertConfirmOpen && !canUndo && !revertingChange) {
      closeRevertDialog();
      setReturnFocusAfterRevert(true);
    }
  }, [canUndo, closeRevertDialog, revertConfirmOpen, revertingChange]);

  // After a revert the dialog's own button is gone and the Revert chip may be
  // too (every file reverted). Focus lands on the chip when it is still
  // there, else on the summary toggle, else on the first file chip.
  useLayoutEffect(() => {
    if (!returnFocusAfterRevert || revertConfirmOpen) {
      return;
    }
    setReturnFocusAfterRevert(false);
    if (typeof document === "undefined") {
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) {
      return;
    }
    const chip = revertChipRef.current;
    const target =
      chip?.isConnected && !chip.disabled
        ? chip
        : summaryToggleRef.current?.isConnected
          ? summaryToggleRef.current
          : cardRef.current?.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-file-chip"]');
    target?.focus();
  }, [returnFocusAfterRevert, revertConfirmOpen]);

  // While the dialog is open its action button is swapped as the check
  // answers. Focus never stays on the page body behind the dialog: it goes
  // to Cancel, the safe choice.
  useLayoutEffect(() => {
    if (!revertConfirmOpen || typeof document === "undefined") {
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) {
      return;
    }
    revertCancelRef.current?.focus();
  }, [revertConfirmOpen, revertScope?.status]);

  const revertScopeMessage = (() => {
    if (revertingChange) {
      return revertWaitingAgain ? REVERT_WAITING_AGAIN_MESSAGE : REVERT_RUNNING_MESSAGE;
    }
    switch (revertScope?.status) {
      case "ready":
        return unsavedUndo ? UNSAVED_REVERT_CONFIRM_MESSAGE : describeRevertConfirm(revertScope.unlistedPaths);
      case "other_work":
        return describeRevertOtherWork(revertScope.otherPaths, Boolean(messageId));
      case "combined":
        return describeRevertCombined(Boolean(messageId));
      case "changed_later":
        return describeUnsavedRevertOtherWork("later", revertScope.paths, Boolean(messageId));
      case "changed_before":
        return describeUnsavedRevertOtherWork("before", revertScope.paths, Boolean(messageId));
      case "machine_off":
        return UNSAVED_REVERT_MACHINE_OFF_MESSAGE;
      case "failed":
        return revertCheckFailedCopy(revertScope.code);
      default:
        return REVERT_CHECKING_MESSAGE;
    }
  })();

  const conversationalUndoChip = messageId ? (
    <button
      type="button"
      className={actionUndoChipClass}
      onClick={handleUndoRequest}
      disabled={undoRequestPending}
      title="Ask the agent to undo this change"
      data-testid="chat-file-change-undo"
    >
      <Undo className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
      <span>{undoRequestPending ? "Undo…" : "Undo"}</span>
    </button>
  ) : null;

  // The chat's history is still coming in, and a card in it may name these
  // files' page or site: the row waits for it rather than read one way, then
  // another.
  // A page's row keeps its place meanwhile, without words (below). A row
  // whose files were undone reads "Undone" (or how many were) whatever the
  // cards say, so it shows at once, with the rows beside it.
  if (chatSiteOrPending === undefined && !pageWordsPending && revertedCount === 0) {
    return null;
  }

  return (
    <div ref={cardRef} className="mt-2 text-sm" data-testid="chat-file-change-summary">
      {/* Keep the actions together when the files fill a narrow row. */}
      <div className="flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-1.5">
          {showSummaryToggle ? (
            <button
              ref={summaryToggleRef}
              type="button"
              className={summaryToggleClass}
              onClick={review ? toggleReviewDetails : () => {
                railToggledByPerson.current = true;
                setRailExpanded((value) => !value);
              }}
              aria-expanded={filesExpanded}
              aria-controls={`${cardIdBase}-files`}
              title={filesExpanded ? "Hide files" : "Show files"}
              data-testid="chat-file-change-toggle-files"
              aria-busy={wordsPending || undefined}
            >
              {wordsPending ? (
                <>
                  <span className="sr-only">Loading…</span>
                  {likelyLabel ? (
                    // As wide as the words will be: the pulse lies over them,
                    // drawn unseen (and read by no one) until they come.
                    <span
                      className="relative truncate before:invisible before:content-[attr(data-words)]"
                      data-words={likelyLabel}
                      aria-hidden="true"
                      data-testid="chat-file-change-pending-words"
                    >
                      <span className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 animate-pulse rounded-full bg-slate-200 dark:bg-white/[0.10]" />
                    </span>
                  ) : (
                    <span
                      className="h-2 w-28 shrink-0 animate-pulse rounded-full bg-slate-200 dark:bg-white/[0.10]"
                      aria-hidden="true"
                    />
                  )}
                </>
              ) : (
                <span className="truncate">{review && pageOfTheFiles && !chatSite?.pageTitles.has(pageOfTheFiles)
                  ? review.scope.group.label : compactSummaryLabel}</span>
              )}
              {siteSummary ? null : totals && (pendingCount > 1 || !railExpanded) ? (
                <LineDelta added={totals.added} removed={totals.removed} />
              ) : !railExpanded && statsLoading ? (
                <span
                  className="h-2 w-5 shrink-0 animate-pulse rounded-full bg-slate-200 dark:bg-white/[0.10]"
                  aria-hidden="true"
                />
              ) : null}
              <NavArrowRight
                className={`-ml-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform dark:text-slate-500 ${
                  filesExpanded ? "rotate-180" : ""
                }`}
                aria-hidden="true"
              />
            </button>
          ) : null}

          <span id={`${cardIdBase}-files`} className="contents">
          {visibleChipEntries.map(({ file, workspacePath }, index) => {
            const stat = statsByPath[workspacePath];
            const isReverted = Boolean(shownUndoStatusByPath[workspacePath]);
            const cardOpen = Boolean(expandedDiffByPath[workspacePath]);
            const isDeleted = file.changeType === "deleted";
            const chipLabel = middleTruncateLabel(chipLabels.get(workspacePath) ?? workspacePath);
            // A saved model always opens directly in its viewer.
            const format = modelFormat(workspacePath);
            if (
              format && projectId && revertRange && !isReverted && !isDeleted && !file.notSaved &&
              (!unsavedReason || savedLater) && isArtifactPath(workspacePath) &&
              !isExcludedFromSpaceHistoryPath(workspacePath) &&
              (!revertRange.savedPaths || revertRange.savedPaths.includes(workspacePath))
            ) {
              return (
                <ChatModelReference
                  key={workspacePath}
                  format={format}
                  path={workspacePath}
                  changeChip={{ label: compactArtifact ? middleTruncateLabel(compactArtifact.label) : chipLabel, className: chipFileClass, testId: "chat-file-change-file-chip" }}
                  onOpen={() => handleNavigate(workspacePath)}
                />
              );
            }
            if (compactArtifact) {
              return <button type="button" key={workspacePath} className={chipFileClass}
                aria-label={`Open ${compactArtifact.label}`} title={workspacePath}
                data-testid="chat-file-change-file-chip" onClick={() => handleNavigate(workspacePath)}>
                <Page className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 max-w-56 truncate">{middleTruncateLabel(compactArtifact.label)}</span>
              </button>;
            }
            const notSavedReason =
              file.notSaved && !isReverted ? describeFileNotSaved(file.notSaved, unsavedWorkPlacement) : null;
            const notSavedNoteOpen = Boolean(openNotSavedNotes[workspacePath]);
            const fileChipClass = cardOpen
              ? isReverted
                ? chipFileRevertedActiveClass
                : chipFileActiveClass
              : isReverted
                ? chipFileRevertedClass
                : chipFileClass;
            const fileChip = (
              <button
                type="button"
                // In a group with its save state the chip may shrink, so its
                // label truncates instead of pushing the state to a new line.
                className={notSavedReason ? `${fileChipClass} min-w-0` : fileChipClass}
                onClick={() => toggleFileCard(workspacePath)}
                title={isReverted ? `${workspacePath} (reverted)` : workspacePath}
                aria-expanded={cardOpen}
                aria-controls={`${cardIdBase}-${index}`}
                aria-describedby={`${cardIdBase}-path-${index}`}
                data-testid="chat-file-change-file-chip"
              >
                {isReverted ? <Undo className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" /> : null}
                <span className={`min-w-0 max-w-56 truncate ${isDeleted ? "line-through" : ""}`}>
                  {chipLabel}
                </span>
                {isReverted ? <span className="sr-only">(reverted)</span> : null}
                {!isReverted && stat?.kind === "ready" ? (
                  <LineDelta added={stat.added} removed={stat.removed} />
                ) : !isReverted && stat?.kind === "loading" ? (
                  <span
                    className="h-2 w-5 shrink-0 animate-pulse rounded-full bg-slate-200 dark:bg-white/[0.10]"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
            if (!notSavedReason) {
              return <Fragment key={workspacePath}>{fileChip}</Fragment>;
            }
            // This file's own save state sits right after its chip, as glyph
            // and words; a tap opens the reason under the row. The two wrap
            // as one unit, so on a narrow rail the state never starts the
            // next line, where it would read as the next file's.
            return (
              <span key={workspacePath} className="inline-flex min-w-0 max-w-full items-center gap-x-1.5">
                {fileChip}
                <button
                  type="button"
                  className={unsavedStateClass}
                  onClick={() =>
                    setOpenNotSavedNotes((prev) => ({ ...prev, [workspacePath]: !prev[workspacePath] }))
                  }
                  aria-expanded={notSavedNoteOpen}
                  aria-controls={`${cardIdBase}-not-saved-${index}`}
                  title={notSavedReason}
                  data-testid="chat-file-change-not-saved-chip"
                >
                  <WarningTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>Not saved</span>
                  <span className="sr-only">{`: ${chipLabel}`}</span>
                </button>
              </span>
            );
          })}
          </span>
          {/* The chip shows the name; its description gives the full path. A
              description, not a label, so the line counts and "(reverted)"
              stay in the chip's name. */}
          {visibleChipEntries.map(({ workspacePath }, index) => (
            <span key={workspacePath} id={`${cardIdBase}-path-${index}`} hidden>
              {workspacePath}
            </span>
          ))}

        {unsavedNote ? (
          <button
            type="button"
            className={unsavedStateClass}
            onClick={() => setUnsavedNoteOpen((open) => !open)}
            aria-expanded={unsavedNoteOpen}
            aria-controls={unsavedNoteId}
            title={unsavedNote}
            data-testid="chat-file-change-unsaved"
          >
            <WarningTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{savedLater ? STOPPED_CHANGE_SAVED_LATER_LABEL : saveFailed ? "Not saved this turn" : "Not saved"}</span>
          </button>
        ) : null}

        {pendingCount > 0 ? (
          <div className={`flex max-w-full flex-wrap items-center gap-1.5 ${review ? "max-sm:gap-0.5 max-sm:[&>button]:px-1" : ""}`}>
            {viewablePage ? (
              <button
                type="button"
                className={actionChipClass}
                onClick={() => handleNavigate(viewablePage)}
                data-testid="chat-file-change-view-page"
              >
                <AppWindow className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                <span>View page</span>
              </button>
            ) : null}
            {review ? <CompareVersions key={review.key + recoveryVersion} review={review} cardRef={cardRef} className={actionChipClass}
              technical={handleReview} openCurrent={() => handleNavigate(review.scope.group.primaryPath)} /> : <button
              type="button"
              className={actionChipClass}
              onClick={handleReview}
              aria-describedby={unsavedNote ? unsavedNoteId : undefined}
              data-testid="chat-file-change-review"
            >
              <Eye className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
              <span>View changes</span>
            </button>}
            {extraFiles > 0 && !siteSummary && (
              <button type="button" className={actionChipClass} onClick={toggleReviewDetails}
                aria-expanded={showingDetails} aria-controls={`${cardIdBase}-files`}>
                {showingDetails ? "Hide files" : `+ ${formatFileCount(extraFiles)}`}
              </button>
            )}
            {projectWriteEnabled && !saving && savesAreVersions ? (
              // One Undo. Where the change's saved version can be undone, it
              // saves a new version that does; where no save took the change,
              // it puts the files back in the folder: either with no turn of
              // Octo's. Otherwise it asks Octo to undo the change.
              canUndo ? (
                <button
                  ref={revertChipRef}
                  type="button"
                  // Not `disabled` while a revert runs: focus can rest here
                  // after the dialog is closed, and a press opens nothing.
                  className={revertingChange ? `${actionUndoChipClass} opacity-45` : actionUndoChipClass}
                  onClick={openRevertDialog}
                  aria-disabled={revertingChange || undefined}
                  aria-busy={revertingChange || undefined}
                  title={unsavedUndo ? "Put the files back as they were before this turn" : "Save a new version that undoes this change"}
                  data-testid="chat-file-change-revert"
                >
                  <Undo className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                  <span>{revertingChange ? "Undoing…" : "Undo"}</span>
                </button>
              ) : (
                conversationalUndoChip
              )
            ) : projectWriteEnabled && !saving ? (
              messageId ? (
                conversationalUndoChip
              ) : (
                // Legacy fallback for surfaces that render changes without a
                // message identity: reverting files is all "undo" can mean here.
                <button
                  type="button"
                  className={actionUndoChipClass}
                  onClick={() => handleUndo()}
                  disabled={!runtimeReady || undoing || gitSupported === false}
                  data-testid="chat-file-change-undo"
                >
                  <Undo className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                  <span>{undoing ? "Undo…" : "Undo"}</span>
                </button>
              )
            ) : null}
            {review && <ArtifactReviewMenu key={review.key} review={review} total={totalCount} expanded={showingDetails}
              toggle={totalCount > 1 || !modelFormat(review.scope.group.primaryPath) ? toggleReviewDetails : undefined}
              technical={handleReview} />}
          </div>
        ) : null}
      </div>

      {canRetrySave ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-600 dark:text-slate-300">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {saveTarget ? `Save from ${saveComputer}.` : `Reconnect ${saveComputer} to retry saving.`}
          </span>
          {saveTarget ? (
            <Button
              variant="secondary" size="sm" isPending={saving}
              onPress={() => setConfirmSave(saveTarget)}
              data-testid="chat-file-change-retry-save"
            >
              Retry save
            </Button>
          ) : null}
          <StudioConfirmDialog
            isOpen={Boolean(saveTarget && confirmSave === saveTarget)}
            title="Save the current files?"
            body={`This saves the listed files from ${saveComputer}, including any edits made since this turn.${savePaths.length < pendingCount ? " Files excluded from History will stay out of this version." : ""}`}
            cancelLabel="Cancel"
            confirmLabel="Save version"
            onCancel={() => setConfirmSave(null)}
            onConfirm={() => void retrySave()}
            testId="chat-file-change-retry-save-dialog"
          >
            <ul className="max-h-40 overflow-auto font-mono text-xs [overflow-wrap:anywhere]">
              {savePaths.map((path) => <li key={path}>{path}</li>)}
            </ul>
          </StudioConfirmDialog>
        </div>
      ) : eligible && saveOwner && !saveOwner.isViewer ? (
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
          {saveOwner.name || "The sender"} can retry saving from the original computer.
        </p>
      ) : savedRange || recordedRetry ? (
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300" role="status">
          Saved as a new version.
          {savePaths.length < pendingCount ? " Files excluded from History weren’t saved." : ""}
          {savedRange && !savedRetry?.recorded && !recordedRetry
            ? " Chat couldn’t record this save. Check History for the saved version." : ""}
        </p>
      ) : null}

      {/* Hover shows the reason as a title; a tap or Enter on Not saved shows it
          here for touch and keyboard users. Screen readers always get it, via
          described-by on View changes. */}
      {unsavedNote ? (
        <p
          id={unsavedNoteId}
          className={unsavedNoteOpen ? "mt-1 text-xs text-slate-600 dark:text-slate-300" : "sr-only"}
          data-testid="chat-file-change-unsaved-note"
        >
          {unsavedNote}
        </p>
      ) : null}

      {visibleChipEntries.map(({ file, workspacePath }, index) => {
        if (!file.notSaved || shownUndoStatusByPath[workspacePath]) {
          return null;
        }
        return (
          <p
            key={workspacePath}
            id={`${cardIdBase}-not-saved-${index}`}
            className={
              openNotSavedNotes[workspacePath] ? "mt-1 text-xs text-slate-600 dark:text-slate-300" : "sr-only"
            }
            data-testid="chat-file-change-not-saved-note"
          >
            <span className="font-mono">{chipLabels.get(workspacePath) ?? workspacePath}</span>
            {`: ${describeFileNotSaved(file.notSaved, unsavedWorkPlacement)}`}
          </p>
        );
      })}

      {resolvedFiles.map(({ file, workspacePath }, index) => {
        if (!filesExpanded || !expandedDiffByPath[workspacePath]) {
          return null;
        }
        const meta = resolveChangeMeta(file.changeType);
        const fileNameStart = workspacePath.lastIndexOf("/") + 1;
        const stat = statsByPath[workspacePath];
        const primaryRange = file.lineRanges[0] ?? null;
        const openDiff = () => handleOpenDiff(workspacePath);
        const openFile = () => handleNavigate(workspacePath, primaryRange);
        const undoStatus = shownUndoStatusByPath[workspacePath] ?? null;
        const isReverted = Boolean(undoStatus);
        const previewMode = stat?.kind === "ready" ? stat.previewMode ?? "diff" : "diff";
        const canOpenExternalDiff =
          !isReverted && stat?.kind === "ready" && previewMode === "diff" && !stat.synthetic;

        const diffRows =
          stat?.kind === "ready"
            ? (() => {
                const { bodyDiff } = splitUnifiedDiffHeader(stat.diffPreview);
                const diffBody = bodyDiff.trim().length > 0 ? bodyDiff : stat.diffPreview;
                return parseUnifiedDiff(diffBody);
              })()
            : [];

        return (
          <div
            key={workspacePath}
            id={`${cardIdBase}-${index}`}
            className="mt-2 overflow-hidden rounded-xl border border-slate-200/70 bg-white/75 shadow-sm shadow-slate-900/5 dark:border-white/[0.08] dark:bg-white/[0.035] dark:shadow-none"
            data-testid="chat-file-change-row"
          >
            <div className="flex items-center justify-between gap-3 px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={[
                    "shrink-0 rounded-full border px-2 py-0.5 text-3xs font-medium",
                    meta.badgeClass,
                  ].join(" ")}
                  title={meta.label}
                  aria-label={meta.label}
                >
                  {meta.label}
                </span>
                <button
                  type="button"
                  className={[
                    "flex min-w-0 text-left font-mono text-xs text-slate-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:text-slate-300 dark:focus-visible:ring-primary-300/80",
                    isReverted ? "line-through text-slate-500 dark:text-slate-400" : "",
                  ].join(" ")}
                  title={`Open ${workspacePath}`}
                  onClick={() => openFile()}
                  aria-label={`Open ${workspacePath}`}
                  data-testid="chat-file-change-row-path"
                >
                  {/* The folder gives way first, so a long path keeps the file name visible. */}
                  {fileNameStart > 0 ? (
                    <span className="min-w-0 truncate">{workspacePath.slice(0, fileNameStart)}</span>
                  ) : null}
                  <span className="min-w-0 max-w-full flex-none truncate">{workspacePath.slice(fileNameStart)}</span>
                </button>
                {undoStatus ? (
                  <span
                    className={[
                      "shrink-0 rounded-full border px-2 py-0.5 text-3xs font-medium",
                      undoStatus === "removed"
                        ? "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200"
                        : "border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200",
                    ].join(" ")}
                    title={
                      shownRevertedByVersion
                        ? "Undone by a new saved version"
                        : shownRevertedInFolder
                          ? "Put back as it was before this turn"
                          : undoStatus === "removed"
                            ? "Removed from workspace"
                            : "Reverted to git HEAD"
                    }
                  >
                    {undoStatus === "removed" ? "Removed" : "Reverted"}
                  </span>
                ) : null}
              </div>
              {/* No +/− here: the file's chip directly above the card already carries the counts. */}
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  aria-label="Open diff view"
                  variant="ghost"
                  size="xs"
                  radius="full"
                  onPress={() => openDiff()}
                  isDisabled={!canOpenExternalDiff}
                >
                  <OpenNewWindow className="h-3 w-3 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                </IconButton>
                {!isReverted && projectWriteEnabled && !savesAreVersions ? (
                  <>
                    <span className="mx-0.5 h-3.5 w-px shrink-0 bg-slate-200 dark:bg-white/[0.08]" aria-hidden="true" />
                    {/* Direct file revert stays available from the file card,
                        where its scope (this file's workspace changes) is
                        unambiguous; the chip-row Undo is the conversational
                        affordance. */}
                    <IconButton
                      aria-label={`Revert file changes to ${workspacePath}`}
                      title={`Revert files: restore ${workspacePath}`}
                      variant="ghost"
                      size="xs"
                      radius="full"
                      className="group"
                      onPress={() => void handleUndo([workspacePath])}
                      isDisabled={!runtimeReady || undoing || gitSupported === false}
                    >
                      <Undo
                        className="h-3.5 w-3.5 text-slate-500 group-hover:text-rose-600 group-data-[hovered]:text-rose-600 dark:text-slate-400 dark:group-hover:text-rose-300 dark:group-data-[hovered]:text-rose-300"
                        aria-hidden="true"
                      />
                    </IconButton>
                  </>
                ) : null}
              </div>
            </div>
            {!isReverted ? (
              <div className="border-t border-slate-200/70 bg-slate-50/80 font-mono text-xs dark:border-white/[0.07] dark:bg-white/[0.02]">
                {stat?.kind === "ready" ? (
                  previewMode === "content" ? (
                    <div className="max-h-56 overflow-auto">
                      <div className="border-b border-slate-200/70 px-3 py-2 text-xxs font-medium uppercase tracking-[0.08em] text-slate-600 dark:border-white/[0.06] dark:text-slate-400">
                        Current file contents
                      </div>
                      <pre className="overflow-x-auto px-3 py-2 whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">
                        {stat.diffPreview.length > 0 ? stat.diffPreview : "No preview available."}
                      </pre>
                      {stat.truncated ? (
                        <div className="border-t border-slate-200/70 px-3 py-2 text-xs text-slate-600 dark:border-white/[0.06] dark:text-slate-400">
                          File preview truncated.
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <div className="max-h-56 overflow-auto">
                        {diffRows.length > 0 ? (
                          diffRows.map((row, rowIndex) => {
                            if (row.kind === "hunk") {
                              if (rowIndex === 0) {
                                return null;
                              }
                              return (
                                <div key={`${workspacePath}-diff-hunk-${rowIndex}`} className="px-3 py-1">
                                  <div className="h-px bg-slate-200/60 dark:bg-white/[0.06]" />
                                </div>
                              );
                            }
                            return (
                              <div
                                key={`${workspacePath}-diff-${rowIndex}`}
                                className={["px-3 py-0.5 whitespace-pre", getUnifiedDiffRowClass(row)].join(" ")}
                              >
                                {row.text.length === 0 ? "\u00A0" : row.text}
                              </div>
                            );
                          })
                        ) : (
                          <div className="px-3 py-2 text-xs text-slate-600 dark:text-slate-400">
                            No diff available.
                          </div>
                        )}
                        {stat.truncated ? (
                          <div className="px-3 py-1 text-xs text-slate-600 dark:text-slate-400">…</div>
                        ) : null}
                      </div>
                      {stat.truncated ? (
                        <div className="flex items-center justify-between gap-3 border-t border-slate-200/70 px-3 py-2 text-xs text-slate-600 dark:border-white/[0.06] dark:text-slate-300">
                          <span>Diff preview truncated.</span>
                          <button
                            type="button"
                            className="text-primary-600 hover:text-primary-700 dark:text-primary-200 dark:hover:text-primary-100"
                            onClick={() => openDiff()}
                          >
                            Open full diff
                          </button>
                        </div>
                      ) : null}
                    </>
                  )
                ) : (
                  <div className="px-3 py-2 text-xs text-slate-600 dark:text-slate-200/80">
                    {stat?.kind === "loading"
                      ? "Loading diff…"
                      : stat?.kind === "unsupported"
                        ? "Version tracking isn't available for this space."
                        : "Diff unavailable."}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}

      {revertConfirmOpen ? (
        <StudioDialogModal
          isOpen
          // Escape, a click outside and Close all work while a revert runs;
          // none of them cancels it (see dismissRevertDialog).
          isDismissable
          onOpenChange={(open) => {
            if (!open) {
              dismissRevertDialog();
            }
          }}
          dialogAriaLabelledBy={`${cardIdBase}-revert-title`}
          layout="editor"
          gutter="responsive"
        >
          <StudioDialogBody
            scrollable
            className="[overflow-wrap:anywhere]"
            data-testid="chat-file-change-revert-dialog"
            data-state={revertScope?.status ?? "checking"}
          >
            <h2 id={`${cardIdBase}-revert-title`} className="text-lg font-semibold">
              Undo this change?
            </h2>
            <p
              role="status"
              className="mt-2 text-sm text-slate-600 dark:text-slate-400"
              data-testid="chat-file-change-revert-scope"
            >
              {revertScopeMessage}
            </p>
            {review && revertScope?.status === "ready" && revertScope.paths.length > 1 && (
              <details className="mt-3 text-sm text-slate-700 dark:text-slate-300">
                <summary className="cursor-pointer font-medium">Undo affects {formatFileCount(revertScope.paths.length)}</summary>
                <ul className="mt-1 max-h-36 overflow-auto pl-4 font-mono text-xs leading-5 [overflow-wrap:anywhere]">
                  {revertScope.paths.map(path => <li key={path}>{path}</li>)}
                </ul>
              </details>
            )}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button ref={revertCancelRef} variant="outline" autoFocus onPress={dismissRevertDialog}>
                {/* Nothing is cancelled once the request is on its way. */}
                {revertingChange ? "Close" : "Cancel"}
              </Button>
              {/* Each action has its own key, so React never reuses one
                  button's node (and its focus) for another action. */}
              {revertScope?.status === "other_work" ||
              revertScope?.status === "combined" ||
              revertScope?.status === "changed_later" ||
              revertScope?.status === "changed_before" ||
              revertScope?.status === "machine_off" ? (
                messageId ? (
                  <Button
                    key="ask"
                    onPress={askAgentFromRevertDialog}
                    data-testid="chat-file-change-revert-ask-agent"
                  >
                    Ask the agent to undo it
                  </Button>
                ) : null
              ) : revertScope?.status === "failed" ? (
                <Button key="retry" onPress={retryRevertScopeCheck} data-testid="chat-file-change-revert-retry-check">
                  Try again
                </Button>
              ) : (
                <Button
                  key="revert"
                  isDisabled={revertScope?.status !== "ready"}
                  isPending={revertingChange}
                  onPress={() => void (unsavedUndo ? handleRevertUnsaved() : handleRevertChange())}
                  data-testid="chat-file-change-revert-confirm"
                >
                  Undo
                </Button>
              )}
            </div>
          </StudioDialogBody>
        </StudioDialogModal>
      ) : null}
    </div>
  );
}
