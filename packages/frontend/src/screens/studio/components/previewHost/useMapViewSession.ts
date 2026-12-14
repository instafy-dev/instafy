import { useLayoutEffect, useRef } from "react";
import { isRecord } from "../../../../utils/isRecord";
import { forgetMapView, readMapView, saveMapView, type MapViewScope } from "../../../../workspace/mapViewSession";
import { HOST_MESSAGE_SOURCE, HOST_MESSAGE_VERSION, parseSiteMessage } from "./hostMessages";
import { parseMapFeatureProof } from "../mapFeatureSelection";
import type { MapFeatureChange } from "../useMapFeatureFocus";

type Binding = MapViewScope & { session: string; originId?: string };

function freshDocument() {
  return { loaded: false, ready: false, supported: false, selections: false, binding: null as Binding | null };
}

/**
 * A private map viewer gets a new origin when Studio reopens. Resume once
 * per document, only after both the controller and the frame are ready.
 * This handshake never starts a presentation or uses the site's URL/hash.
 */
export function useMapViewSession({ chat, previewId, folder, revoked, frameKey, post, solo, hasPositions, feature }: {
  chat: string | null;
  previewId: string;
  /** Present only for the live, visible map whose exact config was listed. */
  folder: string | null;
  revoked: boolean;
  frameKey: number;
  post: (message: unknown) => boolean;
  solo: boolean;
  hasPositions: () => boolean;
  feature?: { visible: boolean; originId: string | null; userGesture: () => boolean; change: MapFeatureChange };
}) {
  const page = useRef(freshDocument());
  const privateView = useRef(true);
  const invalidate = useRef<(() => void) | null>(null);
  // The host's post function is bound to the current viewer origin. A
  // navigation within the same viewer must keep its location/follow guard.
  useLayoutEffect(() => {
    page.current = freshDocument();
    privateView.current = true;
    return () => { invalidate.current?.(); invalidate.current = null; };
  }, [frameKey, post]);
  useLayoutEffect(() => {
    if (revoked && chat) forgetMapView(chat, previewId);
  }, [revoked, chat, previewId]);

  function eligible() {
    if (!solo || hasPositions()) privateView.current = false;
    const bound = page.current.binding;
    if (invalidate.current && (!privateView.current || revoked || bound?.chat !== chat ||
        (feature?.visible && (bound?.folder !== folder || bound?.originId !== feature.originId)))) {
      invalidate.current();
      invalidate.current = null;
    }
    return privateView.current && !revoked && document.visibilityState !== "hidden";
  }

  function resume() {
    const current = page.current;
    if (!eligible() || !chat || !folder || !current.loaded || !current.ready || !current.supported || current.binding) return;
    const session = globalThis.crypto?.randomUUID?.();
    if (!session) return;
    const scope = { chat, previewId, folder };
    const originId = current.selections && feature?.originId || undefined;
    if (post({ source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "map-resume", session,
      view: readMapView(scope), ...(originId && { selection: true }) })) {
      current.binding = { ...scope, session, originId };
    }
  }

  // A slow file listing or a late chat binding may finish after the map drew.
  useLayoutEffect(() => {
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  });

  function onFrameLoad() {
    // The first ready can precede load. Require a new layout ack in answer to
    // the host's greeting on every load, including an in-place site reload.
    if (page.current.loaded) {
      invalidate.current?.();
      invalidate.current = null;
      page.current = freshDocument();
    }
    page.current.loaded = true;
    page.current.supported = false;
    page.current.selections = false;
  }

  // SitePreviewPane has already checked the frame window and its exact origin.
  function onMessage(data: unknown) {
    if (!isRecord(data) || data.source !== "instafy-map" || data.v !== HOST_MESSAGE_VERSION) return;
    const current = page.current;
    if (data.type === "map-selection") {
      const bound = current.binding;
      if (!feature?.visible || !bound?.originId || !eligible() || bound.chat !== chat || bound.previewId !== previewId ||
          bound.folder !== folder || feature.originId !== bound.originId || !isRecord(data.payload) ||
          data.payload.session !== bound.session) return;
      if (data.payload.selection === null) {
        if (feature.userGesture()) feature.change(previewId, null);
        else invalidate.current?.();
        invalidate.current = null;
      } else if (feature.userGesture()) {
        const proof = parseMapFeatureProof(data.payload.selection);
        feature.change(previewId, proof ? { originId: bound.originId, path: folder + "/map.config.json", proof } : "reselect");
        invalidate.current = () => feature.change(previewId, "invalidate");
      }
      return;
    }
    if (data.type === "map-view") {
      const bound = current.binding;
      if (bound && eligible() && bound.chat === chat && bound.previewId === previewId && bound.folder === folder &&
        isRecord(data.payload) && data.payload.session === bound.session) {
        saveMapView({ chat, previewId, folder }, data.payload.view);
      }
      return;
    }
    if (data.type === "ready") current.ready = true;
    else if (data.type === "layout-ack") {
      const message = parseSiteMessage(data);
      if (message?.type !== "layout-ack" || !message.supports.includes("map-resume")) return;
      current.supported = true;
      current.selections = message.supports.includes("map-selection");
      // On an in-place reload a quick map can finish before the frame load.
      if (isRecord(data.payload) && data.payload.drawn === true) current.ready = true;
    } else return;
    resume();
  }

  return { onFrameLoad, onMessage };
}
