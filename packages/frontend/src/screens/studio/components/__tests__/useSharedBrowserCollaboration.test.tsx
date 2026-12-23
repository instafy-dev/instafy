// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collaborationSelfOwnsControl } from "../sharedBrowserCollaboration";
import { useSharedBrowserCollaboration } from "../useSharedBrowserCollaboration";

type Listener = (event: Event) => void;

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(value: string) {
    this.sent.push(value);
  }

  close(code = 1000) {
    if (code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException("Invalid WebSocket close code", "InvalidAccessError");
    }
    this.readyState = 3;
    this.emit("close");
  }

  emit(type: string, data?: unknown) {
    if (type === "open") {
      this.readyState = FakeWebSocket.OPEN;
    }
    const event = Object.assign(new Event(type), data === undefined ? {} : { data });
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

type CollaborationModel = ReturnType<typeof useSharedBrowserCollaboration>;

describe("useSharedBrowserCollaboration", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: CollaborationModel | null;

  function Harness({
    pageId,
    token = "secret",
    sessionId = "session-1",
  }: {
    pageId: string;
    token?: string;
    sessionId?: string;
  }) {
    latest = useSharedBrowserCollaboration({
      active: true,
      connectionKey: "project-1:runtime-1:origin-1",
      pageId,
      sessionId,
      wsUrl: `wss://runtime.test/browser/collaboration?token=${token}`,
    });
    return null;
  }

  function admit(socket: FakeWebSocket, revision: number) {
    socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "welcome", participantId: "self" }));
    socket.emit("message", JSON.stringify({
      type: "state", revision,
      participants: [{ id: "self", displayName: "Taylor", color: "#0ea5e9", pageId: "page-1", cursor: null, canControl: true }],
      controlOwner: { kind: "human", participantId: "self" }, requests: [],
    }));
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    FakeWebSocket.instances = [];
    latest = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("joins with only session/page identity and follows authoritative ownership", async () => {
    await act(async () => root.render(<Harness pageId="page-1" />));
    const socket = FakeWebSocket.instances[0];
    await act(async () => socket.emit("open"));
    expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "join",
      sessionId: "session-1",
      pageId: "page-1",
    });

    await act(async () => {
      socket.emit("message", JSON.stringify({ type: "welcome", participantId: "self" }));
      socket.emit(
        "message",
        JSON.stringify({
          type: "state",
          revision: 1,
          participants: [
            {
              id: "self",
              displayName: "Taylor",
              color: "#0ea5e9",
              pageId: "page-1",
              cursor: null,
              canControl: true,
            },
          ],
          controlOwner: { kind: "human", participantId: "self" },
          requests: [],
        }),
      );
    });
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(true);

    await act(async () => latest!.publishCursor({ x: 0.25, y: 0.75 }));
    const cursorMessage = socket.sent.map((value) => JSON.parse(value)).find(
      (message) => message.type === "cursor",
    );
    expect(cursorMessage).toEqual({ type: "cursor", pageId: "page-1", x: 0.25, y: 0.75 });
    expect(Object.keys(cursorMessage).sort()).toEqual(["pageId", "type", "x", "y"]);

    await act(async () => root.render(<Harness pageId="page-2" />));
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "heartbeat",
      pageId: "page-2",
    });

    await act(async () => {
      socket.emit(
        "message",
        JSON.stringify({
          type: "state",
          revision: 2,
          participants: [],
          controlOwner: null,
          requests: [],
          unexpected: "must fail closed",
        }),
      );
    });
    expect(socket.readyState).toBe(3);
    expect(latest!.client.state).toBeNull();
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
  });

  it("replaces the live participant socket across token rotation without relinquishing control", async () => {
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    const firstSocket = FakeWebSocket.instances[0];
    await act(async () => firstSocket.emit("open"));

    await act(async () => root.render(<Harness pageId="page-1" token="fresh" />));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(firstSocket.readyState).toBe(FakeWebSocket.OPEN);
    const replacement = FakeWebSocket.instances[1];
    expect(replacement?.url).toContain("token=fresh");
    await act(async () => replacement.emit("open"));
    expect(replacement.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "join",
      sessionId: "session-1",
      pageId: "page-1",
    });
    await act(async () => {
      replacement.emit(
        "message",
        JSON.stringify({ type: "welcome", participantId: "self" }),
      );
    });
    expect(firstSocket.readyState).toBe(3);
    expect(firstSocket.sent.map((value) => JSON.parse(value))).not.toContainEqual({
      type: "leave",
    });
  });

  it("releases the current driver if the page closes before its replacement is welcomed", async () => {
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    const first = FakeWebSocket.instances[0];
    await act(async () => first.emit("open"));
    await act(async () => root.render(<Harness pageId="page-1" token="fresh" />));
    const next = FakeWebSocket.instances[1];
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(first.sent.map(value => JSON.parse(value))).toContainEqual({ type: "leave" });
    expect(next.sent).toEqual([]);
  });

  // Local test, Oct 30: after a reload, the old page's session kept control
  // for its ten seconds of grace, so the reloaded view could not bring its
  // chat's tab forward, and once the grace ran out nobody held control. A
  // page that unloads now leaves, as an unmount does; a dropped connection
  // does not.
  it("leaves when the page unloads, and only then", async () => {
    await act(async () => root.render(<Harness pageId="page-1" />));
    const socket = FakeWebSocket.instances[0];
    await act(async () => socket.emit("open"));
    const leaves = () => socket.sent.map((value) => JSON.parse(value)).filter((message) => message.type === "leave");
    expect(leaves()).toEqual([]);
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(leaves()).toEqual([{ type: "leave" }]);
  });

  it("clears local authority while reconnecting, then releases and leaves using the current socket", async () => {
    vi.useFakeTimers();
    const participants = [
      { id: "self", displayName: "Taylor", canControl: true },
      { id: "same-account-device", displayName: "Taylor", canControl: true },
      { id: "viewer", displayName: "Anna", canControl: false },
    ].map((participant) => ({
      ...participant,
      color: "#0ea5e9",
      pageId: "page-1",
      cursor: null,
    }));
    const state = (revision: number, owner: string | null) => ({
      type: "state",
      revision,
      participants,
      controlOwner: owner ? { kind: "human", participantId: owner } : null,
      requests: [],
    });
    await act(async () => root.render(<Harness pageId="page-1" />));
    const first = FakeWebSocket.instances[0];
    await act(async () => {
      first.emit("open");
      first.emit("message", JSON.stringify({ type: "welcome", participantId: "self" }));
      first.emit("message", JSON.stringify(state(1, "self")));
    });
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(true);

    await act(async () => first.close());
    expect(latest!.client.connectionStatus).toBe("connecting");
    expect(latest!.client.participantId).toBeNull();
    expect(latest!.client.state).toBeNull();
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
    await act(async () => vi.advanceTimersByTime(1_000));
    const replacement = FakeWebSocket.instances[1];
    await act(async () => replacement.emit("open"));
    expect(replacement.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "join", sessionId: "session-1", pageId: "page-1",
    });
    await act(async () => {
      replacement.emit("message", JSON.stringify({ type: "welcome", participantId: "self" }));
    });
    // A welcome alone does not restore authority, even for the same device.
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
    await act(async () => replacement.emit("message", JSON.stringify(state(2, "self"))));
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(true);

    await act(async () => latest!.releaseControl());
    expect(replacement.sent.map((value) => JSON.parse(value))).toContainEqual({ type: "releaseControl" });
    expect(first.sent.map((value) => JSON.parse(value))).not.toContainEqual({ type: "releaseControl" });
    await act(async () => replacement.emit("message", JSON.stringify(state(3, "same-account-device"))));
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);

    await act(async () => root.render(null));
    expect(replacement.sent.map((value) => JSON.parse(value))).toContainEqual({ type: "leave" });
    expect(replacement.readyState).toBe(3);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("discards queued movement when joining a different session on the same page", async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Harness pageId="page-1" />));
    const previous = FakeWebSocket.instances[0];
    await act(async () => admit(previous, 1));
    latest!.publishCursor({ x: 0.1, y: 0.1 });
    latest!.publishCursor({ x: 0.2, y: 0.3 });
    await act(async () => root.render(<Harness pageId="page-1" sessionId="session-2" />));
    expect(previous.sent.map(value => JSON.parse(value))).toContainEqual({ type: "leave" });
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
    const next = FakeWebSocket.instances[1];
    await act(async () => admit(next, 1));
    await act(async () => vi.advanceTimersByTime(100));
    expect(next.sent.map(value => JSON.parse(value))).toEqual([
      { type: "join", sessionId: "session-2", pageId: "page-1" },
    ]);
  });

  it("reports restored presence on reconnect after successful token rotation", async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    await act(async () => admit(FakeWebSocket.instances[0], 1));
    await act(async () => root.render(<Harness pageId="page-1" token="rotated" />));
    const replacement = FakeWebSocket.instances[1];
    await act(async () => admit(replacement, 2));
    expect(latest!.client.connectionStatus).toBe("connected");
    await act(async () => replacement.close());
    expect(latest!.client.connectionStatus).toBe("connecting");
    await act(async () => vi.advanceTimersByTime(1_000));
    await act(async () => admit(FakeWebSocket.instances[2], 3));
    expect(latest!.client.state?.revision).toBe(3);
    expect(latest!.client.connectionStatus).toBe("connected");
  });

  it("clears ownership if the current participant disconnects before its successor is welcomed", async () => {
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    const original = FakeWebSocket.instances[0];
    await act(async () => admit(original, 1));
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(true);
    await act(async () => root.render(<Harness pageId="page-1" token="rotated" />));
    await act(async () => original.close());
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
    expect(latest!.client.connectionStatus).toBe("connecting");
  });

  it("disposes a superseded socket still connecting during rotation", async () => {
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    const original = FakeWebSocket.instances[0];
    await act(async () => root.render(<Harness pageId="page-1" token="rotated" />));
    expect(original.readyState).toBe(3);
  });

  it("keeps the active driver responsive if a rotation fails and retries", async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Harness pageId="page-1" token="old" />));
    const original = FakeWebSocket.instances[0];
    await act(async () => admit(original, 1));
    await act(async () => root.render(<Harness pageId="page-1" token="rotated" />));
    const candidate = FakeWebSocket.instances[1];
    await act(async () => candidate.emit("open"));
    expect(latest!.releaseControl()).toBe(true);
    expect(original.sent.map(value => JSON.parse(value))).toContainEqual({ type: "releaseControl" });
    await act(async () => candidate.close());
    await act(async () => original.emit("message", JSON.stringify({
      type: "state", revision: 2, participants: [], controlOwner: null, requests: [],
    })));
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(false);
    expect(latest!.client.connectionStatus).toBe("connected");
    await act(async () => vi.advanceTimersByTime(1_000));
    const retry = FakeWebSocket.instances[2];
    expect(retry.url).toContain("token=rotated");
    await act(async () => admit(retry, 3));
    expect(original.readyState).toBe(3);
    expect(collaborationSelfOwnsControl(latest!.client)).toBe(true);
  });
});
