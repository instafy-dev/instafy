import type { SubmitConversationRuntimeOverride } from "../../../conversations/useConversation";
import type { BrowserSessionPageTarget } from "./browserSessionPages";
import { isRecord } from "../../../utils/isRecord";
import type { MapFeatureDetails } from "./mapFeatureSelection";
import type { ModelPartDetails } from "./useModelPartFocus";

export type ChatMessageStashEnvelope = {
  targetAgentHandles: string[];
  browserPageTarget: BrowserSessionPageTarget | null;
  browserLaunchMode: "new_page" | null;
  metadata: Record<string, unknown> | null;
  runtimeOverride: SubmitConversationRuntimeOverride | null;
};

function readNullableRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

// Restored drafts keep their original binding. Only offer a pick that the
// restored message can actually use, even if a different viewer is open.
export function acceptsDraftPick(metadata: ChatMessageStashEnvelope["metadata"], kind: "model" | "preview", id: string) {
  const target = metadata?.artifactContext;
  if (!isRecord(target) || target.kind !== kind || "revision" in target) return false;
  return kind === "model" ? target.path === id && "modelSelection" in target
    : target.previewId === id && "mapSelection" in target;
}

// Stash only the artifact. Restore and send both use the same placeholder
// until a fresh pick on that exact artifact is verified.
export function draftArtifactContext(
  metadata: ChatMessageStashEnvelope["metadata"],
  active?: { previewId: string; details: MapFeatureDetails },
  part?: { path: string; details: ModelPartDetails },
  unavailableFiles?: ReadonlySet<string>,
) {
  const target = metadata?.artifactContext;
  const unavailable = (item: unknown) => isRecord(item) && (item.kind === "file" || item.kind === "model") &&
    typeof item.path === "string" && unavailableFiles?.has(item.path);
  if (isRecord(target) && unavailable(target) && !("revision" in target)) {
    // The caller must wait for recovery or an explicit removal. Never send
    // this draft against another open view by default.
    const withoutFile = { ...metadata };
    delete withoutFile.artifactContext;
    delete withoutFile.artifactAwareness;
    return { metadata: withoutFile, blocked: true, label: "File unavailable" };
  }
  const awareness = metadata?.artifactAwareness;
  if (isRecord(awareness) && Array.isArray(awareness.open) && awareness.open.some(unavailable)) {
    metadata = { ...metadata, artifactAwareness: { ...awareness, open: awareness.open.filter(item => !unavailable(item)) } };
  }
  if (isRecord(target) && target.kind === "model" && "modelSelection" in target) {
    const { path } = target;
    const current = part?.path === path ? part?.details : undefined;
    return {
      metadata: { ...metadata, artifactContext: {
        kind: "model", path, modelSelection: current?.selection ?? { state: "reselect" },
      } },
      label: current?.label || "Select the part again",
    };
  }
  if (!isRecord(target) || target.kind !== "preview" || !("mapSelection" in target)) return { metadata };
  const { previewId } = target;
  const current = active?.previewId === previewId ? active?.details : undefined;
  return {
    metadata: { ...metadata, artifactContext: {
      kind: "preview", previewId, mapSelection: current?.selection ?? { state: "reselect" },
    } },
    label: current?.label || "Select the place again",
  };
}

export function normalizeChatMessageStashEnvelope(
  value: unknown,
): ChatMessageStashEnvelope {
  const record = isRecord(value) ? value : {};
  const targetAgentHandles = Array.isArray(record.targetAgentHandles)
    ? record.targetAgentHandles
        .filter((handle): handle is string => typeof handle === "string")
        .map((handle) => handle.trim().replace(/^@+/, "").toLowerCase())
        .filter((handle, index, all) => handle.length > 0 && all.indexOf(handle) === index)
    : [];
  const browserTargetRecord = readNullableRecord(record.browserPageTarget);
  const browserPageTarget: BrowserSessionPageTarget | null =
    browserTargetRecord &&
    ["id", "url", "host", "label"].every(
      (key) => typeof browserTargetRecord[key] === "string",
    )
      ? {
          id: browserTargetRecord.id as string,
          url: browserTargetRecord.url as string,
          host: browserTargetRecord.host as string,
          label: browserTargetRecord.label as string,
        }
      : null;
  const runtimeRecord = readNullableRecord(record.runtimeOverride);
  const runtimeId =
    runtimeRecord && typeof runtimeRecord.runtimeId === "string"
      ? runtimeRecord.runtimeId.trim()
      : "";
  const runtimeOverride: SubmitConversationRuntimeOverride | null = runtimeId
    ? {
        runtimeId,
        runtimeDisplayName:
          typeof runtimeRecord?.runtimeDisplayName === "string"
            ? runtimeRecord.runtimeDisplayName
            : null,
        preferRuntime:
          typeof runtimeRecord?.preferRuntime === "boolean"
            ? runtimeRecord.preferRuntime
            : null,
      }
    : null;
  return {
    targetAgentHandles,
    browserPageTarget,
    browserLaunchMode: record.browserLaunchMode === "new_page" ? "new_page" : null,
    metadata: readNullableRecord(record.metadata),
    runtimeOverride,
  };
}
