// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMapView } from "../../../../workspace/mapViewSession";
import { useMapViewSession } from "../previewHost/useMapViewSession";

const scope = { chat: 'controller:["me","project","chat"]', previewId: "preview-1", folder: "sites/port" };
const view = { camera: [-8.615, 41.148, 14.5, 24, 32], off: [1594549985], on: [] };
const ready = { source: "instafy-map", v: 1, type: "ready" };
const ack = { ...ready, type: "layout-ack", payload: { supports: ["map-resume"], drawn: true } };
const update = (session: string) => ({ ...ready, type: "map-view", payload: { session, view } });

describe("map view handshake", () => {
  let root: Root;
  let bridge: ReturnType<typeof useMapViewSession>;
  const post = vi.fn<(message: unknown) => boolean>().mockReturnValue(true);
  const sent = () => post.mock.calls.map(([message]) => (message as { session: string }).session);
  let locationUsed = false;
  const change = vi.fn();
  let gesture = false;
  function Harness({ solo, chat, visible = true, folder = scope.folder, checking, runtimeId, revoked = false }: {
    solo: boolean; chat: string | null; visible?: boolean; folder?: string | null;
    checking?: boolean; runtimeId?: string; revoked?: boolean;
  }) {
    bridge = useMapViewSession({ ...scope, chat, solo, folder, frameKey: 0, revoked,
      feature: { change, checking, runtimeId, originId: folder ? "origin" : null, userGesture: () => gesture, visible },
      post, hasPositions: () => locationUsed });
    return null;
  }
  const render = (solo = true, chat: string | null = scope.chat) =>
    act(async () => root.render(<Harness solo={solo} chat={chat} />));
  const proof = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
  const optedIn = { ...ack, payload: { drawn: true, supports: ["map-resume", "map-selection", "map-selection-confirm"] } };
  const message = (type: string, session: string, selection?: unknown) =>
    bridge.onMessage({ ...ready, type, payload: { session, selection } });
  const beginReload = async () => {
    await render();
    bridge.onFrameLoad();
    bridge.onMessage(optedIn);
    gesture = true;
    message("map-selection", sent()[0], proof);
    gesture = false;
    message("map-selection-reloading", sent()[0]);
    expect(change).toHaveBeenLastCalledWith(scope.previewId, change.mock.calls[0][1], "suspend");
    bridge.onFrameLoad();
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.createElement("div"));
    sessionStorage.clear();
    post.mockClear();
    change.mockClear();
    gesture = false;
    locationUsed = false;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    sessionStorage.clear();
  });

  it("waits for the chat and an opted-in document, including a fast second load", async () => {
    await render(true, null);
    bridge.onFrameLoad();
    bridge.onMessage(ack);
    expect(post).not.toHaveBeenCalled();
    await render();
    expect(post).toHaveBeenCalledTimes(1);
    const first = sent()[0];
    bridge.onMessage(ready);
    bridge.onFrameLoad();
    bridge.onMessage({ ...ack, payload: { supports: ["ready"], drawn: true } });
    bridge.onMessage(update(first));
    expect(post).toHaveBeenCalledTimes(1);
    expect(readMapView(scope)).toBeNull();
    bridge.onMessage(ack);
    expect(post).toHaveBeenCalledTimes(2);
    bridge.onMessage(update(sent()[1]));
    expect(readMapView(scope)).toEqual(view);
  });

  it("confirms the original gesture once across a soft reload without sharing its identifiers", async () => {
    await beginReload();
    bridge.onMessage(optedIn);
    const [old, fresh] = sent();
    expect(fresh).not.toBe(old);
    expect(post.mock.calls[1][0]).toEqual({
      source: "instafy-host", v: 1, type: "map-resume", session: fresh, view: null,
      selection: true, confirmSelection: true,
    });
    message("map-selection-confirm", old, proof);
    expect(change).toHaveBeenCalledTimes(2);
    message("map-selection-confirm", fresh, proof);
    expect(change.mock.calls[2][1]).toBe(change.mock.calls[0][1]);
    expect(change.mock.calls[2][2]).toBe("confirm");
    message("map-selection-confirm", fresh, proof);
    expect(change).toHaveBeenCalledTimes(3);
    expect(sessionStorage.length).toBe(0);
    bridge.onFrameLoad();
    expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
  });

  it.each(["same", "dismissed", "revoked", "replaced", "other folder"])(
    "holds an in-flight reply while Chat hides the map and rechecks on return (%s)", async outcome => {
      await beginReload();
      bridge.onMessage(optedIn);
      const session = sent()[1];
      await act(async () => root.render(<Harness solo chat={scope.chat} visible={false} folder={null} />));
      message("map-selection-confirm", session, proof);
      gesture = true;
      message("map-selection", session, { ...proof, layerId: "cafes" });
      expect(change).toHaveBeenCalledTimes(2);
      if (outcome === "dismissed") message("map-selection", session, null);
      await act(async () => root.render(<Harness solo chat={scope.chat} checking folder={null} revoked={outcome === "revoked"} />));
      expect(change.mock.calls.some(call => call[2] === "confirm")).toBe(false);
      await act(async () => root.render(<Harness solo chat={scope.chat}
        folder={outcome === "other folder" ? "sites/other" : scope.folder}
        runtimeId={outcome === "replaced" ? "replacement" : undefined} />));
      await render();
      if (outcome === "same") expect(change).toHaveBeenLastCalledWith(scope.previewId, change.mock.calls[0][1], "confirm");
      else expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
      expect(change).toHaveBeenCalledTimes(3);
    });

  it.each([null, { ...proof, layerId: "cafes" }, { ...proof, featureId: "other" },
    { ...proof, configBlobOid: "c".repeat(40) }, { ...proof, layerBlobOid: "c".repeat(40) }])(
    "rejects a missing or different restored card %#", async other => {
      await beginReload();
      bridge.onMessage(optedIn);
      message("map-selection-confirm", sent()[1], other);
      message("map-selection-confirm", sent()[1], proof);
      expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
    });

  it("discards a pending gesture on lost capability or timeout", async () => {
    vi.useFakeTimers();
    try {
      await beginReload();
      bridge.onMessage(ack);
      expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
      expect(post.mock.calls[1][0]).not.toHaveProperty("confirmSelection");
      bridge.onFrameLoad();
      bridge.onMessage(optedIn);
      gesture = true;
      message("map-selection", sent()[2], proof);
      message("map-selection-reloading", sent()[2]);
      bridge.onFrameLoad();
      bridge.onMessage(optedIn);
      vi.advanceTimersByTime(30_001);
      message("map-selection-confirm", sent()[3], proof);
      expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
    } finally { vi.useRealTimers(); }
  });

  it("binds feature picks to an opted-in document, gesture, and the verified folder only", async () => {
    await render();
    bridge.onFrameLoad();
    bridge.onMessage(ack);
    const proof = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
    const select = (session: string, selection: unknown = proof) =>
      bridge.onMessage({ ...ready, type: "map-selection", payload: { session, selection } });
    gesture = true;
    select(sent()[0]);
    bridge.onFrameLoad();
    bridge.onMessage({ ...ack, payload: { ...ack.payload, supports: ["map-resume", "map-selection"] } });
    expect(post.mock.calls[1][0]).toMatchObject({ selection: true });
    select(sent()[0]);
    gesture = false;
    select(sent()[1]);
    expect(change).not.toHaveBeenCalled();
    gesture = true;
    select(sent()[1], { ...proof, path: "other", name: "untrusted" });
    expect(change).toHaveBeenLastCalledWith(scope.previewId, "reselect");
    select(sent()[1]);
    expect(change).toHaveBeenLastCalledWith(scope.previewId, { originId: "origin", path: "sites/port/map.config.json", proof });
    select(sent()[1], null);
    expect(change).toHaveBeenLastCalledWith(scope.previewId, null);
    select(sent()[1]);
    bridge.onFrameLoad();
    expect(change).toHaveBeenLastCalledWith(scope.previewId, "invalidate");
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps a pick while Chat hides the map but invalidates it once when the visible map loses verification", async () => {
    await render();
    bridge.onFrameLoad();
    bridge.onMessage({ ...ack, payload: { ...ack.payload, supports: ["map-resume", "map-selection"] } });
    const proof = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
    gesture = true;
    bridge.onMessage({ ...ready, type: "map-selection", payload: { session: sent()[0], selection: proof } });
    expect(change).toHaveBeenCalledExactlyOnceWith(scope.previewId, { originId: "origin", path: "sites/port/map.config.json", proof });
    change.mockClear();

    const unverified = (visible: boolean) => act(async () =>
      root.render(<Harness solo chat={scope.chat} visible={visible} folder={null} />));
    await unverified(false);
    expect(change).not.toHaveBeenCalled();
    await unverified(true);
    await unverified(true);
    expect(change).toHaveBeenCalledExactlyOnceWith(scope.previewId, "invalidate");
  });

  it.each(["location", "follow"])("stops accepting updates after %s, even on an in-place reload", async kind => {
    await render();
    bridge.onFrameLoad();
    bridge.onMessage(ack);
    const first = sent()[0];
    if (kind === "location") locationUsed = true;
    else await render(false);
    bridge.onMessage(update(first));
    locationUsed = false;
    await render();
    bridge.onMessage(update(first));
    bridge.onFrameLoad();
    bridge.onMessage(ack);
    expect(post).toHaveBeenCalledTimes(1);
    expect(readMapView(scope)).toBeNull();
  });
});
