import {
  type ConversationLayoutWire, isConversationLayoutWire, isLayoutResource, isLayoutUuid,
  MAX_LAYOUT_FILES, MAX_LAYOUT_PREVIEWS,
} from "../services/runtimeController/conversationLayoutContract";
import { isArtifactPath } from "./artifactPath";
import { DEFAULT_CONVERSATION_SURFACES, sitePreviewViewId, type ConversationSurfaces } from "./conversationSurfaces";

export { isConversationLayoutWire, type ConversationLayoutWire };

/** Only open resources and their focus move between devices. Local picks resume as the current resource in Auto. */
export function toConversationLayoutWire(state: ConversationSurfaces): ConversationLayoutWire | null {
  const files: string[] = [];
  for (const { id, path } of state.files) {
    if (typeof path === "string" && isArtifactPath(path) && id === `file:${path}` && !files.includes(path)) files.push(path);
    if (files.length === MAX_LAYOUT_FILES) break;
  }
  const previewIds: string[] = [];
  for (const { id, previewId } of state.previews) {
    if (isLayoutUuid(previewId) &&
        id === sitePreviewViewId(previewId) && !previewIds.includes(previewId)) previewIds.push(previewId);
    if (previewIds.length === MAX_LAYOUT_PREVIEWS) break;
  }
  const paused = state.artifactId === null;
  if (!files.length && !previewIds.length && !paused) return null;
  const resourceId = state.activeId !== "browser" && state.artifactId !== "browser" &&
    isLayoutResource(state.resourceId, files, previewIds) ? state.resourceId : null;
  return {
    schemaVersion: 1, files, previewIds, resourceId,
    activeId: resourceId && state.activeId === resourceId ? resourceId : "chat",
    context: paused ? "paused" : resourceId && state.artifactId === resourceId ? "auto" : "none",
  };
}

/** Only an explicit null clears the layout. Ignore invalid or newer schemas. */
export function fromConversationLayoutWire(value: unknown): ConversationSurfaces | undefined {
  const defaults = DEFAULT_CONVERSATION_SURFACES;
  if (value === null) return { ...defaults, files: [], previews: [] };
  if (!isConversationLayoutWire(value)) return undefined;
  return {
    ...defaults, activeId: value.activeId, resourceId: value.resourceId ?? defaults.resourceId,
    artifactId: value.context === "paused" ? null : value.context === "auto" ? value.resourceId : undefined,
    files: value.files.map(path => ({ id: `file:${path}`, path })),
    previews: value.previewIds.map(previewId => ({ id: sitePreviewViewId(previewId), previewId, title: "Preview" })),
  };
}
