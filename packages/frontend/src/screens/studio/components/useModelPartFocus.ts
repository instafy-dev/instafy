import { useMemo } from "react";
import { isAttachableConversation, type ConversationState } from "../../../conversations/conversationState";
import type { ModelPart } from "../../../ar/ARWorkspace";
import type { PartFocus } from "../../../ar/modelParts";
import { modelFormat } from "../../../ar/modelFile";
import { verifiedModelRevision } from "./modelVersionHistory";
import { useVerifiedSelection } from "./useVerifiedSelection";

export type ModelSelection = { state: "reselect" } | {
  state: "verified"; revision: string; blobOid: string; nodeIndex: number;
};
export type ModelPartDetails = { selection: ModelSelection; label: string };
type Pick = { path: string; originId: string; blobOid: string; part: ModelPart };
const checking: ModelPartDetails = { selection: { state: "reselect" }, label: "Checking part…" };
const stale: ModelPartDetails = { selection: { state: "reselect" }, label: "Select again" };

async function verify(projectId: string, { originId, path, part, blobOid }: Pick, signal: AbortSignal): Promise<ModelPartDetails> {
  const { nodeIndex } = part;
  if (!Number.isSafeInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= 2048) throw new Error("Invalid model part");
  const revision = await verifiedModelRevision({ projectId, originId, path }, blobOid, signal);
  return { selection: { state: "verified", revision, blobOid, nodeIndex }, label: part.label };
}

// A scan can be the first thing in a chat. A local pick only belongs to
// this new draft. Never turn it into a saved layout key or carry a target
// through controller attachment, access loss, or a reused local id.
export function draftModelScope(scope: string | null, chat: ConversationState | null) {
  if (!scope || !chat || chat.lifecycleStatus !== "active" || chat.remoteSummaryPending ||
      chat.hasRemoteMessages || chat.startedByOther || chat.threadKind || chat.parentConversationId ||
      !isAttachableConversation(chat)) return null;
  return JSON.stringify(["local-model", scope, chat.createdAt]);
}

export function useModelPartFocus(
  projectId: string | null, chat: string | null, path: string | null, dirty: Set<string>, partRequired = false,
) {
  const active = path && modelFormat(path) === "glb" && projectId && chat ? path : null;
  const { pick, details, change, clear } = useVerifiedSelection(projectId, chat, active, dirty, { verify, checking, stale });
  return useMemo(() => {
    const partFocus: PartFocus = {
      prompt: details === checking ? "checking" : details === stale ? "reselect" : undefined,
      required: partRequired,
    };
    return {
      clear,
      target: active && details ? { path: active, details } : undefined,
      viewer: active ? { path: active, pick, change, partFocus } : undefined,
    };
  }, [active, pick, details, change, clear, partRequired]);
}

export type ModelPartViewer = ReturnType<typeof useModelPartFocus>["viewer"];
