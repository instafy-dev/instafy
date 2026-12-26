import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPreviewSession, listPreviewSessions, mapPreviewSessionEvent, updatePreviewSession } from "../previewSessions";

vi.mock("../core", async importOriginal => {
  const { ControllerApiError } = await importOriginal<typeof import("../core")>();
  return {
    ControllerApiError,
    runtimeControllerEnabled: true,
    resolveControllerRequestContext: vi.fn().mockResolvedValue({ baseUrl: "http://controller.test", accessToken: "test-session" }),
    readControllerApiError: async (response: Response) => ({ status: response.status, message: "Failed", code: null, details: null }),
  };
});

const projectId = "22222222-2222-4222-8222-222222222222";
const previewId = "11111111-1111-4111-8111-111111111111";
const conversationId = "33333333-3333-4333-8333-333333333333";
const sessionId = "44444444-4444-4444-8444-444444444444";
const organizerUserId = "55555555-5555-4555-8555-555555555555";
const userId = "66666666-6666-4666-8666-666666666666";
const shareId = "77777777-7777-4777-8777-777777777777";
const previewGeneration = "a".repeat(64);
const session = {
  sessionId, previewId, previewGeneration, conversationId, organizerUserId, previewTitle: "Innsbruck",
  createdAt: "2026-01-30T12:00:00Z", expiresAt: "2026-01-30T16:00:00Z",
  members: [
    { userId: organizerUserId, name: "Mia", status: "joined", sharing: false },
    { userId, name: "Leo", status: "joined", sharing: true },
  ],
};
const point = { latitude: 47.29, longitude: 11.4, activity: "snowboard", accuracy: 10, heading: null };
const peer = { ...point, ageMs: 300, userId };
const route = `http://controller.test/projects/${projectId}/previews/${previewId}/shared-session`;
const fetchMock = vi.fn();

