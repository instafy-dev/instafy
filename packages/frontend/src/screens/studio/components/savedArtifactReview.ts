import { isExcludedFromSpaceHistoryPath } from "../../../conversations/conversationMessageUtils";
import { resolveArtifactChangeReview } from "../../../features/artifactChangeReviewRegistry";
import { builtInReviews } from "../../../features/artifactReviews/builtInReviews";
import { isArtifactPath } from "../../../workspace/artifactPath";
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
  if (!entries.length || entries.some(({ file, workspacePath: path }) =>
    file.notSaved || file.changeType === "deleted" || file.changeType === "unknown" ||
    !isArtifactPath(path) || isExcludedFromSpaceHistoryPath(path) || (saved && !saved.has(path)))) return null;

  const files = entries.map(({ file, workspacePath: path }) => ({
    path, changeType: file.changeType, mimeType: file.mimeType,
  }));
  const match = resolveArtifactChangeReview(files, builtInReviews);
  if (!match) return null;
  const { group, provider } = match;
  const scope = { projectId, originId, base: range.base, head: range.head, group };
  const created = files.some(file => file.path === group.primaryPath && file.changeType === "created");
  return { scope, provider, created, key: JSON.stringify([provider.id, scope, created]) };
}

export type SavedArtifactReview = NonNullable<ReturnType<typeof savedArtifactReview>>;
