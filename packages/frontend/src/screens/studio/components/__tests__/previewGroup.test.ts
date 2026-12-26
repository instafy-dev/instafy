// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import { SITE_PREVIEWS_UNAVAILABLE_CODE } from "../../../../services/runtimeController/previews";
import {
  getPreviewSession, updatePreviewSession, type PreviewSession, type PreviewSessionSnapshot,
} from "../../../../services/runtimeController/previewSessions";
import { buildLocationMessage, buildLocationError, type HostLocationMessage } from "../previewHost/locationBroker";
import { connectPreviewGroup, EMPTY_GROUP } from "../previewHost/previewGroup";

vi.mock("../../../../services/runtimeController/previewSessions", () => ({
  getPreviewSession: vi.fn(), updatePreviewSession: vi.fn(), PREVIEW_SESSION_EVENT: "test-session",
}));

const get = vi.mocked(getPreviewSession);
const update = vi.mocked(updatePreviewSession);
const sessionId = "room-id";
const previewGeneration = "a".repeat(64);
const shareId = "private-grant";
const session: PreviewSession = {
  sessionId, organizerUserId: "other-account", previewId: "preview", previewGeneration, conversationId: "chat",
  previewTitle: "Site", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), members: [
    { name: "Me", userId: "my-account", status: "joined", sharing: false },
    { name: "Leo", userId: "other-account", status: "joined", sharing: true },
  ],
};
const coords = { latitude: 47, longitude: 11, accuracy: 5 };
const snapshot: PreviewSessionSnapshot = { session, shareId: null,
  peers: [{ userId: "other-account", activity: "ski", ...coords, heading: null, ageMs: 200 }] };
const expired: PreviewSessionSnapshot = {
  session: { ...session, members: session.members.map(member => ({ ...member, sharing: false })) },
  shareId: null, peers: [], expiredPeerIds: ["other-account"],
};
const pause = { op: "pause", sessionId, shareId };
const previewsUnavailable = new ControllerApiError({ status: 503, code: SITE_PREVIEWS_UNAVAILABLE_CODE, message: "", details: null });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
// The first GPS sample gets 100 ms of grace before a fallback read.
const firstReadMs = 1100;
const cleanup = new Set<() => void>();

function setup() {
  let state = EMPTY_GROUP;
  let emit!: (message: HostLocationMessage) => void;
  const cancel = vi.fn();
  const deliver = vi.fn();
  const onEnded = vi.fn();
  const onInterrupted = vi.fn();
  const watchSession = vi.fn((cb: typeof emit) => { emit = cb; return cancel; });
  const client = connectPreviewGroup({
    projectId: "project", previewId: "preview", previewGeneration, conversationId: "chat", userId: "my-account",
    broker: { watchSession }, onState: next => { state = next; }, activity: () => "ride", deliver, onEnded, onInterrupted,
  });
  cleanup.add(client.dispose);
  return { client, deliver, watchSession, cancel, onEnded, onInterrupted, current: () => state,
    share: () => client.act({ op: "share", sessionId }),
    fix: (at = Date.now(), accuracy = 5) => emit(buildLocationMessage("watch", { ...coords, accuracy }, at)),
    deny: () => emit(buildLocationError("watch", "denied")),
    positions: () => deliver.mock.lastCall?.[0].payload.positions,
  };
}

