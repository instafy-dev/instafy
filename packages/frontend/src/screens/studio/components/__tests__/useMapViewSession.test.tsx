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
  function Harness({ solo, chat, visible = true, folder = scope.folder }: {
    solo: boolean; chat: string | null; visible?: boolean; folder?: string | null;
  }) {
    bridge = useMapViewSession({ ...scope, chat, solo, folder, frameKey: 0, revoked: false,
      feature: { change, originId: folder ? "origin" : null, userGesture: () => gesture, visible },
      post, hasPositions: () => locationUsed });
    return null;
  }
  const render = (solo = true, chat: string | null = scope.chat) =>
    act(async () => root.render(<Harness solo={solo} chat={chat} />));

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
