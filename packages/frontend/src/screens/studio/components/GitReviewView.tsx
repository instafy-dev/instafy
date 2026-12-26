import { useCallback, useEffect, useMemo, useState } from "react";
import { Expand, Eye, GitBranch, NavArrowDown, NavArrowLeft, NavArrowRight, Refresh } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { Heading } from "../../../components/Heading";
import { useBreakpoint } from "../../../hooks/useBreakpoint";
import { Spinner } from "../../../components/Spinner";
import { Text } from "../../../components/Text";
import { useProject } from "../../../projects/useProject";
import { useRuntime } from "../../../runtime/useRuntime";
import { controllerClient } from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { SEMANTIC_TONE_CLASSES } from "../../../theme/semanticTones";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import type { GitReviewMode, WorkspaceGitReviewEntry, WorkspaceGitReviewSource } from "../../../workspace/gitReviewTypes";
import { HistoryArtifact } from "./HistoryArtifact";
import { historyArtifact } from "./savedArtifactReview";
import { WorkspaceGitDiffPanel } from "./WorkspaceGitDiffPanel";
import { WorkspaceGitRollingDiffPanel } from "./WorkspaceGitRollingDiffPanel";
import { WorkspaceGitReviewPathList, formatRelativeCommitTime } from "./workspaceGitReviewShared";

function reviewModeButtonClassName(active: boolean): string {
  return active
    ? "bg-white text-slate-900 shadow-sm shadow-slate-200/80 hover:bg-white dark:bg-slate-100 dark:text-slate-900 dark:shadow-none dark:hover:bg-white"
    : "text-slate-700 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100";
}

function reviewModeRailClassName(): string {
  return "inline-flex items-center rounded-full border border-slate-200/70 bg-slate-100/90 p-0.5 shadow-sm shadow-slate-200/60 dark:border-slate-800 dark:bg-slate-950/40 dark:shadow-none";
}