describe("group location in a site preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    get.mockResolvedValue(snapshot);
    update.mockImplementation(async (_project, _preview, action) =>
      ({ ...snapshot, shareId: action.op === "share" ? shareId : null }));
  });
  afterEach(() => {
    cleanup.forEach(dispose => dispose());
    cleanup.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each(["leo@example.test", "Member other-account", "https://images.example.test/photo"])(
    "keeps account labels out of shared positions (%s)", async name => {
      const members = [session.members[0], { ...session.members[1], name }];
      get.mockResolvedValue({ ...snapshot, session: { ...session, members } });
      const g = setup();
      await tick();
      g.client.view();
      await tick();
      expect(g.positions()).toMatchObject([{ id: expect.stringMatching(/^person-/), name: "Member" }]);
      expect(JSON.stringify(g.deliver.mock.calls)).not.toContain(name);
      expect(g.watchSession).not.toHaveBeenCalled();
    },
  );

  it("uses project reconnects only for the open foreground session and detaches on close", async () => {
    const g = setup();
    await tick();
    const reconnect = (projectId: string) => window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId } }));
    reconnect("other");
    expect(get).toHaveBeenCalledOnce();
    reconnect("project");
    reconnect("project");
    await tick();
    expect(get).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event("pagehide"));
    reconnect("project");
    window.dispatchEvent(new Event("online"));
    await tick();
    expect(get).toHaveBeenCalledTimes(2);
    g.client.dispose();
    window.dispatchEvent(new Event("pageshow"));
    reconnect("project");
    await tick();
    expect(get).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    new ControllerApiError({ status: 404, code: null, message: "", details: null }),
    previewsUnavailable,
  ])("hides controls if the controller does not offer sessions ($status)", async error => {
    get.mockRejectedValueOnce(error);
    const g = setup();
    await tick(45000);
    expect(get).toHaveBeenCalledOnce();
    expect(g.current().unavailable).toBe(true);
    expect(g.watchSession).not.toHaveBeenCalled();
  });

  it("scopes an invite to the conversation that opened this preview", async () => {
    get.mockResolvedValueOnce({ session: null, peers: [], shareId: null });
    const g = setup();
    await tick();
    await g.client.act({ op: "invite", inviteeUserIds: ["guest"] });
    expect(update.mock.lastCall?.[2]).toEqual({ op: "invite", conversationId: "chat", previewGeneration, inviteeUserIds: ["guest"] });
    expect(g.watchSession).not.toHaveBeenCalled();
  });

  it.each([
    ["Too many active shared sessions", "Too many group sessions are open. Paused sessions still count. End a session you host or try again later."],
    ["Too many active shared sessions with private details", "Invitations are temporarily limited. Try again in a minute."],
  ])("explains an invitation limit without reporting a disconnect or replaying the invitation (%s)", async (message, error) => {
    get.mockResolvedValue({ session: null, peers: [], shareId: null });
    const g = setup();
    await tick();
    const invite = { op: "invite" as const, inviteeUserIds: ["guest"] };
    update.mockRejectedValueOnce(new ControllerApiError({ status: 429, message, code: null, details: null }));
    await g.client.act(invite);
    expect(g.current()).toMatchObject({ error, disconnected: false, pending: true, session: null });
    await tick(4999);
    await g.client.act(invite);
    expect(get).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    await tick(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ error, disconnected: false, pending: false });
    await g.client.act(invite);
    expect(update).toHaveBeenCalledTimes(2);
    expect(g.current().error).toBeNull();
    expect(g.watchSession).not.toHaveBeenCalled();
  });

  it("will not show positions from a replacement preview sharing the same id", async () => {
    get.mockResolvedValueOnce({ ...snapshot, session: { ...session, previewGeneration: "b".repeat(64) } });
    const g = setup();
    await tick();
    g.client.view();
    await tick();
    expect(g.current().unavailable).toBe(true);
    expect(g.deliver).not.toHaveBeenCalled();
  });

  it("does not deliver on reopen, and lets a joined user view without requesting GPS", async () => {
    const g = setup();
    await tick();
    expect(g.deliver).not.toHaveBeenCalled();
    g.client.view();
    await tick();
    expect(g.positions()).toEqual([expect.objectContaining({ name: "Leo", id: "person-1" })]);
    expect(g.watchSession).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("uses the idle cadence until the viewer opens the group and keeps membership events immediate", async () => {
    const g = setup();
    await tick(30000);
    expect(get).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new CustomEvent("test-session", {
      detail: { projectId: "project", previewId: "preview", conversationId: "chat" },
    }));
    await tick();
    expect(get).toHaveBeenCalledTimes(4);
    expect(g.deliver).not.toHaveBeenCalled();
    g.client.view();
    await tick(2000);
    expect(get).toHaveBeenCalledTimes(7);
    expect(g.watchSession).not.toHaveBeenCalled();
  });

  it("includes the request time in a private viewer's cadence and never piles up reads", async () => {
    const g = setup();
    await tick();
    const start = Date.now();
    const reads: number[] = [];
    get.mockImplementation(async () => {
      reads.push(Date.now() - start);
      await new Promise(resolve => setTimeout(resolve, reads.length === 2 ? 1500 : 400));
      return snapshot;
    });
    g.client.view();
    await tick(200);
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    await tick(2400);
    expect(reads).toEqual([0, 1000, 2600]);
    expect(g.watchSession).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each(["share", "reconnect"])("lets a slightly late first GPS fix supply the snapshot after %s", async phase => {
    const g = setup();
    await tick();
    await g.share();
    if (phase === "reconnect") {
      window.dispatchEvent(new Event("offline"));
      window.dispatchEvent(new Event("online"));
      await tick();
    }
    get.mockClear();
    get.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return snapshot;
    });
    await tick(1005);
    g.fix();
    await tick();
    expect(get).not.toHaveBeenCalled();
    expect(update.mock.lastCall?.[2].op).toBe("fix");
  });

  it("joining never starts a watch and an invitation alone cannot read peers", async () => {
    get.mockResolvedValueOnce({ ...snapshot, session: { ...session, members: [
      { ...session.members[0], status: "invited" }, session.members[1],
    ] } });
    const g = setup();
    await tick();
    g.client.view();
    expect(g.deliver).not.toHaveBeenCalled();
    await g.client.act({ op: "join", sessionId });
    expect(g.positions()).toHaveLength(1);
    expect(g.watchSession).not.toHaveBeenCalled();
  });

  it("posts fresh fixes only, without passing capabilities, email or account IDs into the frame", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix(Date.now() - 3000);
    g.fix(Date.now(), 150);
    expect(update).toHaveBeenCalledTimes(1);
    g.fix();
    await tick();
    expect(update.mock.lastCall?.[2]).toEqual({ op: "fix", ...coords, activity: "ride", sessionId, shareId, heading: null });
    expect(g.positions()).toHaveLength(2);
    expect(JSON.stringify(g.deliver.mock.calls)).not.toMatch(/account|private-grant|room-id/);
    await tick(1);
    g.fix();
    await tick(1);
    g.fix();
    await tick(848);
    expect(update).toHaveBeenCalledTimes(2);
    await tick(150);
    expect(update).toHaveBeenCalledTimes(3);
    await g.client.pause();
    g.fix();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(update.mock.lastCall?.[2]).toEqual(pause);
    expect(g.positions()).toHaveLength(1);
  });

  it("ages the latest distinct GPS reading through throttling only for a grant supporting sample age", async () => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, snapshotElapsedMs: 0 });
    await g.share();
    g.fix();
    await tick(100);
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", sampleAgeMs: 0 });
    const at = Date.now() - 50.5;
    g.fix(at, 6);
    g.fix(at - 10, 7);
    await tick(900);
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", accuracy: 6, sampleAgeMs: 951 });
    g.fix(at, 8);
    await tick(1100);
    expect(update).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(g.deliver.mock.calls)).not.toMatch(/sampleAgeMs|snapshotElapsedMs/);
    await g.client.pause();
    expect(update.mock.lastCall?.[2]).toEqual(pause);
    await g.share();
    g.fix();
    await tick();
    expect(update.mock.lastCall?.[2]).toEqual({ op: "fix", ...coords, activity: "ride", sessionId, shareId, heading: null });
  });

  it("includes the credential wait in outgoing sample age and drops expired uploads", async () => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, snapshotElapsedMs: 50 });
    await g.share();
    const sent = vi.fn();
    let wait = 500;
    update.mockImplementation(async (_project, _preview, action, options) => {
      await new Promise(resolve => setTimeout(resolve, wait));
      options?.beforeSend?.();
      sent(action);
      return snapshot;
    });
    g.fix();
    await tick(500);
    expect(sent.mock.lastCall?.[0]).toMatchObject({ accuracy: 5, sampleAgeMs: 500 });
    wait = 2800;
    await tick(900);
    g.fix(Date.now(), 6);
    await tick(2801);
    expect(sent).toHaveBeenCalledOnce();
    wait = 0;
    g.fix(Date.now(), 7);
    await tick(110);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent.mock.lastCall?.[0]).toMatchObject({ accuracy: 7, shareId });
    expect(g.current()).toMatchObject({ watching: true, reconnecting: false });
  });

  it.each([true, false])("coalesces during authentication and paces from dispatch (sample age supported: %s)", async supported => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, ...(supported && { snapshotElapsedMs: 0 }) });
    await g.share();
    get.mockClear();
    const sent = vi.fn();
    update.mockImplementation(async (_project, _preview, action, options) => {
      if (!sent.mock.calls.length) await new Promise(resolve => setTimeout(resolve, 1500));
      options?.beforeSend?.();
      sent(action);
      return snapshot;
    });
    g.fix();
    await tick(1000);
    g.fix(Date.now(), 7);
    await tick(500);
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.lastCall?.[0]).toEqual({
      op: "fix", sessionId, shareId, ...coords, accuracy: 7, activity: "ride", heading: null,
      ...(supported && { sampleAgeMs: 500 }),
    });
    await tick(500);
    g.fix(Date.now(), 8);
    await tick(399);
    expect(sent).toHaveBeenCalledOnce();
    await tick(1);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent.mock.lastCall?.[0]).toMatchObject({ accuracy: 8 });
    expect(get).not.toHaveBeenCalled();
  });

  it("does not double-count time before the controller samples peers and still expires them in transit", async () => {
    const g = setup();
    await tick();
    let ageMs = 2970;
    get.mockImplementation(async (_project, _preview, _signal, beforeSend) => {
      await new Promise(resolve => setTimeout(resolve, 300));
      beforeSend?.();
      await new Promise(resolve => setTimeout(resolve, 1900));
      return { ...snapshot, peers: [{ ...snapshot.peers[0], ageMs }], snapshotElapsedMs: 1800 };
    });
    g.client.view();
    await tick(2200);
    expect(g.positions()).toEqual([expect.objectContaining({ ageMs: 3070 })]);
    const id = g.positions()[0].id;
    ageMs = 7900;
    await tick(3200);
    expect(g.deliver.mock.lastCall?.[0].payload).toMatchObject({ positions: [], lastSeenIds: [id] });
  });

  it.each(["delayed upload", "jittery GPS"])("paces recovery from %s without racing the next upload with a GET", async scenario => {
    const g = setup();
    await tick();
    await g.share();
    get.mockClear();
    const start = Date.now();
    const writes: number[] = [];
    update.mockImplementation(async () => {
      writes.push(Date.now() - start);
      const delay = scenario === "jittery GPS" ? 50 : writes.length === 9 ? 1450 : 80;
      await new Promise(resolve => setTimeout(resolve, delay));
      return snapshot;
    });
    for (let second = 0; second < 20; second++) {
      const jitter = scenario === "jittery GPS" && second % 2 ? 95 : 0;
      await tick(start + second * 1000 + jitter - Date.now());
      g.fix();
    }
    await tick(500);
    expect(writes).toHaveLength(20);
    expect(writes.every((at, i) => !i || at - writes[i - 1] >= 900)).toBe(true);
    expect(writes[18]).toBe(18000);
    if (scenario === "delayed upload") expect(writes[9]).toBeGreaterThanOrEqual(9450);
    else expect(writes.every((at, i) => at === i * 1000 + (i % 2 ? 95 : 0))).toBe(true);
    expect(get).not.toHaveBeenCalled();
    // When GPS goes quiet, the viewer still gets regular reads.
    await tick(2000);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([50, 300, 850])("aligns with a one-second GPS watch starting %i ms after the immediate fix", async offset => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, snapshotElapsedMs: 0 });
    await g.share();
    get.mockClear();
    const writes: number[] = [];
    const ages: (number | undefined)[] = [];
    update.mockImplementation(async (_project, _preview, action, options) => {
      options?.beforeSend?.();
      if (action.op === "fix") {
        writes.push(Date.now());
        ages.push(action.sampleAgeMs);
      }
      return snapshot;
    });
    g.fix();
    await tick(offset);
    for (let second = 0; second < 20; second++) {
      g.fix(Date.now() - 25);
      await tick(1000);
    }
    expect(writes).toHaveLength(21);
    expect(writes.every((at, i) => !i || at - writes[i - 1] >= 900)).toBe(true);
    // Keep the 25 ms GPS delay, removing only the wait for the upload timer.
    expect(ages.slice(-8)).toEqual(Array(8).fill(25));
    expect(get).not.toHaveBeenCalled();
  });

  it.each([0, 3100])("coalesces frequent callbacks without a burst or timer loop (stall %i ms)", async stall => {
    const g = setup();
    await tick();
    await g.share();
    get.mockClear();
    const start = Date.now();
    const writes: number[] = [];
    update.mockImplementation(async () => {
      writes.push(Date.now() - start);
      if (stall && writes.length === 2) await new Promise(resolve => setTimeout(resolve, stall));
      return snapshot;
    });
    for (let i = 0; i < 300; i++) {
      // Sensor lag affects the reported age, never the upload schedule.
      g.fix(Date.now() - (i ? 50 : 0));
      await tick(100);
    }
    expect(writes.slice(0, 2)).toEqual([0, 1000]);
    if (stall) expect(writes[2]).toBeGreaterThanOrEqual(1000 + stall);
    else expect(writes.slice(2)).toEqual(Array.from({ length: 29 }, (_, i) => 1900 + i * 1000));
    expect(writes.every((at, i) => !i || at - writes[i - 1] >= 900)).toBe(true);
    expect(writes.length).toBeGreaterThanOrEqual(27);
    expect(writes.length).toBeLessThanOrEqual(stall ? 30 : 31);
    expect(writes.at(-1)! - writes.at(-2)!).toBe(1000);
    expect(get).not.toHaveBeenCalled();
  });

  it("stops sharing immediately on denial and keeps group access", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.deny();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ watching: false, error: expect.stringMatching(/access is off/), session });
    expect(update.mock.lastCall?.[2]).toEqual(pause);
  });

  it("aborts an in-flight upload on permission loss and ignores its late session", async () => {
    const g = setup();
    await tick();
    await g.share();
    let settle!: (s: PreviewSessionSnapshot) => void;
    update.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    g.fix();
    const signal = update.mock.lastCall?.[3]?.signal;
    expect(signal?.aborted).toBe(false);
    g.deny();
    expect(signal?.aborted).toBe(true);
    settle({ ...snapshot, session: null });
    await tick(1200);
    expect(g.current()).toMatchObject({ watching: false, error: expect.stringMatching(/access is off/), session });
    expect(g.onEnded).not.toHaveBeenCalled();
    expect(g.positions()).toHaveLength(1);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause"]);
  });

  it("keeps a confirmed Pause private when an in-flight fix is rejected late", async () => {
    const g = setup();
    await tick();
    await g.share();
    let rejectFix!: (error: Error) => void;
    update.mockImplementationOnce(() => new Promise((_, reject) => { rejectFix = reject; }));
    g.fix();
    const signal = update.mock.lastCall?.[3]?.signal;
    expect(signal?.aborted).toBe(false);
    await g.client.pause();
    expect(signal?.aborted).toBe(true);
    expect(g.cancel).toHaveBeenCalledOnce();
    rejectFix(new ControllerApiError({ status: 409, message: "Group changed", code: null, details: null }));
    await tick(200);
    g.fix();
    await tick(6000);
    expect(g.current()).toMatchObject({ watching: false, viewing: true, reconnecting: false, error: null });
    expect(g.onInterrupted).not.toHaveBeenCalled();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause"]);
  });

  it("polls again if the browser misses the online event, without uploading the offline reading", async () => {
    const g = setup();
    await tick();
    await g.share();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await tick(12000);
    g.fix();
    expect(get).toHaveBeenCalledOnce();
    connection.mockReturnValue(true);
    await tick(5100);
    expect(g.current().disconnected).toBe(false);
    expect(update).toHaveBeenCalledOnce();
    g.fix();
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", sessionId, shareId });
  });

  it.each(["private viewing", "offline Pause", "denied", "stopped"] as const)("restores %s without GPS if the online event is missed", async mode => {
    const g = setup();
    await tick();
    const wasSharing = mode !== "private viewing";
    if (wasSharing) await g.share();
    else g.client.view();
    await tick();
    get.mockClear();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    if (wasSharing) {
      update.mockRejectedValueOnce(new TypeError("Offline"));
      if (mode === "offline Pause") await g.client.pause();
      else g.watchSession.mock.calls[0][0](buildLocationError("watch", mode));
    }
    await tick(12000);
    expect(get).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(wasSharing ? 2 : 0);
    connection.mockReturnValue(true);
    await tick(5100);
    expect(g.current()).toMatchObject({ disconnected: false, viewing: true, watching: false });
    expect(g.positions()).toEqual([expect.objectContaining({ name: "Leo" })]);
    expect(g.watchSession).toHaveBeenCalledTimes(wasSharing ? 1 : 0);
    const actions = wasSharing ? [{ op: "share", sessionId }, pause] : [];
    if (mode === "offline Pause") {
      actions.push(pause);
      expect(get.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[2]);
    }
    expect(update.mock.calls.map(call => call[2])).toEqual(actions);
  });

  it("keeps the existing map view through a missed upload without re-sending the last position", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix();
    await tick(1100);
    const calls = g.deliver.mock.calls.length;
    update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    g.fix();
    await tick(1200);
    expect(g.deliver).toHaveBeenCalledTimes(calls);
    g.fix();
    await tick();
    expect(g.positions()).toHaveLength(2);
    await tick(5000);
    expect(g.positions()).toHaveLength(2);
    expect(g.deliver.mock.calls.every(([msg]) => msg.payload.positions.length > 0)).toBe(true);
  });

  it("removes a paused peer on the first recovery read and forgets the alias during an empty gap", async () => {
    const g = setup();
    await tick();
    await g.share();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    const { selfId } = payload();
    expect(g.positions()[0].name).toBe("Leo");
    update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    get.mockResolvedValueOnce({ ...expired, expiredPeerIds: [] });
    g.fix();
    await tick(1000);
    expect(payload()).toEqual({ selfId, positions: [], reconnecting: true });

    // Even a later expiry hint cannot restore Leo until a new position arrives.
    const ada = { ...session.members[1], userId: "third-account", name: "Ada" };
    get.mockResolvedValueOnce({
      ...expired, session: { ...session, members: [...expired.session!.members, ada] },
      peers: [{ ...snapshot.peers[0], userId: ada.userId }],
    });
    await tick(firstReadMs);
    expect(payload()).toEqual({ selfId, positions: [expect.objectContaining({ name: "Ada" })],
      lastSeenIds: [], reconnecting: true });
  });

  it("can miss a single upload without restarting the watch or replaying the lost coordinates", async () => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    g.fix();
    await tick();
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true });
    await tick(1200);
    expect(update).toHaveBeenCalledTimes(2);
    g.fix(Date.now(), 9);
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", accuracy: 9 });
    expect(g.current()).toMatchObject({ watching: true, reconnecting: false });
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.cancel).not.toHaveBeenCalled();
    expect(g.onInterrupted).not.toHaveBeenCalled();
  });

  it("recovers after repeated upload loss only with a newly sampled fix and the original grant", async () => {
    const g = setup();
    await tick();
    await g.share();
    for (let i = 0; i < 3; i++) {
      update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      g.fix();
      await tick(1300);
      expect(g.current()).toMatchObject({ watching: true, reconnecting: true });
    }
    await tick(7000);
    expect(g.positions()).toHaveLength(1);
    expect(update).toHaveBeenCalledTimes(4);
    g.fix(Date.now(), 12);
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", accuracy: 12, sessionId, shareId });
    expect(g.current()).toMatchObject({ watching: true, reconnecting: false, viewing: true, error: null });
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.cancel).not.toHaveBeenCalled();
    expect(g.onInterrupted).not.toHaveBeenCalled();
  });

  it("rechecks a short signal loss promptly and backs off for a long outage", async () => {
    const g = setup();
    await tick();
    await g.share();
    const start = Date.now();
    const reads: number[] = [];
    get.mockImplementation(async () => {
      reads.push(Date.now() - start);
      throw new TypeError("Failed to fetch");
    });
    update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    g.fix();
    await tick(16000);
    expect(reads).toEqual([1000, 3000, 5000, 7000, 9000, 11000, 13000, 15000]);
    await tick(44000);
    expect(reads.slice(-3)).toEqual([46000, 51000, 56000]);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix"]);
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true });
  });

  it("counts time spent waiting for stalled recovery reads toward the retry delay", async () => {
    const g = setup();
    await tick();
    await g.share();
    const starts: number[] = [];
    get.mockImplementation(() => {
      starts.push(Date.now());
      return starts.length <= 2 ? new Promise<PreviewSessionSnapshot>(() => {}) : Promise.resolve(snapshot);
    });
    update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    g.fix();
    await tick(1000);
    expect(starts).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      await tick(6400);
      g.fix(Date.now(), 8); // Still fresh when the request times out, but sampled offline.
      await tick(101);
      expect(starts).toHaveLength(i + 2);
      expect(starts[i + 1] - starts[i]).toBeLessThanOrEqual(6501);
    }
    await tick(1100);
    expect(g.current()).toMatchObject({ disconnected: false, watching: true });
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix"]);
  });

  it("discards a stalled response even if the request ignores abort", async () => {
    const g = setup();
    await tick();
    await g.share();
    let settle!: (s: PreviewSessionSnapshot) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    await tick(firstReadMs + 6500);
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true, disconnected: true });
    expect(g.positions()).toEqual([]);
    g.fix();
    await tick(1400);
    expect(g.positions()).toHaveLength(1);
    settle({ ...snapshot, session: null });
    await tick();
    expect(update).toHaveBeenCalledOnce();
    g.fix();
    await tick();
    expect(g.current()).toMatchObject({ watching: true, reconnecting: false, session });
    expect(g.onEnded).not.toHaveBeenCalled();
  });

  it("rechecks the same group after twenty minutes offline and drops late and queued readings", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix();
    await tick(10);
    g.fix(Date.now(), 7); // Throttled and not sent yet.
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await tick(20 * 60_000);
    g.fix(Date.now(), 8);
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true, disconnected: true });
    expect(g.positions()).toEqual([]);
    expect(get).toHaveBeenCalledOnce();
    get.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(snapshot), 200)));
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(50);
    g.fix(Date.now(), 9);
    await tick(200);
    g.fix(Date.now() - 150, 10); // Delivered late, sampled before the verified read.
    await tick(1100);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix"]);
    g.fix(Date.now(), 11);
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", sessionId, shareId, accuracy: 11 });
    expect(g.current()).toMatchObject({ watching: true, reconnecting: false, disconnected: false });
    expect(g.cancel).not.toHaveBeenCalled();
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it.each(["deny", "hide", "dispose"])("cancels resumption without queuing a pause on %s while offline", async reason => {
    const g = setup();
    await tick();
    await g.share();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    update.mockRejectedValueOnce(new TypeError("Still offline"));
    if (reason === "deny") g.deny();
    if (reason === "hide") window.dispatchEvent(new Event("pagehide"));
    if (reason === "dispose") g.client.dispose();
    expect(g.cancel).toHaveBeenCalledOnce();
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(1500);
    g.fix();
    await tick(20000);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "pause"]);
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it("retries a failed offline Pause only after the joined group is verified and stays private", async () => {
    const g = setup();
    await tick();
    await g.share();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    update.mockRejectedValueOnce(new TypeError("Still offline"));
    await g.client.pause();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ watching: false, reconnecting: false });
    g.fix();
    await tick(20000);
    let settle!: (s: PreviewSessionSnapshot) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(500);
    expect(update.mock.calls.map(call => call[2])).toEqual([{ op: "share", sessionId }, pause]);
    settle(snapshot);
    await tick();
    expect(update.mock.calls.map(call => call[2])).toEqual([{ op: "share", sessionId }, pause, pause]);
    g.fix();
    await tick(20000);
    expect(update).toHaveBeenCalledTimes(3);
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ watching: false, disconnected: false, viewing: true });
    expect(g.positions()).toEqual([expect.objectContaining({ name: "Leo" })]);
  });

  it.each(["offline", "in flight", "resuming offline"])("retains only an explicit Pause across backgrounding while %s", async phase => {
    const g = setup();
    await tick();
    await g.share();
    const connection = vi.spyOn(navigator, "onLine", "get");
    if (phase !== "in flight") {
      connection.mockReturnValue(false);
      window.dispatchEvent(new Event("offline"));
      update.mockRejectedValueOnce(new TypeError("Offline"));
      await g.client.pause();
    } else {
      update.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(snapshot), 500)));
      void g.client.pause();
    }
    window.dispatchEvent(new Event("pagehide"));
    await tick(2000);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "pause"]);
    connection.mockReturnValue(phase !== "resuming offline");
    window.dispatchEvent(new Event("pageshow"));
    connection.mockReturnValue(true); // No online event.
    await tick(6000);
    expect(g.current()).toMatchObject({ watching: false, pending: false, reconnecting: false });
    expect(update.mock.calls.map(call => call[2])).toEqual([{ op: "share", sessionId }, pause, pause]);
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it("retries a transient online Pause failure once even when the retry also fails", async () => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValue(new TypeError("Lost connection"));
    await g.client.pause();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledTimes(2);
    g.fix();
    await tick(20000);
    expect(update.mock.calls.map(call => call[2])).toEqual([{ op: "share", sessionId }, pause, pause]);
    expect(g.current()).toMatchObject({ watching: false, reconnecting: false });
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it.each(["replacement", "left", "dispose"])("drops a failed Pause on %s", async reason => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("offline"));
    update.mockRejectedValueOnce(new TypeError("Offline"));
    await g.client.pause();
    await tick();
    if (reason === "dispose") g.client.dispose();
    if (reason === "replacement") get.mockResolvedValueOnce({ ...snapshot, session: { ...session, sessionId: "other-room" } });
    if (reason === "left") get.mockResolvedValueOnce({ ...snapshot, session: { ...session,
      members: [{ ...session.members[0], status: "left" }, session.members[1]],
    } });
    window.dispatchEvent(new Event("online"));
    await tick(20000);
    expect(update.mock.calls.map(call => call[2])).toEqual([{ op: "share", sessionId }, pause]);
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it("ignores an old pause failure arriving after a new Share", async () => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("offline"));
    let fail!: (error: Error) => void;
    update.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const pending = g.client.pause();
    window.dispatchEvent(new Event("online"));
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId: "new-grant" });
    await g.share();
    fail(new TypeError("Late Pause failure"));
    await pending;
    await tick(5000);
    g.fix();
    await tick();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "pause", "share", "fix"]);
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", shareId: "new-grant" });
    expect(g.current().watching).toBe(true);
  });

  it("marks the gap and peer-only frames until the first accepted upload, clearing the hint on Pause", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix();
    await tick();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    window.dispatchEvent(new Event("offline"));
    expect(payload()).toMatchObject({ positions: [], reconnecting: true });
    window.dispatchEvent(new Event("online"));
    await tick(50);
    expect(payload()).toMatchObject({ positions: [expect.objectContaining({ name: "Leo" })], reconnecting: true });
    g.fix();
    await tick(1000);
    expect(payload().reconnecting).toBeUndefined();
    expect(g.positions()).toHaveLength(2);
    window.dispatchEvent(new Event("offline"));
    expect(payload().reconnecting).toBe(true);
    await g.client.pause();
    expect(payload().reconnecting).toBeUndefined();
    expect(g.positions()).toEqual([]);
  });

  it("keeps reconnecting when the controller discards an expired upload and returns peers", async () => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, snapshotElapsedMs: 0 });
    await g.share();
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await tick(2500);
    update.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5600));
      return { ...snapshot, snapshotElapsedMs: 5600 };
    });
    g.fix(Date.now() - 2500);
    await tick(5600);
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", sampleAgeMs: 2500 });
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true });
    expect(g.deliver.mock.lastCall?.[0].payload).toMatchObject({
      positions: [expect.objectContaining({ name: "Leo" })], reconnecting: true,
    });
    update.mockResolvedValueOnce({ ...snapshot, snapshotElapsedMs: 0,
      session: { ...session, members: session.members.map(m => ({ ...m, sharing: true })) } });
    g.fix();
    await tick();
    expect(g.current().reconnecting).toBe(false);
    expect(g.positions()).toHaveLength(2);
  });

  it("keeps a successful offline pause in force without replay when a reconnect read resolves late", async () => {
    const g = setup();
    await tick();
    await g.share();
    let settle!: (s: PreviewSessionSnapshot) => void;
    window.dispatchEvent(new Event("offline"));
    get.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    window.dispatchEvent(new Event("online"));
    await g.client.pause();
    settle(snapshot);
    await tick(5000);
    g.fix();
    await tick();
    expect(g.current()).toMatchObject({ watching: false, reconnecting: false });
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "pause"]);
    expect(g.positions()).toHaveLength(1);
  });

  it("releases the watch at the session deadline even without reconnecting", async () => {
    const g = setup();
    await tick();
    update.mockResolvedValueOnce({ ...snapshot, shareId, session: {
      ...session, expiresAt: new Date(Date.now() + 9000).toISOString(),
    } });
    await g.share();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await tick(9001);
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ session: null, watching: false, reconnecting: false });
    expect(g.onEnded).toHaveBeenCalledOnce();
  });

  it.each([
    { ...session, sessionId: "replacement" },
    { ...session, previewGeneration: "f".repeat(64) },
    { ...session, members: session.members.slice(0, 1) },
    { ...session, members: session.members.slice(1) },
    null,
  ])("never uploads to a replacement, ended or no longer joined group after reconnect", async replacement => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("offline"));
    get.mockResolvedValueOnce({ ...snapshot, session: replacement });
    window.dispatchEvent(new Event("online"));
    await tick();
    g.fix();
    await tick(5000);
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current().watching).toBe(false);
    expect(update).toHaveBeenCalledOnce();
  });

  it("revokes a stale fix immediately and waits for the current roster before explaining the stop", async () => {
    const g = setup();
    await tick();
    await g.share();
    let respond!: (s: PreviewSessionSnapshot) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    update.mockRejectedValueOnce(new ControllerApiError({ status: 409, code: null, message: "", details: null }));
    g.fix();
    await tick(10);
    expect(get).toHaveBeenCalledTimes(2);
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ checked: false, watching: false, reconnecting: false, disconnected: false, unavailable: false, error: null });
    expect(g.positions()).toEqual([]);
    expect(g.onInterrupted).not.toHaveBeenCalled();
    const alone = { ...session, organizerUserId: "my-account", members: session.members.slice(0, 1) };
    respond({ session: alone, shareId: null, peers: [] });
    await tick();
    expect(g.current()).toMatchObject({ checked: true, session: alone, viewing: true, error: null });
    expect(g.onInterrupted).toHaveBeenCalledOnce();
    g.fix();
    await tick(5000);
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause"]);
  });

  it("never claims a new grant when another device took over during the outage", async () => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await tick(100);
    update.mockRejectedValueOnce(new ControllerApiError({ status: 409, code: null, message: "", details: null }));
    g.fix();
    await tick(8000);
    g.fix();
    expect(g.current().watching).toBe(false);
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause"]);
  });

  it("keeps a queued fix out of the frame when a poll succeeds but another device owns the grant", async () => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await tick();
    let settle!: (s: PreviewSessionSnapshot) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    await tick(firstReadMs);
    g.fix();
    expect(update).toHaveBeenCalledOnce();
    update.mockRejectedValueOnce(new ControllerApiError({ status: 409, code: null, message: "", details: null }));
    settle(snapshot);
    await tick(100);
    expect(g.current().watching).toBe(false);
    expect(g.deliver.mock.calls.flatMap(([message]) => message.payload.positions))
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: "Leo" })]));
    for (const [message] of g.deliver.mock.calls) {
      expect(message.payload.positions).not.toContainEqual(expect.objectContaining({ id: message.payload.selfId }));
    }
  });

  it("honors Pause locally before the browser delivers its offline event", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix();
    await tick();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await g.client.pause();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.positions()).toEqual([]);
    expect(g.current().watching).toBe(false);
    expect(g.onInterrupted).not.toHaveBeenCalled();
    g.fix();
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(2000);
    expect(g.positions()).toHaveLength(1);
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause"]);
  });

  it("drops a fix received while offline even if the browser skipped the offline event", async () => {
    const g = setup();
    await tick();
    await g.share();
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    g.fix();
    connection.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick();
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share"]);
    expect(g.cancel).not.toHaveBeenCalled();
    expect(g.onInterrupted).not.toHaveBeenCalled();
    expect(g.current()).toMatchObject({ watching: true, viewing: true });
  });

  it("ignores a delayed share grant when the connection has gone offline", async () => {
    const g = setup();
    await tick();
    const pending = g.share();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await pending;
    expect(g.watchSession).not.toHaveBeenCalled();
    expect(g.current()).toMatchObject({ watching: false, pending: false });
  });

  it("retries only Pause and drops the queued fix when the browser stays online", async () => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValueOnce(new TypeError("Upload failed"))
      .mockRejectedValueOnce(new TypeError("Pause failed"));
    g.fix();
    await tick();
    expect(g.current()).toMatchObject({ watching: true, reconnecting: true });
    g.fix();
    await g.client.pause();
    expect(g.current()).toMatchObject({ watching: false, reconnecting: false, disconnected: true });
    expect(g.cancel).toHaveBeenCalledOnce();
    g.fix();
    await tick(8500);
    expect(g.current()).toMatchObject({ watching: false, viewing: true, disconnected: false });
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.positions()).toHaveLength(1);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "fix", "pause", "pause"]);
    expect(update.mock.lastCall?.[2]).toEqual(pause);
  });

  it("marks a private viewer's gap until a verified read restores peers without starting GPS", async () => {
    const g = setup();
    await tick();
    g.client.view();
    await tick();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    const before = payload();
    expect(before.positions).toHaveLength(1);
    get.mockRejectedValueOnce(previewsUnavailable);
    await tick(1000);
    expect(g.current()).toMatchObject({ unavailable: false, session, watching: false, viewing: true, reconnecting: false });
    expect(payload()).toEqual({ selfId: before.selfId, positions: [], reconnecting: true });
    await tick(5000);
    expect(payload()).toEqual(before);
    expect(payload().reconnecting).toBeUndefined();
    expect(g.onInterrupted).not.toHaveBeenCalled();
    expect(g.watchSession).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("sends no updates until the preview broker can confirm access again", async () => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValueOnce(previewsUnavailable);
    g.fix();
    await tick();
    expect(g.current()).toMatchObject({ unavailable: false, session, watching: true, disconnected: true });
    expect(g.positions()).toEqual([]);
    get.mockRejectedValueOnce(previewsUnavailable);
    await tick(4999);
    expect(get).toHaveBeenCalledOnce();
    await tick(1);
    g.fix();
    expect(get).toHaveBeenCalledTimes(2);
    await tick(5100);
    expect(g.positions()).toHaveLength(1);
    expect(update).toHaveBeenCalledTimes(2);
    g.fix();
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", sessionId, shareId });
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.cancel).not.toHaveBeenCalled();
  });

  it("keeps the broker cooldown across wake and membership events while allowing immediate Pause", async () => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValueOnce(previewsUnavailable);
    g.fix();
    await tick(100);
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new CustomEvent("test-session", {
      detail: { projectId: "project", previewId: "preview", conversationId: "chat" },
    }));
    await tick();
    expect(get).toHaveBeenCalledOnce();
    await g.client.pause();
    expect(update.mock.lastCall?.[2]).toEqual(pause);
    expect(g.cancel).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
    await tick(4899);
    expect(get).toHaveBeenCalledOnce();
    await tick(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(g.current()).toMatchObject({ disconnected: false, viewing: true, watching: false });
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 404, 410, 429])("does not treat HTTP %i as a dropped packet", async status => {
    const g = setup();
    await tick();
    await g.share();
    update.mockRejectedValueOnce(new ControllerApiError({ status, code: null, message: "", details: null }));
    g.fix();
    await tick();
    expect(g.cancel).toHaveBeenCalledOnce();
    expect(g.current()).toMatchObject({ watching: false, reconnecting: false });
    expect(g.current().unavailable).toBe([401, 403, 404, 410].includes(status));
    expect(g.positions()).toEqual([]);
  });

  it("ignores callbacks from a previous watch even after an explicit new share", async () => {
    const g = setup();
    await tick();
    await g.share();
    const old = g.watchSession.mock.calls[0][0];
    await g.client.pause();
    await g.share();
    old(buildLocationMessage("watch", coords, Date.now()));
    old(buildLocationError("watch", "denied"));
    await tick();
    expect(update.mock.lastCall?.[2]).toEqual({ op: "share", sessionId });
    expect(g.current().watching).toBe(true);
  });

  it("rejects a delayed personal GPS reading sampled while sharing was paused", async () => {
    const g = setup();
    await tick();
    await g.share();
    await g.client.pause();
    await tick(100);
    const pausedAt = Date.now();
    await tick(1000);
    await g.share();
    g.fix(pausedAt, 7);
    await tick(100);
    expect(update.mock.calls.map(call => call[2].op)).toEqual(["share", "pause", "share"]);
    expect(g.positions()).toHaveLength(1);
    g.fix(Date.now(), 9);
    await tick();
    expect(update.mock.lastCall?.[2]).toMatchObject({ op: "fix", accuracy: 9, sessionId, shareId });
    expect(g.positions()).toHaveLength(2);
  });

  it("keeps only a previously seen alias for a private viewer until a fresh fix or pause", async () => {
    const g = setup();
    await tick();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    get.mockResolvedValueOnce(expired);
    g.client.view();
    await tick();
    expect(g.deliver).not.toHaveBeenCalled();
    await tick(1000);
    const first = payload();
    const { selfId } = first;
    expect(first.lastSeenIds).toEqual([]);
    const id = first.positions[0].id;
    get.mockResolvedValue(expired);
    await tick(1000);
    expect(payload()).toEqual({ selfId, positions: [], lastSeenIds: [id] });
    await tick(1000);
    expect(payload()).toEqual({ selfId, positions: [], lastSeenIds: [id] });
    get.mockResolvedValueOnce(snapshot);
    await tick(1000);
    expect(payload()).toEqual(first);
    await tick(1000);
    expect(payload().lastSeenIds).toEqual([id]);
    get.mockResolvedValueOnce({ ...expired, expiredPeerIds: undefined });
    await tick(1000);
    expect(payload()).toEqual({ selfId, positions: [] });
    await tick(1000);
    expect(payload()).toEqual({ selfId, positions: [] });
    expect(g.watchSession).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each(["pause", "pagehide", "offline"])("forgets expired peers across %s", async reason => {
    const g = setup();
    await tick();
    await g.share();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    const { selfId } = payload();
    const id = g.positions()[0].id;
    get.mockResolvedValue(expired);
    await tick(firstReadMs);
    expect(payload()).toEqual({ selfId, positions: [], lastSeenIds: [id] });
    if (reason === "pause") {
      update.mockResolvedValueOnce(expired);
      await g.client.pause();
    } else {
      window.dispatchEvent(new Event(reason));
      window.dispatchEvent(new Event(reason === "offline" ? "online" : "pageshow"));
    }
    await tick(1000);
    expect(payload().positions).toEqual([]);
    expect(payload().lastSeenIds).toBeUndefined();
  });

  it.each(["expired", "withdrawn", "left"] as const)("distinguishes a late rider from a withdrawal when other riders reconnect first (%s)", async status => {
    const ada = { ...session.members[1], userId: "third-account", name: "Ada" };
    const returning: PreviewSessionSnapshot = {
      ...snapshot,
      session: { ...session, members: [
        session.members[0],
        { ...session.members[1], sharing: false, status: status === "left" ? "left" : "joined" },
        ada,
      ] },
      peers: [{ ...snapshot.peers[0], userId: ada.userId }],
      expiredPeerIds: status === "withdrawn" ? [] : ["other-account"],
    };
    const g = setup();
    await tick();
    await g.share();
    const payload = () => g.deliver.mock.lastCall?.[0].payload;
    const leoId = g.positions()[0].id;
    get.mockImplementationOnce(() => new Promise<PreviewSessionSnapshot>(() => {}));
    get.mockResolvedValue(returning);
    await tick(firstReadMs + 6500);
    expect(payload()).toMatchObject({ positions: [], reconnecting: true });
    expect(payload().lastSeenIds).toBeUndefined();
    await tick(1000);
    expect(g.positions().map((p: { name: string }) => p.name)).toEqual(["Ada"]);
    update.mockResolvedValueOnce(returning);
    g.fix();
    await tick();
    expect(payload().reconnecting).toBeUndefined();
    expect(payload().lastSeenIds).toEqual(status === "expired" ? [leoId] : []);
    expect(JSON.stringify(payload())).not.toMatch(/Leo|account|private-grant/);
    get.mockResolvedValueOnce(snapshot);
    await tick(1100);
    expect(g.positions()[0]).toMatchObject({ id: leoId, name: "Leo" });
    expect(payload().lastSeenIds).toEqual([]);
  });

  it("keeps expired peers separate from active positions and excludes the viewer", async () => {
    const g = setup();
    await tick();
    await g.share();
    g.fix();
    await tick();
    const selfId = g.deliver.mock.lastCall?.[0].payload.selfId;
    expect(selfId).toBeTruthy();
    const id = g.positions()[0].id;
    get.mockResolvedValue({ ...expired, expiredPeerIds: ["my-account", "other-account"] });
    await tick(1100);
    expect(g.deliver.mock.lastCall?.[0].payload).toEqual({
      selfId, positions: [expect.objectContaining({ id: selfId })], lastSeenIds: [id],
    });
    get.mockResolvedValueOnce({ ...expired, expiredPeerIds: [] });
    await tick(1000);
    expect(g.deliver.mock.lastCall?.[0].payload).toEqual({
      selfId, positions: [expect.objectContaining({ id: selfId })],
    });
    expect(JSON.stringify(g.deliver.mock.calls)).not.toMatch(/account|private-grant|room-id/);
  });

  it("removes fixes expired in transit, clears the map on end and never auto-resumes", async () => {
    const g = setup();
    await tick();
    await g.share();
    const selfId = g.deliver.mock.lastCall?.[0].payload.selfId;
    expect(selfId).toBeTruthy();
    const id = g.positions()[0].id;
    get.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({
      ...snapshot, peers: [{ ...snapshot.peers[0], ageMs: 7900 }],
    }), 400)));
    await tick(firstReadMs + 400);
    expect(g.deliver.mock.lastCall?.[0].payload).toEqual({ selfId, positions: [], lastSeenIds: [id] });
    get.mockResolvedValueOnce({ ...snapshot, session: null });
    await tick(1000);
    expect(g.current().session).toBeNull();
    expect(g.deliver.mock.lastCall?.[0].payload).toEqual({ selfId, positions: [] });
    expect(g.onEnded).toHaveBeenCalledOnce();
    expect(g.cancel).toHaveBeenCalledOnce();
    await tick(15000);
    expect(g.watchSession).toHaveBeenCalledOnce();
    expect(g.positions()).toEqual([]);
  });

  it("revokes on page hide, rejects callbacks from the old watch and resumes privately", async () => {
    const g = setup();
    await tick();
    await g.share();
    window.dispatchEvent(new Event("pagehide"));
    g.fix();
    expect(g.positions()).toEqual([]);
    expect(update.mock.lastCall?.[2]).toEqual(pause);
    expect(update.mock.lastCall?.[3]).toMatchObject({ keepalive: true });
    window.dispatchEvent(new Event("pageshow"));
    await tick();
    expect(g.current()).toMatchObject({ watching: false, viewing: true });
    expect(g.positions()).toHaveLength(1);
    expect(g.watchSession).toHaveBeenCalledOnce();
  });

  it("drops the old view on disconnection and ignores mismatched conversations", async () => {
    const g = setup();
    await tick();
    await g.share();
    get.mockRejectedValueOnce(new Error("offline"));
    await tick(firstReadMs);
    expect(g.current()).toMatchObject({ watching: false, error: expect.stringMatching(/connection lost/) });
    expect(g.positions()).toEqual([]);
    get.mockResolvedValueOnce({ ...snapshot, session: { ...session, conversationId: "elsewhere" } });
    await tick(2000);
    expect(g.current()).toMatchObject({ session: null, viewing: false, error: null });
    expect(g.positions()).toEqual([]);
  });
});
