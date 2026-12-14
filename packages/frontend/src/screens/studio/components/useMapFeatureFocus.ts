import { useCallback, useLayoutEffect, useState } from "react";
import { filesOwnRevisions } from "./filesVersioning";
import { verifyMapFeature, type MapFeatureDetails, type MapFeatureProof } from "./mapFeatureSelection";

type PickedFeature = { path: string; originId: string; proof: MapFeatureProof };
export type MapFeatureChange = (previewId: string, value: PickedFeature | "invalidate" | "reselect" | null) => void;

const checking: MapFeatureDetails = { selection: { state: "reselect" }, label: "Checking place…" };
const stale: MapFeatureDetails = { selection: { state: "reselect" }, label: "Select again" };

/** A phone can return to Chat without closing the map. Keep a pick only for
 * that active resource and chat, outside the persisted layout and picker. */
export function useMapFeatureFocus(projectId: string | null, chat: string | null, previewId: string | null, dirty: Set<string>) {
  const key = projectId && chat && previewId ? JSON.stringify([projectId, chat, previewId]) : null;
  const [focus, setFocus] = useState<{ key: string; pick?: PickedFeature; details: MapFeatureDetails } | null>(null);
  const clear = useCallback(() => setFocus(null), []);
  const change = useCallback<MapFeatureChange>((id, next) => {
    if (!key || id !== previewId) return;
    if (next === "invalidate") setFocus(current => current?.key === key ? { key, details: stale } : current);
    else if (!next) clear();
    else setFocus(next === "reselect" ? { key, details: stale } : { key, pick: next, details: checking });
  }, [clear, key, previewId]);

  const current = focus?.key === key ? focus : null;
  const pick = current?.pick;
  const layerPath = current?.details.layerPath;
  const unsaved = Boolean(pick && (dirty.has(pick.path) || (layerPath && dirty.has(layerPath))));
  useLayoutEffect(() => {
    if (focus && focus.key !== key) clear();
    else if (unsaved && key) setFocus({ key, details: stale });
  }, [clear, focus, key, unsaved]);

  useLayoutEffect(() => {
    if (!projectId || !key || !pick || unsaved) return;
    const { originId, path, proof } = pick;
    let controller: AbortController | undefined;
    const check = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // Suspend the previous hint while rechecking. A delayed response may
      // never replace a more recent click, or revive a stale selection.
      setFocus(prev => prev?.pick === pick && prev.details !== checking ? { ...prev, details: checking } : prev);
      void verifyMapFeature({ projectId, originId, path, kind: "map" }, proof, signal).then(details => {
        if (!signal.aborted) setFocus(prev => prev?.pick === pick ? { ...prev, details } : prev);
      }, () => {
        if (!signal.aborted) setFocus(prev => prev?.pick === pick ? { key, details: stale } : prev);
      });
    };
    check();
    const unsubscribe = filesOwnRevisions().subscribe(commit => {
      if (commit.projectId === projectId && commit.originId === originId) check();
    });
    function received(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.kind === "workspace.commit" && detail.projectId === projectId && detail.data?.originId === originId) check();
    }
    window.addEventListener("instafy:workspace-commit", received);
    return () => {
      controller?.abort();
      unsubscribe();
      window.removeEventListener("instafy:workspace-commit", received);
    };
  }, [key, projectId, pick, unsaved]);

  return { details: unsaved ? stale : current?.details, change, clear };
}
