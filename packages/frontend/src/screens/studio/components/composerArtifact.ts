import { isArtifactPath } from "../../../workspace/artifactPath";
import { previewDisplayTitle } from "./previewHost/hostMessages";
import { modelFormat } from "../../../ar/modelFile";
import { conversationFileLabel, isArtifactVersion, isSitePreviewId, type ArtifactVersion, type ConversationSurfaces } from "../../../workspace/conversationSurfaces";
import type { FileArtifactDetails } from "./FilesPanel";
import type { MapFeatureDetails, MapSelection } from "./mapFeatureSelection";
import type { ModelPartDetails, ModelSelection } from "./useModelPartFocus";

// Only the data portion of a reference travels with a workspace turn. Browser
// messages use the existing page binding, transport and approval protocol.
export type WorkspaceArtifact =
  | { kind: "file" | "model"; path: string; blobOid?: string; startLine?: number; endLine?: number; scalePercent?: number; yaw?: number }
  | { kind: "preview"; previewId: string; mapSelection?: MapSelection }
  | { kind: "model"; path: string; modelSelection: ModelSelection }
  | (Exclude<OpenArtifact, { kind: "browser" }> & ArtifactVersion);
export type ComposerArtifact = WorkspaceArtifact | { kind: "browser" } | { kind: "none"; blockedReason?: string };
type OpenArtifact =
  | { kind: "file" | "model"; path: string }
  | { kind: "preview"; previewId: string }
  | { kind: "browser" };
export type ArtifactAwareness = { mode: "auto" | "picked"; open: OpenArtifact[] };

export function workspaceArtifactMetadata(target?: ComposerArtifact | null, awareness?: ArtifactAwareness | null) {
  if (target?.kind === "browser" || target?.kind === "none" || (!target && !awareness)) return null;
  return {
    ...(target && { artifactContext: target }),
    ...(awareness && { artifactAwareness: awareness }),
  };
}

export type ArtifactChoice = {
  id: string;
  label: string;
  detail?: string;
  target: Exclude<ComposerArtifact, { kind: "none" }>;
};

export { isArtifactPath };
export const artifactVersionLabel = (version: ArtifactVersion) => `Version ${version.revision.slice(0, 8)}`;

export function fileChoice(path: string, label: string, details?: FileArtifactDetails | null): ArtifactChoice {
  const model = Boolean(modelFormat(path));
  const target: WorkspaceArtifact = { kind: model ? "model" : "file", path };
  const id = `file:${path}`;
  if (details?.path !== path) return { id, label, target };
  if (details.blobOid && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(details.blobOid)) target.blobOid = details.blobOid;
  if (details.dirty) return { id, label, target, detail: "Saved version only" };
  const { startLine, endLine, scalePercent, yaw } = details;
  if (!model && startLine && endLine && endLine <= 4294967295 && Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine)
    && startLine > 0 && endLine >= startLine) {
    target.startLine = startLine;
    target.endLine = endLine;
    return { id, label, target, detail: startLine === endLine ? `Line ${startLine}` : `Lines ${startLine}–${endLine}` };
  }
  if (modelFormat(path) === "glb" && scalePercent !== undefined && yaw !== undefined && Number.isInteger(scalePercent)
    && scalePercent >= 10 && scalePercent <= 300 && Number.isInteger(yaw) && yaw >= -180 && yaw <= 180) {
    target.scalePercent = scalePercent;
    target.yaw = yaw;
    return { id, label, target, detail: `${scalePercent}% · ${yaw}°` };
  }
  return { id, label, target };
}

// Only the primary gets a revision, selection or transform. Rebuild every
// secondary from its identity, never from display strings or viewer state.
function nearbyArtifacts(choices: ArtifactChoice[], recent: string[], selected?: ArtifactChoice) {
  const byId = new Map(choices.map(choice => [choice.id, choice.target]));
  if (selected) byId.delete(selected.id);
  const open: OpenArtifact[] = [];
  const encoder = new TextEncoder();
  for (const id of [...recent, ...byId.keys()]) {
    const target = byId.get(id);
    if (!target) continue;
    byId.delete(id);
    const { kind } = target;
    const item: OpenArtifact = kind === "browser" ? { kind } : kind === "preview"
      ? { kind, previewId: target.previewId } : { kind, path: target.path };
    if (encoder.encode(JSON.stringify([...open, item])).length > 4096) continue;
    open.push(item);
    if (open.length === 10) break;
  }
  return open;
}

