import { modelFormat } from "../../../ar/modelFile";
import { conversationFileLabel, isSitePreviewId, type ConversationSurfaces } from "../../../workspace/conversationSurfaces";
import type { FileArtifactDetails } from "./FilesPanel";

// Only the data portion of a reference travels with a workspace turn. Browser
// messages use the existing page binding, transport and approval protocol.
export type WorkspaceArtifact =
  | { kind: "file" | "model"; path: string; blobOid?: string; startLine?: number; endLine?: number; scalePercent?: number; yaw?: number }
  | { kind: "preview"; previewId: string };
export type ComposerArtifact = WorkspaceArtifact | { kind: "browser" } | { kind: "none" };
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

export function isArtifactPath(path: string) {
  return path.length > 0 && path.length <= 1024 && path.trim() === path &&
    new TextEncoder().encode(path).length <= 1024 &&
    !/[\\:?#\p{Cc}\p{Cf}\u2028\u2029]/u.test(path) &&
    !/(?:^|\/)(?:\.env|id_rsa|id_ed25519|id_ecdsa|\.(?:npmrc|pypirc|netrc|credentials\.json)$)|\.(?:pem|key)$/i.test(path) &&
    path.split("/").every(part => part && !/^\.git\.instafy-hidden-/i.test(part) && !/^(?:\.{1,2}|\.(?:git|bind|instafy)[. ]*)$/i.test(part));
}

function fileChoice(path: string, label: string, details?: FileArtifactDetails | null): ArtifactChoice {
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
) {
  const choices: ArtifactChoice[] = [];
  if (browser) choices.push({ id: "browser", label: browser.label, target: { kind: "browser" } });
  for (const preview of surfaces.previews) {
    if (isSitePreviewId(preview.previewId)) {
      choices.push({ id: preview.id, label: preview.title, target: { kind: "preview", previewId: preview.previewId } });
    }
  }
  for (const file of surfaces.files) {
    if (isArtifactPath(file.path)) choices.push(fileChoice(file.path, conversationFileLabel(file, surfaces.files), details));
  }
  // A page deliberately sent as an attachment goes to the workspace. Its
  // browser can no longer be the target, but open workspace views still apply.
  const id = surfaces.artifactId === undefined && browser?.active ? "browser"
    : surfaces.artifactId === "browser" && !browser ? undefined : surfaces.artifactId;
  const selected = choices.find(choice => choice.id === id);
  const target: ComposerArtifact | null = selected?.target ?? (id !== undefined ? { kind: "none" } : null);
  const picked = Boolean(selected && surfaces.artifactPicked && surfaces.artifactId === selected.id);
  // The browser's own composer has a different tool set. A browser sitting
  // beside Chat contributes only a presence hint on a workspace turn.
  const awareness: ArtifactAwareness | null = choices.length && target?.kind !== "browser" && target?.kind !== "none"
    ? { mode: picked ? "picked" : "auto", open: nearbyArtifacts(choices, surfaces.recentViews ?? [], selected) }
    : null;
  return { choices, selected, target, awareness };
}
