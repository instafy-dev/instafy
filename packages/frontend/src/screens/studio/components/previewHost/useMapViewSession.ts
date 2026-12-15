import { useCallback, useLayoutEffect, useRef } from "react";
import { isRecord } from "../../../../utils/isRecord";
import { forgetMapView, readMapView, saveMapView, type MapViewScope } from "../../../../workspace/mapViewSession";
import { HOST_MESSAGE_SOURCE, HOST_MESSAGE_VERSION, parseSiteMessage } from "./hostMessages";
import { parseMapFeatureProof } from "../mapFeatureSelection";
import type { MapFeatureChange, PickedFeature } from "../useMapFeatureFocus";

type Binding = MapViewScope & { session: string; originId?: string; runtimeId?: string | null };

function freshDocument() {
  return { loaded: false, ready: false, supported: false, selections: false, confirmation: false, binding: null as Binding | null };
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
  feature?: { visible: boolean; checking?: boolean; runtimeId?: string | null; originId: string | null;
    userGesture: () => boolean; change: MapFeatureChange; onReadyChange?: (ready: boolean) => void };
}) {
  const page = useRef(freshDocument());
  const privateView = useRef(true);
  const invalidate = useRef<(() => void) | null>(null);
  const picked = useRef<PickedFeature | null>(null);
  const reload = useRef<{ previous: Binding; loaded: boolean; matched: boolean; timer: number } | null>(null);

  const finishReload = useCallback(() => {
    if (reload.current) window.clearTimeout(reload.current.timer);
    reload.current = null;
  }, []);

  const discard = useCallback(() => {
    finishReload();
    picked.current = null;
    invalidate.current?.();
    invalidate.current = null;
  }, [finishReload]);
  // The host's post function is bound to the current viewer origin. A
  // navigation within the same viewer must keep its location/follow guard.
  useLayoutEffect(() => {
    page.current = freshDocument();
    privateView.current = true;
    return discard;
  }, [frameKey, post, discard]);
  useLayoutEffect(() => {
    if (revoked && chat) forgetMapView(chat, previewId);
  }, [revoked, chat, previewId]);

  function eligible() {
    if (!solo || hasPositions()) privateView.current = false;
    const bound = page.current.binding ?? reload.current?.previous;
    if (invalidate.current && (!privateView.current || revoked || bound?.chat !== chat ||
        bound.previewId !== previewId || !feature ||
        (feature.visible && !feature.checking && (bound.folder !== folder || bound.originId !== feature.originId ||
          bound.runtimeId !== feature.runtimeId)))) {
      discard();
    }
    return privateView.current && !revoked && document.visibilityState !== "hidden";
  }

  // An in-place reload can draw a card before the new document can
  // report a tap. Only invite another tap after the live map handshake.
  function resume() {
    bindMap();
    const bound = page.current.binding;
    feature?.onReadyChange?.(Boolean(bound?.originId && privateView.current && !revoked &&
      bound.chat === chat && bound.previewId === previewId && bound.folder === folder &&
      bound.originId === feature.originId && bound.runtimeId === feature.runtimeId));
  }

  function bindMap() {
    const current = page.current;
    if (!eligible() || !chat || !folder || !current.loaded || !current.ready || !current.supported ||
        (feature && (!feature.visible || feature.checking))) return;
    if (current.binding) {
      if (reload.current?.matched && picked.current && feature) {
        finishReload();
        feature.change(previewId, picked.current, "confirm");
      }
      return;
    }
    const session = globalThis.crypto?.randomUUID?.();
    if (!session) return;
    const scope = { chat, previewId, folder };
    const originId = current.selections && feature?.originId || undefined;
    if (reload.current && (!originId || !current.confirmation)) discard();
    if (post({ source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "map-resume", session,
      view: readMapView(scope), ...(originId && { selection: true }),
      ...(reload.current?.loaded && { confirmSelection: true }) })) {
      current.binding = { ...scope, session, originId, runtimeId: feature?.runtimeId };
    }
  }

  // A slow file listing or a late chat binding may finish after the map drew.
  useLayoutEffect(() => {
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  });

  function onFrameLoad() {
    feature?.onReadyChange?.(false);
    // The first ready can precede load. Require a new layout ack in answer to
    // the host's greeting on every load, including an in-place site reload.
    if (page.current.loaded) {
      if (reload.current && !reload.current.loaded) reload.current.loaded = true;
      else discard();
      page.current = freshDocument();
    }
    page.current.loaded = true;
    page.current.supported = false;
    page.current.selections = false;
    page.current.confirmation = false;
  }

  // SitePreviewPane has already checked the frame window and its exact origin.
  function onMessage(data: unknown) {
    if (!isRecord(data) || data.source !== "instafy-map" || data.v !== HOST_MESSAGE_VERSION) return;
    const current = page.current;
    if (data.type === "map-selection" || data.type === "map-selection-reloading" || data.type === "map-selection-confirm") {
      const bound = current.binding;
      if (!feature || !bound?.originId || !isRecord(data.payload) || data.payload.session !== bound.session) return;
      const onScreen = eligible() && feature.visible && !feature.checking;
      if (!privateView.current || revoked || bound.chat !== chat || bound.previewId !== previewId) return;
      if (data.type === "map-selection-reloading") {
        if (!picked.current || !current.confirmation || reload.current) return;
        feature.change(previewId, picked.current, "suspend");
        reload.current = { previous: bound, loaded: false, matched: false, timer: window.setTimeout(discard, 30_000) };
        return;
      }
      if (data.type === "map-selection-confirm") {
        // A restored card may confirm one earlier gesture. It can never pick
        // another target or receive the old selection from Studio.
        if (!reload.current?.loaded || !current.confirmation || !picked.current ||
            reload.current.previous.session === bound.session) return;
        const proof = parseMapFeatureProof(data.payload.selection);
        const previous = picked.current.proof;
        if (!proof || proof.layerId !== previous.layerId || proof.featureId !== previous.featureId ||
            proof.configBlobOid !== previous.configBlobOid || proof.layerBlobOid !== previous.layerBlobOid) {
          discard();
          return;
        }
        // A one-shot reply may arrive while Chat hides the map. Only consume
        // it once the same page, runtime and workspace are visible again.
        reload.current.matched = true;
        resume();
        return;
      }
      if (!onScreen || !folder || bound.folder !== folder || feature.originId !== bound.originId ||
          feature.runtimeId !== bound.runtimeId) {
        if (data.payload.selection === null) discard();
        return;
      }
      if (data.payload.selection === null) {
        finishReload();
        picked.current = null;
        if (feature.userGesture()) feature.change(previewId, null);
        else invalidate.current?.();
        invalidate.current = null;
      } else if (feature.userGesture()) {
        finishReload();
        const proof = parseMapFeatureProof(data.payload.selection);
        picked.current = proof ? { originId: bound.originId, path: folder + "/map.config.json", proof } : null;
        feature.change(previewId, picked.current ?? "reselect");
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
      current.confirmation = message.supports.includes("map-selection-confirm");
      // On an in-place reload a quick map can finish before the frame load.
      if (isRecord(data.payload) && data.payload.drawn === true) current.ready = true;
    } else return;
    resume();
  }

  return { onFrameLoad, onMessage };
}
