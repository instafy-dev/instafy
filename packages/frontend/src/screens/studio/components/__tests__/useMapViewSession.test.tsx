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
  function Harness({ solo, chat }: { solo: boolean; chat: string | null }) {
    bridge = useMapViewSession({ ...scope, chat, solo, frameKey: 0, revoked: false,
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
