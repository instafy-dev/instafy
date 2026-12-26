import { modelFormat } from "../../../ar/modelFile";
import { isExcludedFromSpaceHistoryPath } from "../../../conversations/conversationMessageUtils";
import { resolveArtifactChangeReview } from "../../../features/artifactChangeReviewRegistry";
import { builtInReviews } from "../../../features/artifactReviews/builtInReviews";
import { isReviewDocument } from "../../../features/artifactReviews/documentChangeReview";
import type { ArtifactChangeFile, ArtifactChangeScope } from "../../../features/frontendFeatureModule";
import { isArtifactPath, isMapConfigPath } from "../../../workspace/artifactPath";
import type { WorkspaceGitReviewEntry, WorkspaceGitReviewSource } from "../../../workspace/gitReviewTypes";
import type { ChatMessageCommitRange, ChatMessageFileChange } from "../types";
import { OBJECT_ID } from "./fileVersionHistory";

export function savedArtifactReview(
  projectId: string | null | undefined,
  originId: string | null,
  range: ChatMessageCommitRange | null | undefined,
  entries: readonly { workspacePath: string; file: ChatMessageFileChange }[],
) {
  if (!projectId || !originId || range?.source !== "git" || range.base === range.head ||
      !OBJECT_ID.test(range.base) || !OBJECT_ID.test(range.head)) return null;

  // The range's originId names the runtime folder for undo. Version reads
  // use the project's history origin, which can be a separate gateway.
  const saved = range.savedPaths && new Set(range.savedPaths);
  if (entries.some(({ file, workspacePath }) => file.notSaved || (saved && !saved.has(workspacePath)))) return null;

  const files = entries.map(({ file, workspacePath: path }) => ({
    path, changeType: file.changeType, mimeType: file.mimeType,
  }));
  if (!canReviewArtifacts(files)) return null;
  return matchSavedComparison({ projectId, originId, base: range.base, head: range.head }, files);
}

function canReviewArtifacts(files: readonly ArtifactChangeFile[]) {
  return files.length > 0 && files.every(({ path, changeType }) =>
    (changeType === "created" || changeType === "changed") && isArtifactPath(path) && !isExcludedFromSpaceHistoryPath(path));
}

function matchSavedComparison(range: ArtifactChangeScope, files: readonly ArtifactChangeFile[]) {
  const match = resolveArtifactChangeReview(files, builtInReviews);
  if (!match) return null;
  const { group, provider } = match;
  const scope = { ...range, group };
  const created = files.some(file => file.path === group.primaryPath && file.changeType === "created");
  return { scope, provider, created, key: JSON.stringify([provider.id, scope, created]) };
}

export type SavedArtifactReview = NonNullable<ReturnType<typeof savedArtifactReview>>;

function snapshotKind(path: string, count: number) {
  if (modelFormat(path) === "glb") return "model";
  if (isMapConfigPath(path)) return "map";
  if (count === 1 && isReviewDocument(path)) return "document";
  return null;
}

export function historyArtifact(
  projectId: string | null, review: WorkspaceGitReviewSource, entries: WorkspaceGitReviewEntry[],
) {
  // Technical links, recovery refs and live work keep their explicit review.
  if (review.kind !== "savedVersion" || review.routing !== "default" || !projectId || !review.originId ||
      review.initialPath || review.initialMode === "focused" || !OBJECT_ID.test(review.commit)) return null;
  const { originId, commit: head, firstParent: base } = review;
  if (base != null && (!OBJECT_ID.test(base) || base === head)) return null;

  const files: ArtifactChangeFile[] = [];
  for (const { path, code, embeddedRepoRoot, synthetic, diffPreview } of entries) {
    if (embeddedRepoRoot || synthetic || diffPreview != null) return null;
    // The origin supplies the destination only for a copy or rename. Never
    // assume a file existed at the same path in the preceding revision.
    if (code === "M") files.push({ path, changeType: "changed" });
    else if (code === "A" || code === "C" || code === "R") files.push({ path, changeType: "created" });
    else return null;
  }
  if (!canReviewArtifacts(files)) return null;
  const comparison = base ? matchSavedComparison({ projectId, originId, base, head }, files) : null;
  // A root save has no pair. A newly added map also has no earlier config.
  // Choose only an unambiguous saved file, never a site or a current tab.
  const candidates = files.filter(({ path }) => snapshotKind(path, files.length));
  const path = comparison?.scope.group.primaryPath ?? (candidates.length === 1 ? candidates[0].path : null);
  if (!path) return null;
  const kind = snapshotKind(path, files.length);
  if (!kind && (!comparison || (comparison.created && !comparison.provider.findBeforePath))) return null;
  const scope = { projectId, originId, path };
  return { scope, head, kind, comparison, key: JSON.stringify([scope, head, comparison?.key]) } as const;
}
