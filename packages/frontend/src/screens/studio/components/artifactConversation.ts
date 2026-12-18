import { modelFormat } from "../../../ar/modelFile";
import { extractFileChangesFromMetadata } from "../../../conversations/conversationMessageUtils";
import { promptMetadataRecords } from "../../../conversations/runFailurePresentation";
import { isRecord } from "../../../utils/isRecord";
import { isArtifactPath, isMapConfigPath } from "../../../workspace/artifactPath";
import { isArtifactVersion, isSitePreviewId } from "../../../workspace/conversationSurfaces";
import type { ChatMessage } from "../types";
import { extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { threadMessagesOf } from "./chatLaterChanges";
import { isWorkerInputQuestion, readTurnJobIds } from "./chatMessagePresentation";
import { mapConfigFor } from "./mapVersionPaths";
import { pageFolderOf } from "./chatSiteContext";
import type { ComposerArtifact } from "./composerArtifact";
import { sitePreviewFromMessage } from "./sitePreviewRequest";

// A draft may have a job id, its prompt a run id, and only a message inside
// the folded row may tie them together. Join before matching anything.
function conversationTurns(messages: readonly ChatMessage[]) {
  const rows = messages.map(message => [message, ...threadMessagesOf(message).filter(child =>
    child?.role === "assistant" && typeof child.id === "string")]);
  const parents = rows.map((_, index) => index);
  const root = (index: number) => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  };
  const owners = new Map<string, number>();
  const keyed = rows.map((row, index) => {
    const keys = row.flatMap(message => {
      const run = extractRunIdFromMetadata(message.metadata);
      const ids = readTurnJobIds(message).map(id => "run:" + id);
      if (run) ids.push("run:" + run);
      if (typeof message.promptId === "string" && message.promptId.trim()) ids.push("prompt:" + message.promptId);
      return ids;
    });
    for (const key of keys) {
      const owner = owners.get(key);
      if (owner === undefined) owners.set(key, index);
      else parents[root(index)] = root(owner);
    }
    return keys.length > 0;
  });
  // Legacy local exchanges without any ids: at most the adjacent reply.
  messages.forEach((message, index) => {
    if (message.role === "user" && !keyed[index] && !keyed[index + 1] && messages[index + 1]?.role === "assistant") {
      parents[index + 1] = index;
    }
  });
  const turns = new Map<number, ChatMessage[]>();
  rows.forEach((row, index) => {
    const key = root(index);
    const turn = turns.get(key) ?? [];
    turn.push(...row);
    turns.set(key, turn);
  });
  return { turns, root };
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && isArtifactPath(value);
}

function primary(value: unknown) {
  if (!isRecord(value)) return null;
  const { kind, path, previewId, modelSelection, mapSelection, startLine } = value;
  if (("revision" in value || "mapConfigPath" in value) && !isArtifactVersion(value)) return null;
  if ((kind === "model" || kind === "file") && validPath(path)) {
    return { path, selected: isRecord(modelSelection) || Boolean(startLine || value.revision) };
  }
  if (kind !== "preview" || !isSitePreviewId(previewId)) return null;
  const config = isRecord(mapSelection) && mapSelection.state === "verified" ? mapSelection.mapConfigPath : value.mapConfigPath;
  const mapPath = validPath(config) && isMapConfigPath(config) ? config : undefined;
  return { previewId, path: mapPath, selected: isRecord(mapSelection) || Boolean(value.revision) };
}