function normalizePath(path: string | null | undefined): string | null {
  const value = (path ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return value.length > 0 ? value : null;
}

/**
 * What the diff panels read. Legacy reviews keep today's routing; History
 * pins saved versions and unsaved work to the default origin.
 */
function reviewDiffSource(review: WorkspaceGitReviewSource): {
  commit: string | null;
  base: string | null;
  gitRef: string | null;
  routing: "default" | undefined;
  originId: string | null;
} {
  if (review.kind === "savedVersion") {
    return {
      commit: review.commit,
      base: null,
      gitRef: null,
      routing: review.routing === "default" ? "default" : undefined,
      originId: review.routing === "default" ? review.originId ?? null : null,
    };
  }
  if (review.kind === "unsavedWork") {
    return {
      commit: review.rev,
      base: review.base,
      gitRef: review.ref,
      routing: "default",
      originId: review.originId,
    };
  }
  return { commit: null, base: null, gitRef: null, routing: undefined, originId: null };
}

interface GitReviewProps {
  review: WorkspaceGitReviewSource;
  presentation?: "full" | "sheet";
  onOpenFullReview?: (() => void) | null;
  onRequestClose?: (() => void) | null;
}

export function GitReviewView(props: GitReviewProps) {
  const { activeProjectId } = useProject();
  const { review } = props;
  // A slow origin may finish after another version opens in this slot.
  // Never combine its file list with another project's or revision's reads.
  const key = review.kind === "savedVersion"
    ? JSON.stringify([activeProjectId, review.routing, review.originId, review.commit, review.firstParent])
    : review.kind;
  return <ReviewContent key={key} activeProjectId={activeProjectId} {...props} />;
}

function ReviewContent({
  review, presentation = "full", onOpenFullReview, onRequestClose, activeProjectId,
}: GitReviewProps & { activeProjectId: string | null }) {
  const { effectiveRuntimeId, runtimeReady } = useRuntime();
  const { showStatus } = useStatus();
  const { openPanelTab, requestUrlPush } = useWorkspaceTabs();
  const isLargeScreen = useBreakpoint("lg");
  const [reviewMode, setReviewMode] = useState<GitReviewMode>(review.initialMode ?? "all");
  const [diffViewMode, setDiffViewMode] = useState<"unified" | "split">("unified");
  const [entries, setEntries] = useState<WorkspaceGitReviewEntry[]>(review.entries ?? []);
  const [loading, setLoading] = useState(review.kind === "savedVersion" && !(review.entries && review.entries.length > 0));
  const [error, setError] = useState<string | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(normalizePath(review.initialPath));

  const loadSavedVersion = useCallback(
    async (options?: { silent?: boolean }) => {
      if (review.kind !== "savedVersion" || !activeProjectId) {
        return;
      }

      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);

      const result = await controllerClient.workspace.git.fetchHistoryReview({
        projectId: activeProjectId,
        runtimeId: effectiveRuntimeId ?? null,
        commit: review.commit,
        ...(review.routing === "default" ? { routing: "default" as const, originId: review.originId ?? null } : {}),
      });

      if (!result) {
        setEntries([]);
        setError("Unable to load saved version review.");
        setLoading(false);
        return;
      }

      if (!result.supported) {
        setEntries([]);
        setError("Saved version review is not available for this space.");
        setLoading(false);
        return;
      }

      setEntries(result.entries);
      setError(result.error ?? (result.entries.length === 0 ? "No file changes recorded for this saved version." : null));
      setLoading(false);
    },
    [activeProjectId, effectiveRuntimeId, review],
  );

  useEffect(() => {
    setReviewMode(review.initialMode ?? "all");
    setDiffViewMode("unified");
    setPreviewPath(normalizePath(review.initialPath));
    setError(null);

    if (review.kind === "workingTree" || review.kind === "unsavedWork") {
      setEntries(review.entries);
      setLoading(false);
      return;
    }

    setEntries(review.entries ?? []);
    if (review.entries && review.entries.length > 0) {
      setLoading(false);
      return;
    }

    void loadSavedVersion({ silent: false });
  }, [loadSavedVersion, review]);

  useEffect(() => {
    if (!isLargeScreen && diffViewMode === "split") {
      setDiffViewMode("unified");
    }
  }, [diffViewMode, isLargeScreen]);

  useEffect(() => {
    setPreviewPath((current) => {
      const requested = normalizePath(review.initialPath);
      if (requested && entries.some((entry) => entry.path === requested)) {
        return requested;
      }
      if (current && entries.some((entry) => entry.path === current)) {
        return current;
      }
      return entries[0]?.path ?? null;
    });
  }, [entries, review.initialPath]);

  const [technical, setTechnical] = useState(false);
  const artifact = useMemo(() => loading || error ? null : historyArtifact(activeProjectId, review, entries),
    [activeProjectId, entries, error, loading, review]);
  const preview = artifact && !technical ? <HistoryArtifact key={artifact.key} artifact={artifact} /> : null;
  const fileCount = entries.length + (entries.length === 1 ? " file" : " files");
  const artifactControls = artifact ? (
    <div role="group" aria-label="Review view" className={reviewModeRailClassName()}>
      <Button variant="ghost" size="sm" radius="full" aria-pressed={!technical}
        className={reviewModeButtonClassName(!technical)} onPress={() => setTechnical(false)}>
        Preview
      </Button>
      <Button variant="ghost" size="sm" radius="full" aria-pressed={technical}
        aria-label={`Technical changes · ${fileCount}`} className={reviewModeButtonClassName(technical)}
        onPress={() => setTechnical(true)}>
        {fileCount}
      </Button>
    </div>
  ) : null;

  const paths = useMemo(() => entries.map((entry) => entry.path), [entries]);
  const diffSource = useMemo(() => reviewDiffSource(review), [review]);
  const chatChanges = useMemo(
    () => new Map(entries.flatMap((entry) => entry.change ? [[entry.path, entry.change] as const] : [])),
    [entries],
  );
  const diffOverrides = useMemo(
    () =>
      Object.fromEntries(
        entries
          .filter((entry) => typeof entry.diffPreview === "string" && entry.diffPreview.length > 0)
          .map((entry) => [
            entry.path,
            {
              diff: entry.diffPreview ?? "",
              truncated: entry.truncated ?? false,
              previewMode: entry.previewMode ?? "diff",
              synthetic: entry.synthetic ?? false,
            },
          ]),
      ),
    [entries],
  );
  const hasSyntheticEntries = useMemo(
    () => entries.some((entry) => entry.synthetic === true),
    [entries],
  );
  const currentDiffOverride = previewPath ? diffOverrides[previewPath] ?? null : null;
  const supportsSplitView = useMemo(
    () => isLargeScreen && entries.some((entry) => (entry.previewMode ?? "diff") === "diff"),
    [entries, isLargeScreen],
  );
  const previewIndex = previewPath ? paths.indexOf(previewPath) : -1;
  const canPrevious = previewIndex > 0;
  const canNext = previewIndex >= 0 && previewIndex < paths.length - 1;

  const handleOpenFile = useCallback(
    (path: string) => {
      if (!activeProjectId) {
        showStatus("Select a space before opening files.", "error", 4000);
        return;
      }
      if (typeof window === "undefined") {
        return;
      }

      const normalizedPath = normalizePath(path);
      if (!normalizedPath) {
        return;
      }

      const detail: { path: string; projectId?: string | null } = { path: normalizedPath };
      detail.projectId = activeProjectId;
      const runtimeWindow = window as typeof window & {
        __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: typeof detail | null;
      };
      runtimeWindow.__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__ = detail;
      requestUrlPush();
      openPanelTab("code");
      window.dispatchEvent(new CustomEvent("instafy:open-workspace-file", { detail }));
    },
    [activeProjectId, openPanelTab, requestUrlPush, showStatus],
  );
  // Unsaved work is review-only: no editor opens from it.
  const openFileHandler = review.kind === "unsavedWork" || runtimeReady === false ? undefined : handleOpenFile;

  const diffActions = previewPath ? (
    <>
      <Button
        variant="ghost"
        size="xs"
        radius="xl"
        onPress={() => setPreviewPath(paths[previewIndex - 1] ?? null)}
        isDisabled={!canPrevious}
        data-testid="git-review-prev"
      >
        <NavArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        Prev
      </Button>
      <Button
        variant="ghost"
        size="xs"
        radius="xl"
        onPress={() => setPreviewPath(paths[previewIndex + 1] ?? null)}
        isDisabled={!canNext}
        data-testid="git-review-next"
      >
        Next
        <NavArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
    </>
  ) : null;

  const title = review.kind === "workingTree" ? review.title ?? "Review changes" : review.title;
  const reviewLabel =
    review.kind === "savedVersion"
      ? artifact ? "Saved version" : "Saved version review"
      : review.kind === "unsavedWork"
        ? "Unsaved work"
        : hasSyntheticEntries
          ? "Batch review"
          : "Working tree review";

  const metadata = (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400"
      data-testid={presentation === "sheet" ? "git-review-sheet-meta" : "git-review-meta"}>
      {artifactControls ?? <span>{fileCount}</span>}
      {review.kind === "savedVersion" ? (
        <>
          {!preview && <span className="rounded-full border border-slate-200 px-1.5 py-0.5 font-mono dark:border-slate-700">
            {review.shortCommit}
          </span>}
          <span>{formatRelativeCommitTime(review.committedAt)}</span>
        </>
      ) : review.kind === "unsavedWork" && review.date ? (
        <span>{formatRelativeCommitTime(review.date)}</span>
      ) : null}
    </div>
  );

  if (presentation === "sheet") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="git-review-sheet">
        <div className="flex items-center justify-center px-4 pt-3">
          <span className="h-1.5 w-14 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden="true" />
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-2 px-4 py-3">
          <div className="min-w-0">
            <Text variant="caption" tone="secondary" className="truncate text-xxs font-medium tracking-[0.02em]">
              {reviewLabel}
            </Text>
            <Heading level={3} className="truncate leading-tight" title={title} data-testid="git-review-sheet-title">
              {title}
            </Heading>
            {!artifact && metadata}
          </div>
          {artifact && <div className="order-last col-span-3 sm:order-none sm:col-span-1">{metadata}</div>}
          <div className="col-start-3 flex shrink-0 items-center gap-2">
            {onOpenFullReview ? (
              <Button
                variant="ghost"
                size="sm"
                radius="xl"
                onPress={onOpenFullReview}
                data-testid="git-review-sheet-open-full"
                aria-label="Open full review"
              >
                {artifact ? <Expand className="h-4 w-4" aria-hidden="true" /> : "Open full review"}
              </Button>
            ) : null}
            {onRequestClose ? (
              <IconButton
                variant="ghost"
                size="sm"
                radius="lg"
                aria-label="Close review"
                onPress={onRequestClose}
                data-testid="git-review-sheet-close"
              >
                <NavArrowDown className="h-4 w-4" aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
        </div>
        <div className={`min-h-0 flex-1 border-t border-slate-200/70 dark:border-slate-800 ${preview ? "overflow-auto" : "overflow-hidden"}`}>
          {preview ?? (loading ? (
            <div className="flex h-full items-center justify-center gap-2 px-4 py-6 text-sm text-slate-500 dark:text-slate-400">
              <Spinner aria-hidden="true" tone="slate" size="sm" />
              <span>Loading review…</span>
            </div>
          ) : error ? (
            <div className={`px-4 py-6 text-sm ${SEMANTIC_TONE_CLASSES.danger.text}`}>{error}</div>
          ) : (
            <WorkspaceGitRollingDiffPanel
              chatChanges={chatChanges}
              paths={paths}
              initialPath={previewPath}
              commit={diffSource.commit}
              base={diffSource.base}
              gitRef={diffSource.gitRef}
              routing={diffSource.routing}
              originId={diffSource.originId}
              projectId={activeProjectId}
              runtimeId={effectiveRuntimeId ?? null}
              diffViewMode="unified"
              onOpenFile={openFileHandler}
              showHeader={false}
              layoutStyle="flat"
              diffOverrides={diffOverrides}
              dataTestId="git-review-sheet-rolling-diff"
              testIdPrefix="git-review-sheet-rolling-diff"
              emptyState={<Text tone="secondary">No changed files to review.</Text>}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="git-review-view">
      <div className="border-b border-slate-200/70 px-4 py-3 dark:border-slate-800">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-slate-500 dark:bg-slate-900 dark:text-slate-300">
                {preview ? <Eye className="h-4 w-4" aria-hidden="true" /> : <GitBranch className="h-4 w-4" aria-hidden="true" />}
              </span>
              <div className="min-w-0">
                <Text variant="caption" tone="secondary" className="truncate text-xxs font-medium tracking-[0.02em]">
                  {reviewLabel}
                </Text>
                <Heading level={3} className="truncate leading-tight" data-testid="git-review-title">
                  {title}
                </Heading>
              </div>
            </div>
            {metadata}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {!preview && entries.length > 0 ? (
              <>
                <div className={reviewModeRailClassName()}>
                  <Button
                    variant="ghost"
                    size="xs"
                    radius="full"
                    onPress={() => setReviewMode("focused")}
                    data-testid="git-review-mode-focused"
                    className={reviewModeButtonClassName(reviewMode === "focused")}
                  >
                    Files
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    radius="full"
                    onPress={() => setReviewMode("all")}
                    data-testid="git-review-mode-all"
                    className={reviewModeButtonClassName(reviewMode === "all")}
                  >
                    All changes
                  </Button>
                </div>
                {supportsSplitView ? (
                  <div className={reviewModeRailClassName()}>
                    <Button
                      variant="ghost"
                      size="xs"
                      radius="full"
                      onPress={() => setDiffViewMode("unified")}
                      data-testid="git-review-diff-mode-unified"
                      className={reviewModeButtonClassName(diffViewMode === "unified")}
                    >
                      Unified
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      radius="full"
                      onPress={() => setDiffViewMode("split")}
                      data-testid="git-review-diff-mode-split"
                      className={reviewModeButtonClassName(diffViewMode === "split")}
                    >
                      Split
                    </Button>
                  </div>
                ) : null}
              </>
            ) : null}
            {review.kind === "savedVersion" ? (
              <IconButton
                variant="ghost"
                size="sm"
                radius="lg"
                aria-label="Refresh saved version review"
                onPress={() => void loadSavedVersion({ silent: false })}
                isDisabled={loading}
                data-testid="git-review-refresh"
              >
                <Refresh className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
        </div>
      </div>

      <div className={preview ? "min-h-0 flex-1 overflow-auto" : "flex-1 min-h-0 overflow-hidden px-4 py-4"}>
        {preview ?? (loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-slate-500 dark:text-slate-400" data-testid="git-review-loading">
            <Refresh className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Loading review…</span>
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-slate-500 dark:text-slate-400" data-testid="git-review-error">
            {error}
          </div>
        ) : entries.length === 0 ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-slate-500 dark:text-slate-400" data-testid="git-review-empty">
            No diffs available for this review.
          </div>
        ) : reviewMode === "all" ? (
          <div className="h-full min-h-0 overflow-hidden">
            <WorkspaceGitRollingDiffPanel
              chatChanges={chatChanges}
              paths={paths}
              initialPath={previewPath}
              commit={diffSource.commit}
              base={diffSource.base}
              gitRef={diffSource.gitRef}
              routing={diffSource.routing}
              originId={diffSource.originId}
              projectId={activeProjectId}
              runtimeId={effectiveRuntimeId ?? null}
              diffViewMode={diffViewMode}
              onOpenFile={openFileHandler}
              showHeader={false}
              layoutStyle="flat"
              diffOverrides={diffOverrides}
              dataTestId="git-review-rolling-diff"
              testIdPrefix="git-review-rolling-diff"
            />
          </div>
        ) : (
          <div className="grid h-full min-h-0 grid-rows-[minmax(12rem,16rem)_minmax(0,1fr)] gap-3 lg:grid-cols-[minmax(20rem,24rem)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]" data-testid="git-review-layout">
            <div className="min-h-0 overflow-y-auto pr-1">
              <WorkspaceGitReviewPathList
                entries={entries}
                previewPath={previewPath}
                onSelectPath={setPreviewPath}
                dataTestId="git-review-files"
                testIdPrefix="git-review-path"
              />
            </div>
            <div className="min-h-0 overflow-hidden rounded-2xl border border-slate-200/70 bg-white/80 dark:border-slate-800 dark:bg-slate-950/40">
              <WorkspaceGitDiffPanel
                path={previewPath}
                chatChange={previewPath ? chatChanges.get(previewPath) : undefined}
                commit={diffSource.commit}
                base={diffSource.base}
                gitRef={diffSource.gitRef}
                routing={diffSource.routing}
                originId={diffSource.originId}
                projectId={activeProjectId}
                runtimeId={effectiveRuntimeId ?? null}
                onOpenFile={openFileHandler}
                actions={diffActions}
                diffViewMode={diffViewMode}
                diffOverride={currentDiffOverride}
                modeLabelText={
                  currentDiffOverride?.previewMode === "content"
                    ? "Current file contents"
                    : currentDiffOverride?.synthetic
                      ? "Preview diff"
                      : review.kind === "unsavedWork"
                        ? "Unsaved work"
                        : undefined
                }
                dataTestId="git-review-diff"
                testIdPrefix="git-review-diff"
                bodyClassName="p-3"
                showDiffHeaderSummary={false}
                showRefreshButton={!currentDiffOverride}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
