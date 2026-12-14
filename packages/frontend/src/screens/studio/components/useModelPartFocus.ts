import { useMemo } from "react";
import type { ModelPart } from "../../../ar/ARWorkspace";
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

export function useModelPartFocus(projectId: string | null, chat: string | null, path: string | null, dirty: Set<string>) {
  const active = path && modelFormat(path) === "glb" && projectId && chat ? path : null;
  const { pick, details, change, clear } = useVerifiedSelection(projectId, chat, active, dirty, { verify, checking, stale });
  return useMemo(() => ({
    clear,
    target: active && details ? { path: active, details } : undefined,
    viewer: active ? { path: active, pick, change } : undefined,
  }), [active, pick, details, change, clear]);
}

export type ModelPartViewer = ReturnType<typeof useModelPartFocus>["viewer"];