function turnArtifacts(turn: ChatMessage[], link: (id: string, folder: string | null) => void) {
  const prompts: { previewId?: string; path?: string; auto: boolean }[] = [];
  const cards = new Set<string>();
  const paths = new Set<string>();
  const folders = new Set<string>();
  let createdModel = false;
  for (const message of turn) {
    if (message.role === "user") {
      const records = promptMetadataRecords(message.metadata);
      const record = records.find(entry => entry.artifactContext != null);
      const ref = primary(record?.artifactContext);
      if (ref) {
        if (ref.previewId && ref.path) link(ref.previewId, pageFolderOf(ref.path));
        const awareness = record?.artifactAwareness;
        prompts.push({ ...ref, auto: !ref.selected && isRecord(awareness) && awareness.mode === "auto" });
      }
      for (const { siteIntent } of records) {
        if (isRecord(siteIntent) && siteIntent.verified === true && isSitePreviewId(siteIntent.previewId)) {
          prompts.push({ previewId: siteIntent.previewId, auto: false });
        }
      }
      continue;
    }
    const card = sitePreviewFromMessage(message);
    if (card) cards.add(card.previewId);
    const changed = (path: unknown) => {
      if (!validPath(path)) return;
      paths.add(path);
      const folder = pageFolderOf(path);
      if (folder) folders.add(folder);
    };
    const files = Array.isArray(message.files) ? message.files : extractFileChangesFromMetadata(message.metadata);
    for (const file of files) {
      const path = file?.workspacePath || file?.path;
      changed(path);
      if (file?.changeType === "created" && validPath(path) && modelFormat(path) === "glb") createdModel = true;
    }
    const saved = message.commitRange?.savedPaths;
    if (Array.isArray(saved)) saved.forEach(changed);
    // apply/files includes read references that Studio omits from the change list.
    const artifacts = message.metadata?.artifacts;
    const report = Array.isArray(artifacts) && artifacts.find(entry => isRecord(entry) && entry.kind === "apply/files");
    if (Array.isArray(report?.files)) {
      for (const file of report.files) {
        if (!isRecord(file) || typeof file.path !== "string") continue;
        const path = file.workspacePath || file.path;
        if (validPath(path)) paths.add(path);
      }
    }
  }
  // A card carries a web route, never a workspace path. Infer the page only
  // from one card and one changed site in this same turn.
  if (cards.size === 1 && folders.size === 1) link([...cards][0], [...folders][0]);
  return { prompts, cards, paths, createdModel };
}

/** Match whole displayed turns. Never use message text, titles or secondary open tabs. */
export function filterArtifactConversation(
  messages: readonly ChatMessage[],
  target: ComposerArtifact | null | undefined,
  questions?: ReadonlyMap<string, { open: boolean }>,
): ChatMessage[] {
  const focus = primary(target);
  if (!focus) return [];
  const { turns, root } = conversationTurns(messages);
  const folders = new Map<string, string | null>();
  const link = (id: string, folder: string | null) => {
    folders.set(id, folders.has(id) && folders.get(id) !== folder ? null : folder);
  };
  const reports = Array.from(turns, ([key, turn]) => ({ key, ...turnArtifacts(turn, link) }));
  const map = focus.path && isMapConfigPath(focus.path) ? focus.path : null;
  const page = map ? pageFolderOf(map) : focus.previewId && folders.get(focus.previewId);
  const matchesPreview = (id: string) => id === focus.previewId || (page && folders.get(id) === page);
  const matchesPath = (path: string) => path === focus.path || (map && mapConfigFor(path) === map) ||
    (focus.previewId && page && pageFolderOf(path) === page);
  const matches = new Set<number>();
  for (const { key, prompts, cards, paths, createdModel } of reports) {
    if ([...cards].some(matchesPreview) || [...paths].some(matchesPath)) matches.add(key);
    for (const ref of prompts) {
      if (!(ref.previewId && matchesPreview(ref.previewId)) && !(ref.path && matchesPath(ref.path))) continue;
      // Automatic focus can be left over from the previous request. Prefer a
      // different reported output, except when creating a copy of a model.
      if (!ref.auto || (!paths.size && !cards.size) || (createdModel && target?.kind === "model")) matches.add(key);
    }
  }
  // Keep the worker's standalone question mounted so it can observe status
  // and accept an answer. Choice cards can also live inside a folded row.
  const needsReply = (message: ChatMessage) => questions?.get(message?.id)?.open;
  return messages.filter((message, index) => matches.has(root(index)) || isWorkerInputQuestion(message) ||
    needsReply(message) || threadMessagesOf(message).some(needsReply));
}
