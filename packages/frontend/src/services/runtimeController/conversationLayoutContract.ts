import { isRecord } from "../../utils/isRecord";
import { isArtifactPath } from "../../workspace/artifactPath";

type ResourceId = `file:${string}` | `preview:${string}`;
export type ConversationLayoutWire = {
  schemaVersion: 1;
  files: string[];
  previewIds: string[];
  activeId: "chat" | ResourceId;
  resourceId: ResourceId | null;
  context: "paused" | "auto" | "none";
};

export const MAX_LAYOUT_FILES = 30;
export const MAX_LAYOUT_PREVIEWS = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FIELDS = ["schemaVersion", "files", "previewIds", "activeId", "resourceId", "context"];

export function isLayoutUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function isLayoutResource(id: unknown, files: string[], previewIds: string[]): id is ResourceId {
  return files.some(path => id === `file:${path}`) || previewIds.some(key => id === `preview:${key}`);
}

function validList(value: unknown, limit: number, valid: (entry: string) => boolean): value is string[] {
  return Array.isArray(value) && value.length <= limit && new Set(value).size === value.length &&
    [...value].every(entry => typeof entry === "string" && valid(entry));
}

export function isConversationLayoutWire(value: unknown): value is ConversationLayoutWire {
  if (!isRecord(value) || value.schemaVersion !== 1 || Object.keys(value).length !== FIELDS.length ||
      !FIELDS.every(key => Object.hasOwn(value, key))) return false;
  const { files, previewIds, activeId, resourceId, context } = value;
  if (!validList(files, MAX_LAYOUT_FILES, isArtifactPath) || !validList(previewIds, MAX_LAYOUT_PREVIEWS, isLayoutUuid)) return false;
  if (resourceId !== null && !isLayoutResource(resourceId, files, previewIds)) return false;
  if (activeId !== "chat" && (resourceId === null || activeId !== resourceId)) return false;
  if (context === "paused") return true;
  return context === "auto" ? resourceId !== null : context === "none" && files.length + previewIds.length > 0;
}