describe("shared preview session client", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts only a paired, scoped notification receipt on a membership invalidation", () => {
    const scope = { projectId, previewId, conversationId };
    const data = { ...scope, action: "join", notificationEventId: sessionId, title: "Untrusted", latitude: 47, shareId };
    expect(mapPreviewSessionEvent(projectId, conversationId, data)).toEqual({ ...scope, action: "join", notificationEventId: sessionId });
    expect(mapPreviewSessionEvent(projectId, conversationId, { ...data, action: "fix" })).toEqual(scope);
    expect(mapPreviewSessionEvent(projectId, conversationId, { ...data, notificationEventId: "bad" })).toEqual(scope);
    expect(mapPreviewSessionEvent(projectId, userId, data)).toBeNull();
  });

  it("only keeps chat-scoped summaries, never coordinates, viewer addresses or share IDs", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ sessions: [
      { ...session, peers: [peer], expiredPeerIds: [userId], shareId, viewerUrl: "http://example.test", members: session.members.map(member => ({ ...member, ...point })) },
      { ...session, conversationId: projectId }, { ...session, sessionId: "../../wrong" }, { ...session, members: [] },
      { ...session, previewGeneration: undefined }, { ...session, previewGeneration: "invalid" },
    ] })));
    expect(await listPreviewSessions(projectId, conversationId)).toEqual([session]);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://controller.test/projects/${projectId}/conversations/${conversationId}/shared-sessions`,
      expect.objectContaining({ method: "GET", headers: expect.objectContaining({ authorization: "Bearer test-session" }) }),
    );
  });

  it("drops stale, out-of-bounds, malformed and non-member positions and ignores unrequested share IDs", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ session, shareId, peers: [
      { ...peer, ageMs: 8000 }, { ...peer, heading: 360 }, { ...peer, latitude: -91 }, { ...peer, accuracy: 120 },
      { ...peer, activity: "<bike>" }, { ...peer, userId: projectId }, { ...peer, userId: organizerUserId },
      { ...peer, ignored: 1 },
    ] })));
    expect(await getPreviewSession(projectId, previewId)).toEqual({ session, peers: [peer], shareId: null });
    expect(fetchMock).toHaveBeenCalledWith(route, expect.objectContaining({ method: "GET" }));
  });

  it("accepts expiry only for joined members with no current position", async () => {
    const roster = { ...session, members: [
      ...session.members, { userId: shareId, status: "left", sharing: false, name: "Former" },
    ] };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      session: roster, peers: [peer],
      expiredPeerIds: [userId, organizerUserId, shareId, projectId, organizerUserId, null, peer, "bad"],
    })));
    expect(await getPreviewSession(projectId, previewId)).toEqual({
      session: roster, peers: [peer], expiredPeerIds: [organizerUserId], shareId: null,
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ session, expiredPeerIds: organizerUserId })));
    expect(await getPreviewSession(projectId, previewId)).toEqual({ session, peers: [], shareId: null });
  });

  it("only accepts nonnegative whole milliseconds for snapshot timing", async () => {
    for (const snapshotElapsedMs of [0, 1200, -1, 0.1, "12", null, Number.MAX_SAFE_INTEGER + 1]) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ session, shareId, snapshotElapsedMs })));
      const result = await updatePreviewSession(projectId, previewId, { op: "share", sessionId });
      expect(result.snapshotElapsedMs).toBe(snapshotElapsedMs === 0 || snapshotElapsedMs === 1200 ? snapshotElapsedMs : undefined);
    }
  });

  it("can recheck a fix after authentication and before serializing or sending any coordinates", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ session, peers: [] })));
    const fix = { op: "fix" as const, sessionId, shareId, ...point, sampleAgeMs: 0 };
    let age = 0;
    const request = updatePreviewSession(projectId, previewId, fix, { beforeSend: () => { fix.sampleAgeMs = age; } });
    age = 200;
    await request;
    expect(fetchMock).toHaveBeenLastCalledWith(route, expect.objectContaining({ body: JSON.stringify({ ...fix, sampleAgeMs: 200 }) }));
    await expect(updatePreviewSession(projectId, previewId, fix, { beforeSend: () => { throw new Error("expired"); } })).rejects.toThrow("expired");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("binds an invitation to the current conversation and the mounted viewer’s generation", async () => {
    const invite = { op: "invite" as const, conversationId, previewGeneration, inviteeUserIds: [userId] };
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ session, peers: [] })));
    await expect(updatePreviewSession(projectId, previewId, invite)).resolves.toMatchObject({ session });
    expect(fetchMock).toHaveBeenLastCalledWith(route, expect.objectContaining({ method: "POST", body: JSON.stringify(invite) }));
    await expect(updatePreviewSession(projectId, previewId, { ...invite, conversationId: projectId })).rejects.toThrow();
    await expect(updatePreviewSession(projectId, previewId, { ...invite, previewGeneration: "b".repeat(64) })).rejects.toThrow();
  });

  it("only accepts a share identifier from Share, relays a fix and supports pagehide Pause", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ session, shareId, peers: [] })));
    expect((await updatePreviewSession(projectId, previewId, { op: "share", sessionId })).shareId).toBe(shareId);
    const fix = { op: "fix" as const, sessionId, shareId, ...point };
    expect((await updatePreviewSession(projectId, previewId, fix)).shareId).toBeNull();
    expect(fetchMock).toHaveBeenLastCalledWith(route, expect.objectContaining({ method: "POST", body: JSON.stringify(fix) }));
    await updatePreviewSession(projectId, previewId, { op: "pause", sessionId, shareId }, { keepalive: true });
    expect(fetchMock).toHaveBeenLastCalledWith(route, expect.objectContaining({ keepalive: true, body: JSON.stringify({ op: "pause", sessionId, shareId }) }));
  });

  it("never revives peers on end or passes through a different session", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ session: null, shareId, peers: [peer] })));
    expect(await getPreviewSession(projectId, previewId)).toEqual({ session: null, shareId: null, peers: [] });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ session, peers: [peer] })));
    await expect(updatePreviewSession(projectId, previewId, { op: "join", sessionId: projectId })).rejects.toThrow();
  });

  it.each([401, 403, 404, 409, 429])("surfaces controller status %i", async status => {
    fetchMock.mockResolvedValue(new Response("{}", { status }));
    await expect(getPreviewSession(projectId, previewId)).rejects.toMatchObject({ status });
  });
});
