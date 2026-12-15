import { useVerifiedSelection } from "./useVerifiedSelection";
import { verifyMapFeature, type MapFeatureDetails, type MapFeatureProof } from "./mapFeatureSelection";

export type PickedFeature = { path: string; originId: string; proof: MapFeatureProof };
export type MapFeatureChange = (previewId: string, value: PickedFeature | "invalidate" | "reselect" | null, reload?: "suspend" | "confirm") => void;
const relatedFile = (details: MapFeatureDetails) => details.layerPath;

const checking: MapFeatureDetails = { selection: { state: "reselect" }, label: "Checking place…" };
const stale: MapFeatureDetails = { selection: { state: "reselect" }, label: "Select again" };

function verify(projectId: string, { originId, path, proof }: PickedFeature, signal: AbortSignal) {
  return verifyMapFeature({ projectId, originId, path, kind: "map" }, proof, signal);
}

export function useMapFeatureFocus(projectId: string | null, chat: string | null, previewId: string | null, dirty: Set<string>) {
  return useVerifiedSelection(projectId, chat, previewId, dirty, {
    verify, checking, stale, relatedFile,
  });
}
