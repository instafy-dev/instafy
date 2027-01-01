// @vitest-environment jsdom

import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpScreencastViewer } from "../CdpScreencastViewer";

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  listeners = new Map<string, Set<(event: Event & { data?: unknown }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event & { data?: unknown }) => void) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  send(value: string) {
    this.sent.push(value);
  }

  close() {
    this.readyState = 3;
  }

  emit(type: string, event: Event & { data?: unknown } = new Event(type)) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];

  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }

  observe() {}
  disconnect() {}

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function bitmap(width = 2, height = 1): ImageBitmap {
  return {
    width,
    height,
    close: vi.fn(),
  } as unknown as ImageBitmap;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function emitFrame(socket: FakeWebSocket, frameId: number) {
  socket.emit(
    "message",
    Object.assign(new Event("message"), {
      data: JSON.stringify({
        type: "frame",
        frameId,
        data: "YQ==",
        metadata: {},
      }),
    }),
  );
}

function emitInputReady(socket: FakeWebSocket | undefined) {
  if (!socket) {
    throw new Error("Expected a Shared Browser input socket.");
  }
  socket.emit(
    "message",
    Object.assign(new Event("message"), {
      data: JSON.stringify({
        type: "ready",
        pageId: "PAGE",
        width: 640,
        height: 360,
        dpr: 1,
        deviceWidth: 640,
        deviceHeight: 360,
      }),
    }),
  );
}

/** The origin's answer to a resize it took: the page has that size now. */
function answerResizes(socket: FakeWebSocket) {
  for (const sent of socket.sent.map((value) => JSON.parse(value))) {
    if (sent.type !== "resize") continue;
    socket.emit(
      "message",
      Object.assign(new Event("message"), {
        data: JSON.stringify({
          type: "viewport",
          pageId: "PAGE",
          width: sent.width,
          height: sent.height,
          dpr: sent.dpr,
          deviceWidth: Math.round(sent.width * sent.dpr),
          deviceHeight: Math.round(sent.height * sent.dpr),
        }),
      }),
    );
  }
}

function socketsMatching(path: string): FakeWebSocket[] {
  return FakeWebSocket.instances.filter((socket) => socket.url.includes(path));
}

describe("CdpScreencastViewer", () => {
  let host: HTMLDivElement;
  let root: Root;
  const drawImage = vi.fn();
  let canvasRect: DOMRect;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    FakeWebSocket.instances = [];
    FakeResizeObserver.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 1280, height: 720, close: vi.fn() }),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    canvasRect = {
      left: 0,
      top: 0,
      width: 640,
      height: 360,
    } as DOMRect;
    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(
      () => canvasRect,
    );
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    drawImage.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("paces hidden frames only after the first paint and immediately releases the next picture on return", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onConnected = vi.fn();
    const onTransportError = vi.fn();
    const show = (active: boolean, connectionGeneration = 1) => act(async () => root.render(
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={connectionGeneration}
        active={active}
        inputEnabled={false}
        onConnected={onConnected}
        onDisconnected={vi.fn()}
        onTransportError={onTransportError}
      />,
    ));
    await show(false);
    const socket = FakeWebSocket.instances[0];
    const acks = () => socket.sent.map((raw) => JSON.parse(raw).frameId);
    await act(async () => {
      emitInputReady(socket);
      emitFrame(socket, 1);
    });
    expect(onConnected).toHaveBeenCalledOnce();
    expect(acks()).toEqual([1]);
    await act(async () => emitFrame(socket, 2));
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(acks()).toEqual([1]);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(acks()).toEqual([1, 2]);

    await act(async () => emitFrame(socket, 3));
    await show(true);
    expect(acks()).toEqual([1, 2, 3]);
    await act(async () => emitFrame(socket, 4));
    expect(acks()).toEqual([1, 2, 3, 4]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await show(false);
    await act(async () => emitFrame(socket, 5));
    await show(true, 2);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(acks()).toEqual([1, 2, 3, 4]);
    expect(FakeWebSocket.instances[1].sent).toHaveLength(0);
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it("acks a frame only after it has been decoded and painted", async () => {
    const messagesAtConnect: unknown[] = [];
    const onConnected = vi.fn(() => {
      messagesAtConnect.push(
        ...(FakeWebSocket.instances[0]?.sent.map((value) => JSON.parse(value)) ?? []),
      );
    });
    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast?token=secret"
          connectionGeneration={0}
          active
          inputEnabled
          onConnected={onConnected}
          onDisconnected={vi.fn()}
          onTransportError={vi.fn()}
        />,
      );
    });

    const socket = FakeWebSocket.instances[0];
    expect(socket.url).not.toContain("token=secret&token");
    await act(async () => {
      socket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "ready",
            pageId: "PAGE",
            width: 640,
            height: 360,
            dpr: 2,
            deviceWidth: 1280,
            deviceHeight: 720,
          }),
        }),
      );
      socket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "frame",
            frameId: 9,
            data: "YQ==",
            metadata: {},
          }),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onConnected).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledOnce();
    expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "ack",
      frameId: 9,
    });
    expect(socket.sent.map((value) => JSON.parse(value))).not.toContainEqual(
      expect.objectContaining({ type: "resize" }),
    );
    expect(messagesAtConnect).toContainEqual({ type: "ack", frameId: 9 });
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    );
    expect(canvas?.classList.contains("object-contain")).toBe(true);
    expect(canvas?.dataset.remoteContentWidth).toBe("1280");
    expect(canvas?.dataset.remoteContentHeight).toBe("720");
  });

  it("does not open a disposable StrictMode renderer connection", async () => {
    await act(async () => {
      root.render(
        <StrictMode>
          <CdpScreencastViewer
            wsUrl="wss://runtime.test/browser/screencast"
            connectionGeneration={0}
            active
            inputEnabled={false}
            onConnected={vi.fn()}
            onDisconnected={vi.fn()}
            onTransportError={vi.fn()}
          />
        </StrictMode>,
      );
      await Promise.resolve();
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]?.readyState).toBe(FakeWebSocket.OPEN);
  });

  it("uses decoded pixels instead of spectator-local viewport metadata", async () => {
    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast"
          connectionGeneration={0}
          active
          inputEnabled={false}
          onConnected={vi.fn()}
          onDisconnected={vi.fn()}
          onTransportError={vi.fn()}
        />,
      );
    });
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    )!;

    await act(async () => {
      FakeWebSocket.instances[0]?.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "viewport",
            pageId: "PAGE",
            width: 390,
            height: 844,
            dpr: 1,
            deviceWidth: 390,
            deviceHeight: 844,
          }),
        }),
      );
      emitFrame(FakeWebSocket.instances[0], 1);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(canvas.getBoundingClientRect()).toMatchObject({ width: 640, height: 360 });
    expect(canvas.dataset.remoteContentWidth).toBe("1280");
    expect(canvas.dataset.remoteContentHeight).toBe("720");
  });

  it("does not let a late older decode overwrite a newer painted frame", async () => {
    const firstDecode = deferred<ImageBitmap>();
    const secondDecode = deferred<ImageBitmap>();
    const firstBitmap = bitmap(2, 1);
    const secondBitmap = bitmap(3, 2);
    vi.mocked(window.createImageBitmap)
      .mockImplementationOnce(() => firstDecode.promise)
      .mockImplementationOnce(() => secondDecode.promise);

    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast"
          connectionGeneration={0}
          active
          inputEnabled
          onConnected={vi.fn()}
          onDisconnected={vi.fn()}
          onTransportError={vi.fn()}
        />,
      );
    });
    const socket = FakeWebSocket.instances[0];

    await act(async () => {
      emitFrame(socket, 1);
      emitFrame(socket, 2);
      secondDecode.resolve(secondBitmap);
      await secondDecode.promise;
    });
    expect(drawImage).toHaveBeenCalledOnce();
    expect(drawImage.mock.calls[0]?.[0]).toBe(secondBitmap);
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    )!;
    expect(canvas.dataset.remoteContentWidth).toBe("3");
    expect(canvas.dataset.remoteContentHeight).toBe("2");

    await act(async () => {
      firstDecode.resolve(firstBitmap);
      await firstDecode.promise;
    });
    expect(drawImage).toHaveBeenCalledOnce();
    expect(canvas.dataset.remoteContentWidth).toBe("3");
    expect(canvas.dataset.remoteContentHeight).toBe("2");
    expect(firstBitmap.close).toHaveBeenCalledOnce();
    expect(secondBitmap.close).toHaveBeenCalledOnce();
    expect(socket.sent.map((value) => JSON.parse(value))).toEqual(
      expect.arrayContaining([
        { type: "ack", frameId: 1 },
        { type: "ack", frameId: 2 },
      ]),
    );
  });

  it("does not let a disposed connection paint over its replacement", async () => {
    const oldDecode = deferred<ImageBitmap>();
    const newDecode = deferred<ImageBitmap>();
    const oldBitmap = bitmap(2, 1);
    const newBitmap = bitmap(4, 3);
    vi.mocked(window.createImageBitmap)
      .mockImplementationOnce(() => oldDecode.promise)
      .mockImplementationOnce(() => newDecode.promise);
    const renderViewer = (wsUrl: string) => (
      <CdpScreencastViewer
        wsUrl={wsUrl}
        connectionGeneration={0}
        active
        inputEnabled
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );

    await act(async () => root.render(renderViewer("wss://runtime.test/old")));
    emitFrame(FakeWebSocket.instances[0], 1);

    await act(async () => root.render(renderViewer("wss://runtime.test/new")));
    const newSocket = FakeWebSocket.instances[1];
    await act(async () => {
      emitFrame(newSocket, 2);
      newDecode.resolve(newBitmap);
      await newDecode.promise;
    });
    expect(drawImage).toHaveBeenCalledOnce();
    expect(drawImage.mock.calls[0]?.[0]).toBe(newBitmap);

    await act(async () => {
      oldDecode.resolve(oldBitmap);
      await oldDecode.promise;
    });
    expect(drawImage).toHaveBeenCalledOnce();
    expect(oldBitmap.close).toHaveBeenCalledOnce();
    expect(newBitmap.close).toHaveBeenCalledOnce();
  });

  it("reopens identical renderer and input URLs when the connection generation changes", async () => {
    const renderViewer = (connectionGeneration: number) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast?token=same-grant"
        inputWsUrl="wss://runtime.test/browser/input?token=same-grant"
        inputAvailable
        connectionGeneration={connectionGeneration}
        active
        inputEnabled
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );

    await act(async () => root.render(renderViewer(0)));
    expect(FakeWebSocket.instances).toHaveLength(2);
    const [firstRenderer] = socketsMatching("/browser/screencast");
    const [firstInput] = socketsMatching("/browser/input");
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    )!;
    expect(canvas.dataset.inputReady).toBe("false");
    await act(async () => {
      emitInputReady(firstInput);
    });
    expect(canvas.dataset.inputReady).toBe("true");

    await act(async () => root.render(renderViewer(0)));
    expect(FakeWebSocket.instances).toHaveLength(2);

    await act(async () => root.render(renderViewer(1)));
    expect(FakeWebSocket.instances).toHaveLength(4);
    const [, secondRenderer] = socketsMatching("/browser/screencast");
    const [, secondInput] = socketsMatching("/browser/input");
    expect(canvas.dataset.inputReady).toBe("false");
    expect(firstRenderer?.readyState).toBe(3);
    expect(firstInput?.readyState).toBe(3);
    expect(secondRenderer?.url).toBe(firstRenderer?.url);
    expect(secondInput?.url).toBe(firstInput?.url);
    await act(async () => {
      emitInputReady(secondInput);
    });
    expect(canvas.dataset.inputReady).toBe("true");
  });

  it("does not reuse readiness when the same input target returns", async () => {
    const renderViewer = (inputAvailable: boolean) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        inputWsUrl="wss://runtime.test/browser/input?token=same-grant"
        inputAvailable={inputAvailable}
        connectionGeneration={0}
        active
        inputEnabled
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );

    await act(async () => root.render(renderViewer(true)));
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    )!;
    const [firstInput] = socketsMatching("/browser/input");
    await act(async () => {
      emitInputReady(firstInput);
    });
    expect(canvas.dataset.inputReady).toBe("true");

    await act(async () => root.render(renderViewer(false)));
    expect(canvas.dataset.inputReady).toBe("false");
    await act(async () => root.render(renderViewer(true)));
    expect(canvas.dataset.inputReady).toBe("false");

    const [, secondInput] = socketsMatching("/browser/input");
    await act(async () => {
      emitInputReady(secondInput);
    });
    expect(canvas.dataset.inputReady).toBe("true");
  });

  // Seen Oct 30: a chat's Browser view moved its picture between two tabs
  // three times in a fifth of a second. The browser allows each viewer two
  // picture streams, and counts one it closed until it has set it up, so it
  // refused the third; the view then gave up its picture for another viewer
  // that showed nothing. A picture the view asks for right after it closed
  // its last one, and that ends before it said anything, is asked for once
  // more a second later.
  describe("a picture refused right after the view moved it to another tab", () => {
    const viewer = (page: string, callbacks: { onConnected: () => void; onDisconnected: () => void; onTransportError: () => void }) => (
      <CdpScreencastViewer
        wsUrl={`wss://runtime.test/browser/screencast?pageId=${page}`}
        connectionGeneration={0}
        active
        inputEnabled={false}
        {...callbacks}
      />
    );
    const refuse = (socket: FakeWebSocket) => {
      socket.readyState = 3;
      socket.emit("error");
      socket.emit("close", Object.assign(new Event("close"), { code: 1006, reason: "" }));
    };
    const answer = async (socket: FakeWebSocket) => {
      socket.emit("message", Object.assign(new Event("message"), {
        data: JSON.stringify({ type: "ready", pageId: "PAGE", width: 640, height: 360, dpr: 1, deviceWidth: 640, deviceHeight: 360 }),
      }));
      emitFrame(socket, 1);
      await Promise.resolve();
      await Promise.resolve();
    };

    it("is asked for once more a second later, and the view never counts it as failed", async () => {
      vi.useFakeTimers();
      const callbacks = { onConnected: vi.fn(), onDisconnected: vi.fn(), onTransportError: vi.fn() };
      await act(async () => root.render(viewer("OTHER", callbacks)));
      await act(async () => root.render(viewer("CHAT", callbacks)));
      expect(socketsMatching("pageId=OTHER")[0]?.readyState).toBe(3);
      await act(async () => refuse(socketsMatching("pageId=CHAT")[0]!));
      expect(callbacks.onTransportError).not.toHaveBeenCalled();
      expect(callbacks.onDisconnected).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(999); });
      expect(socketsMatching("pageId=CHAT")).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      const asked = socketsMatching("pageId=CHAT");
      expect(asked).toHaveLength(2);
      await act(async () => answer(asked[1]!));
      expect(callbacks.onConnected).toHaveBeenCalledOnce();
      expect(callbacks.onTransportError).not.toHaveBeenCalled();
      expect(callbacks.onDisconnected).not.toHaveBeenCalled();
    });

    it("counts as failed when it is refused again, as the view's first picture does at once", async () => {
      vi.useFakeTimers();
      const callbacks = { onConnected: vi.fn(), onDisconnected: vi.fn(), onTransportError: vi.fn() };
      await act(async () => root.render(viewer("CHAT", callbacks)));
      // The view's first picture: no stream of this view to wait out.
      await act(async () => refuse(socketsMatching("pageId=CHAT")[0]!));
      expect(callbacks.onTransportError).toHaveBeenCalledWith("Shared Browser renderer connection failed.", true);
      expect(callbacks.onDisconnected).toHaveBeenCalledWith({ connected: false, reason: "WebSocket closed (1006)" });

      await act(async () => root.render(viewer("OTHER", callbacks)));
      callbacks.onTransportError.mockClear();
      callbacks.onDisconnected.mockClear();
      await act(async () => root.render(viewer("CHAT", callbacks)));
      await act(async () => refuse(socketsMatching("pageId=CHAT")[1]!));
      expect(callbacks.onTransportError).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await act(async () => refuse(socketsMatching("pageId=CHAT")[2]!));
      expect(callbacks.onTransportError).toHaveBeenCalledOnce();
      expect(callbacks.onDisconnected).toHaveBeenCalledOnce();
      expect(callbacks.onConnected).not.toHaveBeenCalled();
    });
  });

  it("fails closed when the socket never produces a ready message or frame", async () => {
    vi.useFakeTimers();
    const onTransportError = vi.fn();
    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast"
          connectionGeneration={0}
          active
          inputEnabled
          onConnected={vi.fn()}
          onDisconnected={vi.fn()}
          onTransportError={onTransportError}
        />,
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    expect(onTransportError).toHaveBeenCalledWith(
      "Shared Browser renderer did not produce its first frame.",
      true,
    );
    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);
  });

  it("dedupes observer resizes and ignores a hidden mounted surface", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast"
          connectionGeneration={0}
          inputWsUrl="wss://runtime.test/browser/input"
          inputAvailable
          inputAuthorityKey="human:owner"
          active
          inputEnabled
          onConnected={vi.fn()}
          onDisconnected={vi.fn()}
          onTransportError={vi.fn()}
        />,
      );
    });
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => {
      emitInputReady(inputSocket);
    });

    canvasRect = { ...canvasRect, width: 800 } as DOMRect;
    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toEqual([{ type: "resize", width: 800, height: 360, dpr: 1 }]);

    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toHaveLength(1);

    canvasRect = { ...canvasRect, width: 0, height: 0 } as DOMRect;

    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });

    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toHaveLength(1);
  });

  it("keeps frames active while locking and restoring human transport input", async () => {
    const renderViewer = (inputEnabled: boolean) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={0}
        inputWsUrl="wss://runtime.test/browser/input"
        inputAvailable
        active
        inputEnabled={inputEnabled}
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );
    await act(async () => root.render(renderViewer(true)));
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => {
      inputSocket.emit("open");
      inputSocket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "ready",
            pageId: "PAGE",
            width: 640,
            height: 360,
            dpr: 1,
            deviceWidth: 640,
            deviceHeight: 360,
          }),
        }),
      );
    });
    const canvas = host.querySelector<HTMLCanvasElement>(
      '[data-testid="shared-browser-cdp-screencast"]',
    )!;

    canvas.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "a", code: "KeyA" }),
    );
    expect(inputSocket.sent.map((value) => JSON.parse(value))).toContainEqual(
      expect.objectContaining({ type: "key", key: "a" }),
    );

    const sentBeforeLock = inputSocket.sent.length;
    await act(async () => root.render(renderViewer(false)));
    expect(canvas.dataset.active).toBe("true");
    expect(canvas.dataset.inputEnabled).toBe("false");
    expect(canvas.tabIndex).toBe(-1);
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "b", code: "KeyB" }),
    );
    expect(inputSocket.sent).toHaveLength(sentBeforeLock);

    await act(async () => root.render(renderViewer(true)));
    canvas.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "c", code: "KeyC" }),
    );
    expect(inputSocket.sent.map((value) => JSON.parse(value))).toContainEqual(
      expect.objectContaining({ type: "key", key: "c" }),
    );
    expect(canvas.tabIndex).toBe(0);
  });

  it("does not duplicate the viewport override when an authoritative input socket opens", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <CdpScreencastViewer
          wsUrl="wss://runtime.test/browser/screencast"
          connectionGeneration={0}
          inputWsUrl="wss://runtime.test/browser/input"
          inputAvailable
          inputAuthorityKey="human:owner"
          active
          inputEnabled
          onConnected={vi.fn()}
          onDisconnected={vi.fn()}
          onTransportError={vi.fn()}
        />,
      );
    });
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => {
      inputSocket.emit("open");
      inputSocket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "ready",
            pageId: "PAGE",
            width: 640,
            height: 360,
            dpr: 1,
            deviceWidth: 640,
            deviceHeight: 360,
          }),
        }),
      );
      FakeResizeObserver.instances[0]?.trigger();
      vi.advanceTimersByTime(120);
    });

    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toEqual([]);
  });

  // Local drive, Oct 29: after a check at phone size, the remote page stayed
  // phone-sized on the desktop, a narrow column in the middle. The resize
  // came while this view could not drive, and the same driver's return sent
  // nothing.
  it("sends the size the view has now when the same driver gets its input back", async () => {
    vi.useFakeTimers();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const renderViewer = (active: boolean, inputEnabled: boolean) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={0}
        inputWsUrl="wss://runtime.test/browser/input"
        inputAvailable
        inputAuthorityKey="human:owner"
        active={active}
        inputEnabled={inputEnabled}
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );
    canvasRect = { ...canvasRect, width: 375, height: 640 } as DOMRect;
    await act(async () => root.render(renderViewer(true, true)));
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => {
      inputSocket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({ type: "ready", pageId: "PAGE", width: 375, height: 640, dpr: 1, deviceWidth: 375, deviceHeight: 640 }),
        }),
      );
    });
    const resizes = () =>
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize");
    expect(resizes()).toEqual([]);

    // The window grows back to a desktop while this view cannot drive.
    await act(async () => root.render(renderViewer(true, false)));
    canvasRect = { ...canvasRect, width: 1024, height: 600 } as DOMRect;
    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(resizes()).toEqual([]);

    // Its input comes back, for the same driver: the page gets the new size.
    await act(async () => root.render(renderViewer(true, true)));
    expect(resizes()).toEqual([{ type: "resize", width: 1024, height: 600, dpr: 1 }]);
    await act(async () => answerResizes(inputSocket));

    // Off screen and back, nothing changed: nothing is sent again.
    await act(async () => root.render(renderViewer(false, true)));
    await act(async () => root.render(renderViewer(true, true)));
    expect(resizes()).toHaveLength(1);

    // Resized while off screen: shown again, the page follows.
    await act(async () => root.render(renderViewer(false, true)));
    canvasRect = { ...canvasRect, width: 1280, height: 720 } as DOMRect;
    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(resizes()).toHaveLength(1);
    await act(async () => root.render(renderViewer(true, true)));
    expect(resizes()).toEqual([
      { type: "resize", width: 1024, height: 600, dpr: 1 },
      { type: "resize", width: 1280, height: 720, dpr: 1 },
    ]);
  });

  it("resizes once for a real control-owner change but not a same-owner reconnect", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const renderViewer = (inputEnabled: boolean, inputAuthorityKey: string | null) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={0}
        inputWsUrl="wss://runtime.test/browser/input"
        inputAvailable
        inputAuthorityKey={inputAuthorityKey}
        active
        inputEnabled={inputEnabled}
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );
    await act(async () => root.render(renderViewer(false, "human:owner")));
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => {
      inputSocket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({
            type: "ready",
            pageId: "PAGE",
            width: 640,
            height: 360,
            dpr: 1,
            deviceWidth: 640,
            deviceHeight: 360,
          }),
        }),
      );
    });

    await act(async () => root.render(renderViewer(true, "human:member")));
    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toHaveLength(1);
    await act(async () => answerResizes(inputSocket));

    await act(async () => root.render(renderViewer(false, null)));
    await act(async () => root.render(renderViewer(true, "human:member")));
    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toHaveLength(1);

    await act(async () => root.render(renderViewer(false, "human:owner")));
    await act(async () => root.render(renderViewer(true, "human:member")));
    expect(
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize"),
    ).toHaveLength(2);
  });

  // A view that could not drive yet when its input connected: the origin
  // echoes the size it asked for without setting it. Once this view drives,
  // the page takes its size; before, a phone kept the desktop's page, tiny
  // and letterboxed.
  it("sets the page to this view's size when it could not drive yet as its input connected", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const renderViewer = (inputEnabled: boolean) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={0}
        inputWsUrl="wss://runtime.test/browser/input"
        inputAvailable
        inputAuthorityKey="human:owner"
        active
        inputEnabled={inputEnabled}
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );
    canvasRect = { ...canvasRect, width: 375, height: 640 } as DOMRect;
    await act(async () => root.render(renderViewer(false)));
    const [inputSocket] = socketsMatching("/browser/input");
    const resizes = () =>
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize");
    // This view gets to drive before the origin's ready arrives.
    await act(async () => root.render(renderViewer(true)));
    await act(async () => {
      inputSocket.emit(
        "message",
        Object.assign(new Event("message"), {
          data: JSON.stringify({ type: "ready", pageId: "PAGE", width: 375, height: 640, dpr: 1, deviceWidth: 375, deviceHeight: 640 }),
        }),
      );
    });
    expect(resizes()).toEqual([{ type: "resize", width: 375, height: 640, dpr: 1 }]);
  });

  // A size sent while control was changing hands that the browser never took
  // (no answer) goes again when the view is back on screen with its input.
  it("sends this view's size again when the browser never took it", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const renderViewer = (active: boolean) => (
      <CdpScreencastViewer
        wsUrl="wss://runtime.test/browser/screencast"
        connectionGeneration={0}
        inputWsUrl="wss://runtime.test/browser/input"
        inputAvailable
        inputAuthorityKey="human:owner"
        active={active}
        inputEnabled
        onConnected={vi.fn()}
        onDisconnected={vi.fn()}
        onTransportError={vi.fn()}
      />
    );
    await act(async () => root.render(renderViewer(true)));
    const [inputSocket] = socketsMatching("/browser/input");
    await act(async () => emitInputReady(inputSocket));
    const resizes = () =>
      inputSocket.sent.map((value) => JSON.parse(value)).filter((value) => value.type === "resize");
    canvasRect = { ...canvasRect, width: 375, height: 640 } as DOMRect;
    FakeResizeObserver.instances[0]?.trigger();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(resizes()).toEqual([{ type: "resize", width: 375, height: 640, dpr: 1 }]);
    // No answer came. Off screen and back: the page gets this size again.
    await act(async () => root.render(renderViewer(false)));
    await act(async () => root.render(renderViewer(true)));
    expect(resizes()).toHaveLength(2);
    // Once the browser took it, coming back sends nothing.
    await act(async () => answerResizes(inputSocket));
    await act(async () => root.render(renderViewer(false)));
    await act(async () => root.render(renderViewer(true)));
    expect(resizes()).toHaveLength(2);
  });
});
