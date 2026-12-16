import { useVerifiedSelection } from "./useVerifiedSelection";
import { verifyMapFeature, type MapFeatureDetails, type MapFeatureProof } from "./mapFeatureSelection";

export type PickedFeature = { path: string; originId: string; proof: MapFeatureProof };
export type MapFeatureChange = (previewId: string, value: PickedFeature | "invalidate" | "reselect" | null, reload?: "suspend" | "confirm") => void;
const relatedFile = (details: MapFeatureDetails) => details.layerPath;

const checking = { selection: { state: "reselect" }, label: "Checking place…" } satisfies MapFeatureDetails;
const stale: MapFeatureDetails = { selection: { state: "reselect" }, label: "Select again" };

/** The map can keep an open card across a reload even when Chat drops
 * the target. Derive this line from the same verification as the composer.
 * The frame never receives the label, the prior tap or a command to clear. */
export type MapChatStatus = { previewId: string; text: string; needsTap: boolean };

export function mapChatStatus(previewId: string, details?: MapFeatureDetails): MapChatStatus {
  if (details === checking) return { previewId, text: checking.label, needsTap: false };
  if (details?.selection.state === "verified") {
    return { previewId, text: details.label ? `In chat · ${details.label}` : "Selected for chat", needsTap: false };
  }
  return { previewId, text: "Tap again for chat", needsTap: true };
}

function verify(projectId: string, { originId, path, proof }: PickedFeature, signal: AbortSignal, revision?: string) {
  return verifyMapFeature({ projectId, originId, path, kind: "map" }, proof, signal, revision);
}

export function useMapFeatureFocus(projectId: string | null, chat: string | null, previewId: string | null, dirty: Set<string>) {
  return useVerifiedSelection(projectId, chat, previewId, dirty, {
    verify, checking, stale, relatedFile,
  });
}
