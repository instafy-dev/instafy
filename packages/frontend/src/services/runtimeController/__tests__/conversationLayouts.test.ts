import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationLayoutWire } from "../conversationLayoutContract";
import { requestConversationLayout as request, type ConversationLayoutRequest } from "../conversationLayouts";

const core = vi.hoisted(() => ({
  resolve: vi.fn(), caller: vi.fn(),
  error: vi.fn(async (response: Response, fallback: string) => {
    const data = await response.json().catch(() => null);
    return { message: data?.message ?? fallback, code: data?.code ?? null };
  }),
}));
vi.mock("../core", () => ({
  runtimeControllerEnabled: true,
  resolveControllerRequestContext: core.resolve,
  controllerRequestContextUserId: core.caller,
  readControllerApiError: core.error,
}));

const session = { baseUrl: "https://controller.test", accessToken: "test-token" };
const scope = {
  userId: "11111111-1234-4111-8111-111111111111",
  projectId: "22222222-1234-4222-8222-222222222222",
  conversationId: "33333333-1234-4333-8333-333333333333",
};
const revision = "44444444-1234-4444-8444-444444444444";
const next = "55555555-1234-4555-8555-555555555555";
const layout: ConversationLayoutWire = {
  schemaVersion: 1, files: ["walk.md", "marker.glb"], previewIds: [],
  activeId: "chat", resourceId: "file:marker.glb", context: "paused",
};
const url = `${session.baseUrl}/conversations/${scope.conversationId}/layout?expectedUserId=${scope.userId}&expectedProjectId=${scope.projectId}`;
const fetchMock = vi.fn<typeof fetch>();
const read = () => ({ ...scope, method: "GET" as const, signal: new AbortController().signal });
const write = () => ({ ...read(), method: "PUT" as const, baseRevision: revision, layout });

describe("personal conversation layout transport", () => {
  beforeEach(() => {
    core.resolve.mockReset().mockResolvedValue(session);
    core.caller.mockReset().mockReturnValue(scope.userId);
    core.error.mockClear();
    vi.stubGlobal("fetch", fetchMock.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("binds reads to the current session, project and chat, distinguishing first read and clear", async () => {
    for (const snapshot of [{ revision: null, layout: null }, { revision, layout: null }, { revision, layout }]) {
      fetchMock.mockResolvedValueOnce(Response.json(snapshot));
      expect(await request(read())).toStrictEqual({ kind: "ok", ...snapshot });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
      method: "GET", cache: "no-store", credentials: "omit", redirect: "error",
      headers: expect.objectContaining({ authorization: "Bearer test-token" }),
    }));
    expect(fetchMock.mock.calls[0][1]?.body).toBeUndefined();
  });

  it("sends a fixed copy of only the PUT fields and requires a new revision even on clear", async () => {
    const files = Object.assign([...layout.files], { toJSON: () => ["private"] });
    const input = { ...write(), baseRevision: null, layout: { ...layout, files }, draft: "private" };
    fetchMock.mockResolvedValueOnce(Response.json({ revision, layout }));
    const saved = request(input);
    files.push("late.md");
    expect(await saved).toStrictEqual({ kind: "ok", revision, layout });
    const [target, init] = fetchMock.mock.calls[0];
    expect(target).toBe(url);
    expect(init).toMatchObject({ method: "PUT", headers: { "content-type": "application/json" } });
    expect(JSON.parse(String(init?.body))).toStrictEqual({ baseRevision: null, layout });

    fetchMock.mockResolvedValueOnce(Response.json({ revision: next, layout: null }));
    expect(await request({ ...write(), layout: null })).toStrictEqual({ kind: "ok", revision: next, layout: null });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toStrictEqual({ baseRevision: revision, layout: null });
  });

  it("refuses malformed scopes, partial writes and unexpected layout fields before sending", async () => {
    for (const change of [{ userId: "bad" }, { projectId: "" }, { conversationId: "../other" },
      { baseRevision: undefined }, { layout: undefined }, { baseRevision: "wrong" },
      { layout: { ...layout, pageTitle: "private" } }, { layout: { ...layout, files: [".envrc"] } }]) {
      expect(await request({ ...write(), ...change } as ConversationLayoutRequest)).toEqual({ kind: "invalid" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never sends against a missing session or a known different account", async () => {
    core.resolve.mockResolvedValueOnce({ ...session, accessToken: null });
    expect(await request(read())).toEqual({ kind: "unavailable" });
    core.caller.mockReturnValueOnce(scope.projectId);
    expect(await request(write())).toEqual({ kind: "unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [404, "", "unsupported"], [404, "Conversation not found", "unsupported"],
    [404, JSON.stringify({ message: "Conversation not found" }), "unsupported"],
    [404, JSON.stringify({ message: "Unavailable", code: "conversation_layout_unavailable" }), "revoked"],
    [403, "", "unavailable"], [409, "", "conflict"], [503, "", "unavailable"], [401, "", "unavailable"],
  ] as const)("classifies HTTP %s (%s) as %s without retrying", async (status, body, kind) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status }));
    expect(await request(write())).toEqual({ kind });
    expect(fetchMock).toHaveBeenCalledOnce();
    if (status === 401) expect(core.error).toHaveBeenCalledWith(expect.any(Response), expect.any(String), session);
  });

  it("rejects malformed, stale and mismatched successful replies", async () => {
    for (const reply of [{ revision }, { layout }, { revision: null, layout }, { revision: 1, layout },
      { revision, layout, extra: true }, { revision, layout: { ...layout, activeId: "browser" } }]) {
      fetchMock.mockResolvedValueOnce(Response.json(reply));
      expect(await request(read())).toEqual({ kind: "invalid" });
    }
    for (const reply of [{ revision, layout }, { revision: next, layout: null }, { revision: null, layout: null }]) {
      fetchMock.mockResolvedValueOnce(Response.json(reply));
      expect(await request(write())).toEqual({ kind: "invalid" });
    }
    fetchMock.mockResolvedValueOnce(new Response("not JSON"));
    expect(await request(read())).toEqual({ kind: "invalid" });
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(await request(write())).toEqual({ kind: "unavailable" });
  });

  it("cancels while waiting for credentials or a reply and ignores late success", async () => {
    const before = new AbortController();
    core.resolve.mockImplementationOnce(async () => { before.abort(); return session; });
    await expect(request({ ...write(), signal: before.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    const during = new AbortController();
    fetchMock.mockImplementationOnce(async () => {
      during.abort();
      return Response.json({ revision, layout });
    });
    await expect(request({ ...read(), signal: during.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