export function conversationArtifacts(
  surfaces: ConversationSurfaces,
  browser: { label: string; active: boolean } | null,
  details?: FileArtifactDetails | null,
  feature?: { previewId: string; details: MapFeatureDetails },
  part?: { path: string; details: ModelPartDetails },
  unavailableFiles?: ReadonlySet<string>,
) {
  const choices: ArtifactChoice[] = [];
  if (browser) choices.push({ id: "browser", label: browser.label, target: { kind: "browser" } });
  for (const preview of surfaces.previews) {
    if (isSitePreviewId(preview.previewId)) {
      choices.push({ id: preview.id, label: previewDisplayTitle(preview), target: { kind: "preview", previewId: preview.previewId } });
    }
  }
  // An unavailable path cannot be a live target or nearby hint. Its
  // explicitly pinned historical version still identifies immutable bytes.
  let historicalFile: ArtifactChoice | undefined;
  for (const file of surfaces.files) {
    if (!isArtifactPath(file.path)) continue;
    const choice = fileChoice(file.path, conversationFileLabel(file, surfaces.files), details);
    if (unavailableFiles?.has(file.path) || (details?.unavailable && details.path === file.path)) {
      // Dropping a pick would turn “this” into an unbound edit. Keep the
      // draft local without disclosing a missing path or suggesting a fallback.
      if (part?.path === file.path && modelFormat(file.path) === "glb" && !surfaces.artifactVersion &&
          surfaces.artifactId === file.id && surfaces.resourceId === file.id) {
        const target: ComposerArtifact = {
          kind: "none",
          blockedReason: "The selected model is unavailable. Retry in the viewer or remove the file reference.",
        };
        return { choices: [], selected: undefined, target, awareness: null };
      }
      if (surfaces.artifactPicked && surfaces.artifactVersion?.id === file.id) historicalFile = choice;
    } else {
      choices.push(choice);
    }
  }
  // A page deliberately sent as an attachment goes to the workspace. Its
  // browser can no longer be the target, but open workspace views still apply.
  const id = surfaces.artifactId === undefined && browser?.active ? "browser"
    : surfaces.artifactId === "browser" && !browser ? undefined : surfaces.artifactId;
  let selected = choices.find(choice => choice.id === id) ?? (historicalFile?.id === id ? historicalFile : undefined);
  const picked = Boolean(selected && surfaces.artifactPicked && surfaces.artifactId === selected.id);
  const version = surfaces.artifactVersion;
  // Keep the menu choices live. Lines and transforms describe the open editor
  // and have no meaning for the earlier revision selected in History.
  if (picked && selected && version?.id === selected.id && selected.target.kind !== "browser") {
    const { revision, blobOid, mapConfigPath } = version;
    const current = selected.target;
    // Never silently switch a damaged historical reference to the current view.
    selected = !isArtifactVersion(version, current.kind === "preview") ? undefined :
      { ...selected, detail: artifactVersionLabel(version), target: current.kind === "preview"
        ? { kind: "preview", previewId: current.previewId, revision, blobOid, mapConfigPath }
        : { kind: current.kind, path: current.path, revision, blobOid } };
  }
  // Only the active live map may carry a pick. The menu always offers the
  // whole map as an exit and the label never leaves this browser.
  if (selected?.target.kind === "preview" && feature && selected.id === surfaces.resourceId &&
      !version && feature.previewId === selected.target.previewId) {
    selected = { ...selected, detail: feature.details.label,
      target: { kind: "preview", previewId: feature.previewId, mapSelection: feature.details.selection } };
  }
  if (selected?.target.kind === "model" && part && selected.id === surfaces.resourceId &&
      !version && part.path === selected.target.path && modelFormat(part.path) === "glb") {
    selected = { ...selected, detail: part.details.label,
      target: { kind: "model", path: part.path, modelSelection: part.details.selection } };
  }
  const target: ComposerArtifact | null = selected?.target ?? (id !== undefined ? { kind: "none" } : null);
  // The browser's own composer has a different tool set. A browser sitting
  // beside Chat contributes only a presence hint on a workspace turn.
  const awareness: ArtifactAwareness | null = (choices.length || selected) && target?.kind !== "browser" && target?.kind !== "none"
    ? { mode: picked ? "picked" : "auto", open: nearbyArtifacts(choices, surfaces.recentViews ?? [], selected) }
    : null;
  return { choices, selected, target, awareness };
}
