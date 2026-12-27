import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  signal: vi.fn(),
}));

vi.mock("../runtimeController/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtimeController/core")>()),
  runtimeControllerEnabled: true,
  normalizeOriginEndpointForClient: (value: string) => value,
}));
vi.mock("../runtimeController/origins", () => ({ requestOriginAccessToken: mocks.token }));
vi.mock("../runtimeController/workspaceLeases", () => ({
  acquireWorkspaceLease: mocks.acquire,
  releaseWorkspaceLease: mocks.release,
}));
vi.mock("../runtimeController/workspaceVersioningCache", () => ({ noteVersioningSignal: mocks.signal }));

import { ControllerApiError } from "../runtimeController/core";
import { instafyClientHeaderValue } from "../runtimeController/originRequest";
import {
  dismissWorkspaceRecoveryFromController,
  fetchWorkspaceGitDiffFromController,
  fetchWorkspaceGitHistoryFromController,
  fetchWorkspaceGitHistoryReviewFromController,
  fetchWorkspaceGitStatusFromController,
  fetchWorkspaceRecoveryFromController,
  REVERT_ROUTE_UNAVAILABLE_MESSAGE,
  restoreWorkspaceRecoveryFromController,
  revertWorkspaceGitCommitFromController,
  revertWorkspaceGitPathsFromController,
  syncWorkspaceGitToRemoteFromController,
} from "../runtimeController/workspaceGit";

const ENDPOINT = "https://controller.test/origin/gateway";

function token(overrides: Record<string, unknown> = {}) {
  return {
    originId: "gateway",
    endpoint: ENDPOINT,
    mode: "hosted",
    token: "origin-token",
    expiresIn: 60,
    scopes: ["fs.read"],
    leaseId: null,
    ...overrides,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function fetchMock() {
  return vi.mocked(fetch);
}

function lastRequest() {
  const calls = fetchMock().mock.calls;
  const [url, init] = calls[calls.length - 1];
  return { url: String(url), init: init ?? {} };
}

function readHeaders() {
  return {
    authorization: "Bearer origin-token",
    accept: "application/json",
    "x-instafy-client": instafyClientHeaderValue(),
  };
}

function writeHeaders() {
  return {
    authorization: "Bearer origin-token",
    "content-type": "application/json",
    accept: "application/json",
    "x-instafy-client": instafyClientHeaderValue(),
  };
}

function historyEntry(index: number, extra: Record<string, unknown> = {}) {
  return {
    commit: `c${index}`.padEnd(40, "0"),
    shortCommit: `c${index}`,
    committedAt: "2026-10-04T10:00:00Z",
    authorName: "Ada",
    authorEmail: "ada@users.noreply.instafy.dev",
    subject: `Update file ${index}`,
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.token.mockResolvedValue(token());
  mocks.acquire.mockResolvedValue({ leaseId: "lease-1" });
  mocks.release.mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async () => json(200, {})));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("incomplete Git write responses", () => {
  const request = { projectId: "p", routing: "default" } as const;

  it.each([
    ["sync", () => syncWorkspaceGitToRemoteFromController(request)],
    ["path undo", () => revertWorkspaceGitPathsFromController({ ...request, paths: ["file"] })],
    ["version undo", () => revertWorkspaceGitCommitFromController({ ...request, commit: "abc" })],
    ["restore", () => restoreWorkspaceRecoveryFromController({ ...request, ref: "refs/instafy/recovery/o/x" })],
    ["dismiss", () => dismissWorkspaceRecoveryFromController({ ...request, ref: "refs/instafy/recovery/o/x", rev: "r" })],
  ] as const)("never confirms or replays %s after truncated JSON", async (_operation, run) => {
    fetchMock().mockResolvedValueOnce(new Response('{"rev":"abc","conflictedPaths":['));
    const result = await run();
    expect(result?.ok).toBe(false);
    const error = result && !result.ok && ("errorInfo" in result ? result.errorInfo : result.error);
    expect(error).toMatchObject({ status: 200, code: "write_unconfirmed", routeUnavailable: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.signal).not.toHaveBeenCalled();
  });

  it.each(["", "null", "[]", "true"])("does not confirm a revert from %j", async body => {
    fetchMock().mockResolvedValueOnce(new Response(body));
    const result = await revertWorkspaceGitCommitFromController({ ...request, commit: "abc" });
    expect(result).toMatchObject({ ok: false, code: "write_unconfirmed", conflict: false });
  });

  it("preserves HTTP conflicts even when their body cannot be read", async () => {
    const response = new Response("conflict", { status: 409 });
    await response.text();
    fetchMock().mockResolvedValueOnce(response);
    const result = await revertWorkspaceGitCommitFromController({ ...request, commit: "abc" });
    expect(result).toMatchObject({ ok: false, conflict: true, errorInfo: { status: 409 } });
  });
});

describe("legacy requests are unchanged apart from X-Instafy-Client", () => {
  it("status", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, dirtyCount: 0, dirtyPaths: [] }));
    const status = await fetchWorkspaceGitStatusFromController({ projectId: "p", limit: 5 });
    expect(mocks.token.mock.calls[0][0]).toEqual({
      projectId: "p",
      protocol: "http",
      scopes: ["fs.read"],
      preferHosted: true,
      originId: null,
      accessToken: null,
      forceRefresh: false,
    });
    const { url, init } = lastRequest();
    expect(url).toBe(`${ENDPOINT}/git/status?limit=5`);
    expect(init.headers).toEqual(readHeaders());
    expect(init.cache).toBe("no-store");
    expect(status?.stateless).toBe(false);
    expect(mocks.signal).not.toHaveBeenCalled();
  });

  it("history keeps the 12-entry clamp and sends no skip", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, entries: [historyEntry(1)] }));
    const history = await fetchWorkspaceGitHistoryFromController({ projectId: "p", limit: 20 });
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ preferHosted: true });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/history?limit=12`);
    expect(lastRequest().init.headers).toEqual(readHeaders());
    expect(history?.entries[0]).toEqual({
      commit: historyEntry(1).commit,
      shortCommit: "c1",
      committedAt: "2026-10-04T10:00:00Z",
      authorName: "Ada",
      authorEmail: "ada@users.noreply.instafy.dev",
      subject: "Update file 1",
      resolvedBy: null,
    });
    expect(history?.hasMore).toBe(false);
  });

  it("diff and review", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, diff: "", entries: [] }));
    await fetchWorkspaceGitDiffFromController({ projectId: "p", path: "a.md", commit: "c", base: "b" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/diff?path=a.md&commit=c&base=b`);
    expect(lastRequest().init.headers).toEqual(readHeaders());
    await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/history/review?commit=c`);
    expect(mocks.token.mock.calls[1][0]).toEqual({
      projectId: "p",
      protocol: "http",
      scopes: ["fs.read"],
      preferHosted: true,
      originId: null,
      accessToken: null,
    });
  });

  it("sync sends the default message and keeps the error text", async () => {
    fetchMock().mockResolvedValue(json(409, { error: "conflict", code: "not_saved", gitSyncStatus: "unpublished", recoveryRef: "refs/instafy/recovery/o/n" }));
    const result = await syncWorkspaceGitToRemoteFromController({ projectId: "p", paths: ["a.md"] });
    expect(mocks.token.mock.calls[0][0]).toEqual({
      projectId: "p",
      protocol: "http",
      scopes: ["fs.write"],
      preferHosted: true,
      originId: null,
      leaseId: "lease-1",
      accessToken: null,
      forceRefresh: false,
    });
    const { url, init } = lastRequest();
    expect(url).toBe(`${ENDPOINT}/git/sync`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ message: "instafy: sync", paths: ["a.md"] }));
    expect(init.headers).toEqual(writeHeaders());
    expect(result).toMatchObject({ ok: false, conflict: true });
    expect(result?.error).toMatch(/^origin git sync failed \(409\): /);
    expect(result?.errorInfo).toMatchObject({ code: "not_saved" });
    expect(result?.report?.recoveryRef).toBe("refs/instafy/recovery/o/n");
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("path revert", async () => {
    fetchMock().mockResolvedValue(json(200, { reverted: ["a"], removed: [] }));
    await revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"] });
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ preferHosted: true, leaseId: "lease-1" });
    expect(lastRequest().init.body).toBe(JSON.stringify({ paths: ["a"] }));
    expect(lastRequest().init.headers).toEqual(writeHeaders());
  });
});

describe("default routing", () => {
  it("status pins the origin, omits preferHosted and reports stateless", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, dirtyCount: 0, dirtyPaths: [], stateless: true }));
    const status = await fetchWorkspaceGitStatusFromController({ projectId: "p", originId: "gateway", limit: 1, routing: "default" });
    const mint = mocks.token.mock.calls[0][0];
    expect(mint).toMatchObject({ originId: "gateway" });
    expect(mint).not.toHaveProperty("preferHosted");
    expect(status?.stateless).toBe(true);
    expect(mocks.signal).toHaveBeenCalledWith("gateway", "stateless");
  });

  it("history pages with skip, allows 50 and parses firstParent, actor and hasMore", async () => {
    const entries = Array.from({ length: 20 }, (_, index) =>
      historyEntry(index, index === 0 ? { firstParent: "p0", actor: "service" } : index === 1 ? { first_parent: "p1", actor: "robot" } : {}),
    );
    fetchMock().mockResolvedValue(json(200, { supported: true, entries }));
    const history = await fetchWorkspaceGitHistoryFromController({ projectId: "p", limit: 20, skip: 20, routing: "default" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/history?limit=20&skip=20`);
    expect(history?.entries[0]).toMatchObject({ firstParent: "p0", actor: "service" });
    expect(history?.entries[1]).toMatchObject({ firstParent: "p1" });
    expect(history?.entries[1]).not.toHaveProperty("actor");
    expect(history?.entries[2]).not.toHaveProperty("firstParent");
    expect(history?.hasMore).toBe(true);

    await fetchWorkspaceGitHistoryFromController({ projectId: "p", limit: 80, routing: "default" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/history?limit=50`);
  });

  it("history prefers the origin's hasMore", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, entries: [historyEntry(1)], hasMore: false }));
    expect((await fetchWorkspaceGitHistoryFromController({ projectId: "p", limit: 1, routing: "default" }))?.hasMore).toBe(false);
    fetchMock().mockResolvedValue(json(200, { supported: true, entries: [historyEntry(1)], has_more: true }));
    expect((await fetchWorkspaceGitHistoryFromController({ projectId: "p", limit: 20, routing: "default" }))?.hasMore).toBe(true);
  });

  it("never relabels a different revision as a pinned saved version", async () => {
    const query = { projectId: "p", originId: "origin", commit: "a".repeat(40), routing: "default" } as const;
    const entries = [{ path: "shelf.glb", code: "M" }];
    for (const commit of ["b".repeat(40), undefined]) {
      fetchMock().mockResolvedValueOnce(json(200, { supported: true, entries, commit }));
      expect(await fetchWorkspaceGitHistoryReviewFromController(query)).toMatchObject({
        entries: [], error: expect.stringContaining("verify"),
      });
    }
    fetchMock().mockResolvedValueOnce(json(200, { supported: true, entries, commit: query.commit }));
    expect(await fetchWorkspaceGitHistoryReviewFromController(query)).toMatchObject({ entries, error: null });
  });

  it("diff and review read from a recovery ref", async () => {
    fetchMock().mockResolvedValue(json(200, { supported: true, diff: "", entries: [] }));
    await fetchWorkspaceGitDiffFromController({ projectId: "p", path: "a", base: "b", commit: "c", ref: "refs/instafy/recovery/o/n", routing: "default" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/diff?path=a&commit=c&base=b&ref=refs%2Finstafy%2Frecovery%2Fo%2Fn`);
    await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c", ref: "refs/instafy/recovery/o/x", routing: "default" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/history/review?commit=c&ref=refs%2Finstafy%2Frecovery%2Fo%2Fx`);
    expect(mocks.token.mock.calls[1][0]).not.toHaveProperty("preferHosted");
  });

  it("review reports the origin's code and Retry-After when the gateway is still fetching", async () => {
    fetchMock().mockResolvedValue(
      json(503, { error: "the workspace is still being fetched", code: "fetch_pending" }, { "retry-after": "2" }),
    );
    const review = await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c", routing: "default" });
    expect(review).toMatchObject({
      supported: true,
      commit: "c",
      entries: [],
      busy: false,
      error: "Unable to load saved version changes right now. Try Refresh.",
      errorInfo: { status: 503, code: "fetch_pending", retryAfterMs: 2000 },
    });

    // A plain failure still reports its status; a success carries no error.
    fetchMock().mockResolvedValue(json(502, { error: "upstream" }));
    const failed = await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c", routing: "default" });
    expect(failed?.errorInfo).toMatchObject({ status: 502 });
    expect(failed?.errorInfo?.code).toBeUndefined();
    fetchMock().mockResolvedValue(json(200, { supported: true, entries: [] }));
    const ok = await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c", routing: "default" });
    expect(ok).not.toHaveProperty("errorInfo");
  });

  it.each(["mirror_reset", "disk_full"])("review reports %s with its Retry-After", async (code) => {
    fetchMock().mockResolvedValue(json(503, { error: "try again in a moment", code }, { "retry-after": "2" }));
    const review = await fetchWorkspaceGitHistoryReviewFromController({ projectId: "p", commit: "c", routing: "default" });
    expect(review).toMatchObject({ supported: true, busy: false, errorInfo: { status: 503, code, retryAfterMs: 2000 } });
  });

  it("sync never omits the message and parses a Desktop publish report", async () => {
    fetchMock().mockResolvedValue(
      json(200, {
        rev: "p",
        baseRev: "r",
        gitSyncStatus: "partial",
        conflictedPaths: ["b.md"],
        rejectedPaths: [{ path: ".env", reason: "secret", keptSavedVersion: false }],
        recoveryRef: "refs/instafy/recovery/o/n",
        recoveryRefs: [],
        checkoutMoved: true,
        unpushedRefs: 0,
      }),
    );
    const result = await syncWorkspaceGitToRemoteFromController({ projectId: "p", originId: "desk", routing: "default" });
    // Older origins would otherwise write a subject naming the user.
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({ message: "instafy: sync" });
    expect(mocks.token.mock.calls[0][0]).not.toHaveProperty("preferHosted");
    expect(result).toMatchObject({ ok: true, rev: "p", baseRev: "r" });
    expect(result?.report).toMatchObject({ gitSyncStatus: "partial", conflictedPaths: ["b.md"], recoveryRef: "refs/instafy/recovery/o/n" });
  });

  it.each([undefined, null, "", "   "])("sync with message %j still sends a non-empty message", async (message) => {
    fetchMock().mockResolvedValue(json(200, { rev: "m" }));
    await syncWorkspaceGitToRemoteFromController({ projectId: "p", originId: "desk", message, paths: ["a"], routing: "default" });
    const body = JSON.parse(String(lastRequest().init.body)) as { message?: unknown };
    expect(typeof body.message).toBe("string");
    expect(String(body.message).trim().length).toBeGreaterThan(0);
    expect(body).toEqual({ message: "instafy: sync", paths: ["a"] });
  });

  it.each([true, false])("keeps the chat receipt acknowledgment (%s) separate from the Git publish result", async (recorded) => {
    fetchMock().mockResolvedValue(json(200, {
      rev: "new", baseRev: "old", gitSyncStatus: "published", chatSaveRecorded: recorded,
    }));
    const result = await syncWorkspaceGitToRemoteFromController({
      projectId: "p", originId: "desk", routing: "default", chatSaveMessageId: "msg", paths: ["a"],
    });
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({
      message: "instafy: sync", paths: ["a"], chatSaveMessageId: "msg",
    });
    expect(result).toMatchObject({ ok: true, rev: "new", baseRev: "old", chatSaveRecorded: recorded });
  });

  it("sync reads the stateless answer", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "m", baseRev: "m", committed: false }));
    const result = await syncWorkspaceGitToRemoteFromController({ projectId: "p", paths: ["a"], message: "Update a", routing: "default" });
    expect(lastRequest().init.body).toBe(JSON.stringify({ message: "Update a", paths: ["a"] }));
    expect(result).toMatchObject({ ok: true, committed: false });
    expect(result?.report).toBeUndefined();
  });

  it("a stateless path discard refusal is a versioning signal", async () => {
    fetchMock().mockResolvedValue(json(400, { error: "discarding changes is not available on a cloud space", code: "not_supported" }));
    const result = await revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"] });
    expect(result?.errorInfo?.code).toBe("not_supported");
    expect(mocks.signal).toHaveBeenCalledWith("gateway", "not_supported");
  });
});

describe("default-routed sync and path revert use the shared write lease", () => {
  const holder = "0f8b2c1e-1111-4222-8333-444455556666";
  const leaseRefusal = () =>
    new ControllerApiError({
      status: 409,
      message: `project currently leased by ${holder} until 2026-10-04T10:00:00Z`,
      code: null,
      details: null,
    });

  it.each([
    ["sync", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", originId: "desk", routing: "default" })],
    ["path revert", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], originId: "desk", routing: "default" })],
  ])("%s maps a lease held by someone else to lease_conflict without the holder id", async (_label, run) => {
    mocks.acquire.mockRejectedValue(leaseRefusal());
    const result = await run();
    expect(result).toMatchObject({ ok: false, conflict: false, errorInfo: { status: 409, code: "lease_conflict" } });
    expect(JSON.stringify(result)).not.toContain(holder);
    expect(fetch).not.toHaveBeenCalled();
    for (const call of vi.mocked(console.warn).mock.calls) {
      expect(JSON.stringify(call)).not.toContain(holder);
    }
  });

  it.each([
    ["sync", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" })],
    ["path revert", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], routing: "default" })],
  ])("%s reports a failed mint as token_unavailable and releases the lease", async (_label, run) => {
    mocks.token.mockResolvedValue(null);
    const result = await run();
    expect(result).toMatchObject({ ok: false, errorInfo: { code: "token_unavailable" }, error: "failed to obtain origin token" });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it.each([
    ["sync", "git/sync", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" })],
    ["path revert", "git/revert", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], routing: "default" })],
  ])("%s never follows a 401 re-mint to another origin", async (_label, path, run) => {
    mocks.token
      .mockResolvedValueOnce(token({ originId: "desk", endpoint: "https://controller.test/origin/desk" }))
      .mockResolvedValueOnce(token({ originId: "gateway", endpoint: ENDPOINT, token: "other" }));
    fetchMock().mockResolvedValueOnce(new Response("", { status: 401 })).mockResolvedValue(json(200, { rev: "x" }));
    const result = await run();
    const urls = fetchMock().mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([`https://controller.test/origin/desk/${path}`]);
    expect(JSON.parse(String(lastRequest().init.body))).toEqual(
      path === "git/sync" ? { message: "instafy: sync" } : { paths: ["a"] },
    );
    expect(mocks.token.mock.calls[1][0]).toMatchObject({ originId: "desk", leaseId: "lease-1", forceRefresh: true });
    expect(result?.ok).toBe(false);
  });

  const throwingMintCases = [
    ["sync, unpinned", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" }), true],
    ["sync, pinned", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", originId: "desk", routing: "default" }), true],
    ["sync, caller-held lease", () => syncWorkspaceGitToRemoteFromController({ projectId: "p", leaseId: "held", routing: "default" }), false],
    ["path revert, unpinned", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], routing: "default" }), true],
    ["path revert, pinned", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], originId: "desk", routing: "default" }), true],
    ["path revert, caller-held lease", () => revertWorkspaceGitPathsFromController({ projectId: "p", paths: ["a"], leaseId: "held", routing: "default" }), false],
  ] as const;

  it.each(throwingMintCases)("%s resolves a throwing first mint as token_unavailable", async (_label, run, acquires) => {
    mocks.token.mockRejectedValue(new Error("request origin access token failed (503)"));
    const result = await run();
    expect(result).toMatchObject({ ok: false, conflict: false, errorInfo: { status: 0, code: "token_unavailable" } });
    expect(fetch).not.toHaveBeenCalled();
    if (acquires) {
      expect(mocks.release).toHaveBeenCalledOnce();
      expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ leaseId: "lease-1" }));
    } else {
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(mocks.release).not.toHaveBeenCalled();
      expect(mocks.token.mock.calls[0][0]).toMatchObject({ leaseId: "held" });
    }
  });

  // Undo of a change a Stop left unsaved asks the folder's own origin to keep
  // what it undoes, and to put back only what each file still holds as the
  // turn left it.
  it("path revert sends keep and what each file is expected to hold", async () => {
    mocks.token.mockResolvedValue(token({ originId: "runtime-origin", endpoint: "https://controller.test/origin/rt" }));
    fetchMock().mockResolvedValue(json(200, { ok: true, reverted: ["sites/a/app.js"], removed: ["sites/a/new.html"] }));
    const result = await revertWorkspaceGitPathsFromController({
      projectId: "p",
      paths: ["sites/a/app.js", "sites/a/new.html"],
      originId: "runtime-origin",
      routing: "default",
      keep: true,
      expected: { "sites/a/app.js": "a".repeat(40), "sites/a/new.html": "b".repeat(40) },
    });
    expect(lastRequest().url).toBe("https://controller.test/origin/rt/git/revert");
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({
      paths: ["sites/a/app.js", "sites/a/new.html"],
      keep: true,
      expected: { "sites/a/app.js": "a".repeat(40), "sites/a/new.html": "b".repeat(40) },
    });
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ originId: "runtime-origin", leaseId: "lease-1" });
    expect(result).toMatchObject({ ok: true, reverted: ["sites/a/app.js"], removed: ["sites/a/new.html"] });
    // A file changed since: the origin put nothing back, and names it.
    fetchMock().mockResolvedValue(json(409, { error: "files changed since the turn left them", code: "head_moved", paths: ["sites/a/app.js"] }));
    const refused = await revertWorkspaceGitPathsFromController({
      projectId: "p", paths: ["sites/a/app.js"], originId: "runtime-origin", routing: "default", keep: true,
      expected: { "sites/a/app.js": "a".repeat(40) },
    });
    expect(refused).toMatchObject({ ok: false, errorInfo: { status: 409, code: "head_moved", paths: ["sites/a/app.js"] } });
  });

  // Undo of a saved change: the folder's origin brings its checkout to the
  // new saved version.
  it("path revert sends the saved version an Undo made", async () => {
    mocks.token.mockResolvedValue(token({ originId: "runtime-origin", endpoint: "https://controller.test/origin/rt" }));
    fetchMock().mockResolvedValue(json(200, { ok: true, moved: true, reverted: ["sites/a/app.js"], removed: [] }));
    const result = await revertWorkspaceGitPathsFromController({
      projectId: "p",
      paths: ["sites/a/app.js"],
      originId: "runtime-origin",
      routing: "default",
      saved: "c".repeat(40),
    });
    expect(lastRequest().url).toBe("https://controller.test/origin/rt/git/revert");
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({ paths: ["sites/a/app.js"], saved: "c".repeat(40) });
    expect(result).toMatchObject({ ok: true, moved: true, reverted: ["sites/a/app.js"] });
  });

  it.each([true, false])("follows a saved revision on the serving machine without reverting any paths (moved %s)", async (moved) => {
    const saved = "c".repeat(40);
    mocks.token.mockResolvedValue(token({ originId: "runtime-origin", endpoint: "https://controller.test/origin/rt" }));
    fetchMock().mockResolvedValue(json(200, { ok: true, moved, reverted: [], removed: [] }));
    const result = await revertWorkspaceGitPathsFromController({
      projectId: "p", runtimeId: "rt", originId: "runtime-origin", routing: "default", paths: [], saved,
    });
    expect(mocks.acquire).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p", runtimeId: "rt" }));
    const mint = mocks.token.mock.calls[0][0];
    expect(mint).toMatchObject({ projectId: "p", originId: "runtime-origin", leaseId: "lease-1" });
    expect(mint).not.toHaveProperty("preferHosted");
    const { url, init } = lastRequest();
    expect(url).toBe("https://controller.test/origin/rt/git/revert");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ paths: [], saved });
    expect(result).toMatchObject({ ok: true, moved, originId: "runtime-origin", reverted: [], removed: [] });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, "true", 1])("omits an unconfirmed follow result (moved %s)", async (moved) => {
    fetchMock().mockResolvedValue(json(200, { ok: true, moved, reverted: [], removed: [] }));
    const result = await revertWorkspaceGitPathsFromController({
      projectId: "p", routing: "default", paths: [], saved: "c".repeat(40),
    });
    expect(result).toMatchObject({ ok: true, reverted: [], removed: [] });
    expect(result).not.toHaveProperty("moved");
  });

  it("maps an aborted first mint to timeout", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    mocks.token.mockRejectedValue(abort);
    const result = await syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" });
    expect(result).toMatchObject({ ok: false, errorInfo: { code: "timeout" } });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("keeps the pin and the lease when a 401 re-mint returns the same origin", async () => {
    mocks.token
      .mockResolvedValueOnce(token({ originId: "desk", endpoint: "https://controller.test/origin/desk", token: "stale" }))
      .mockResolvedValueOnce(token({ originId: "desk", endpoint: "https://controller.test/origin/desk", token: "fresh" }));
    fetchMock().mockResolvedValueOnce(new Response("", { status: 401 })).mockResolvedValueOnce(json(200, { rev: "x" }));
    const result = await syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" });
    expect(result).toMatchObject({ ok: true, rev: "x", originId: "desk", leaseId: "lease-1" });
    expect((lastRequest().init.headers as Record<string, string>).authorization).toBe("Bearer fresh");
    for (const [, init] of fetchMock().mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual({ message: "instafy: sync" });
    }
  });

  it("unpinned default sync sends the message, with and without paths", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "m", baseRev: "m", committed: false }));
    await syncWorkspaceGitToRemoteFromController({ projectId: "p", routing: "default" });
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ originId: null });
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({ message: "instafy: sync" });
    await syncWorkspaceGitToRemoteFromController({ projectId: "p", paths: ["a.md"], message: "  ", routing: "default" });
    expect(JSON.parse(String(lastRequest().init.body))).toEqual({ message: "instafy: sync", paths: ["a.md"] });
  });
});

describe("revertWorkspaceGitCommitFromController", () => {
  it.each([undefined, "legacy"] as const)(
    "legacy mode (routing %s) never issues a revert-commit request",
    async (routing) => {
      fetchMock().mockResolvedValue(json(200, { rev: "new" }));
      const result = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", base: "parent", routing });
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(mocks.token).not.toHaveBeenCalled();
      expect(mocks.release).not.toHaveBeenCalled();
      // The same failure the legacy drawer has always shown.
      expect(result).toMatchObject({
        ok: false,
        conflict: false,
        routeUnavailable: true,
        code: "not_supported",
        error: "failed to obtain origin token",
      });
    },
  );

  it("acquires a lease before minting and sends X-Instafy-Client (default routing)", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "new" }));
    const result = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", originId: "gateway", routing: "default" });
    expect(mocks.acquire).toHaveBeenCalledWith({ projectId: "p", runtimeId: null, leaseSeconds: undefined, metadata: null, accessToken: null });
    expect(mocks.acquire.mock.invocationCallOrder[0]).toBeLessThan(mocks.token.mock.invocationCallOrder[0]);
    expect(mocks.token.mock.calls[0][0]).toEqual({
      projectId: "p",
      protocol: "http",
      scopes: ["fs.write"],
      originId: "gateway",
      leaseId: "lease-1",
      accessToken: null,
    });
    const { url, init } = lastRequest();
    expect(url).toBe(`${ENDPOINT}/git/revert-commit`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ commit: "abc" }));
    expect(init.headers).toEqual(writeHeaders());
    expect((init.headers as Record<string, string>)["x-instafy-client"]).toBe(instafyClientHeaderValue());
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p", leaseId: "lease-1" }));
    expect(result).toMatchObject({ ok: true, rev: "new", conflict: false });
    expect(result).not.toHaveProperty("committed");
  });

  it("sends base on default routing and reads committed", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "r2", baseRev: "r1", committed: true }));
    const result = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", base: "parent", originId: "gateway", routing: "default" });
    expect(lastRequest().init.body).toBe(JSON.stringify({ commit: "abc", base: "parent" }));
    expect(mocks.token.mock.calls[0][0]).not.toHaveProperty("preferHosted");
    expect(result).toMatchObject({ ok: true, rev: "r2", baseRev: "r1", committed: true });
    expect(mocks.signal).toHaveBeenCalledWith("gateway", "committed");
  });

  it("reads committed:false and a Desktop report with nothing to publish", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "m", baseRev: "m", committed: false }));
    expect(await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" })).toMatchObject({ committed: false });
    fetchMock().mockResolvedValue(json(200, { rev: "m", baseRev: "m", gitSyncStatus: "unchanged", conflictedPaths: [], rejectedPaths: [] }));
    const desktop = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" });
    expect(desktop).toMatchObject({ ok: true, committed: false });
    expect(desktop?.report?.gitSyncStatus).toBe("unchanged");
  });

  it("maps revert conflicts, merge refusals and dirty paths", async () => {
    fetchMock().mockResolvedValue(json(409, { error: "conflict", code: "revert_conflict", paths: ["a.ts"] }));
    expect(await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" })).toMatchObject({
      ok: false,
      conflict: true,
      code: "revert_conflict",
      paths: ["a.ts"],
      routeUnavailable: false,
    });
    fetchMock().mockResolvedValue(json(400, { error: "a merge commit needs a base" }));
    expect(await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" })).toMatchObject({
      ok: false,
      conflict: false,
      errorInfo: { status: 400 },
    });
    fetchMock().mockResolvedValue(json(409, { error: "dirty", code: "dirty_paths", paths: ["b.ts"] }));
    expect(await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" })).toMatchObject({ code: "dirty_paths", paths: ["b.ts"] });
  });

  it("treats the controller's unknown-route 404 as not available", async () => {
    fetchMock().mockResolvedValue(json(404, { message: "origin path not found" }));
    const result = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" });
    expect(result).toMatchObject({ ok: false, routeUnavailable: true, conflict: false, error: REVERT_ROUTE_UNAVAILABLE_MESSAGE });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("reports a lease held by the agent without a conflict flag", async () => {
    mocks.acquire.mockRejectedValue(
      new ControllerApiError({ status: 409, message: "project currently leased by x until y", code: null, details: null }),
    );
    const result = await revertWorkspaceGitCommitFromController({ projectId: "p", commit: "abc", routing: "default" });
    expect(result).toMatchObject({ ok: false, conflict: false, code: "lease_conflict" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("unsaved work (recovery)", () => {
  const listed = [
    {
      ref: "refs/instafy/recovery/11111111-2222-4333-8444-555555555555/turn-1",
      rev: "r1",
      kind: "conflict",
      subject: "Agent work",
      date: "2026-10-04T09:00:00Z",
      origin: "11111111-2222-4333-8444-555555555555",
      paths: ["a.md"],
      base: "b1",
    },
    {
      ref: "refs/instafy/recovery/11111111-2222-4333-8444-555555555555/turn-2",
      rev: "r2",
      kind: "unsaved",
      subject: "Unsaved edits",
      date: "2026-10-01T09:00:00Z",
      origin: "11111111-2222-4333-8444-555555555555",
      paths: ["x", { path: "y" }],
      base: "b2",
      restoredRev: "m9",
    },
  ];

  it("lists entries with and without the newer fields, pinned to the origin", async () => {
    fetchMock().mockResolvedValue(json(200, listed));
    const result = await fetchWorkspaceRecoveryFromController({ projectId: "p", originId: "gateway" });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/recovery`);
    expect(lastRequest().init.headers).toEqual(readHeaders());
    const mint = mocks.token.mock.calls[0][0];
    expect(mint).toMatchObject({ originId: "gateway", scopes: ["fs.read"] });
    expect(mint).not.toHaveProperty("preferHosted");
    expect(result?.status).toBe("ok");
    expect(result?.entries[0]).toEqual({ ...listed[0] });
    expect(result?.entries[0]).not.toHaveProperty("restoredRev");
    expect(result?.entries[0]).not.toHaveProperty("rollingSave");
    expect(result?.entries[1]).toMatchObject({ kind: "unsaved", paths: ["x", "y"], restoredRev: "m9" });
    expect(mocks.signal).toHaveBeenCalledWith("gateway", "recovery_supported");
  });

  it("accepts an {entries} envelope and fills defaults", async () => {
    fetchMock().mockResolvedValue(json(200, { entries: [{ ref: "refs/instafy/recovery/o/x", rev: "r" }, { rev: "missing-ref" }] }));
    const result = await fetchWorkspaceRecoveryFromController({ projectId: "p" });
    expect(result?.entries).toEqual([
      { ref: "refs/instafy/recovery/o/x", rev: "r", kind: "unpublished", subject: "", date: null, origin: null, paths: [], base: null },
    ]);
  });

  it("keeps the rolling-save flag only when the server sets it", async () => {
    fetchMock().mockResolvedValue(
      json(200, [
        { ...listed[0], ref: "refs/instafy/recovery/w/working", kind: "unsaved", rollingSave: true },
        { ...listed[0], ref: "refs/instafy/recovery/w2/working", kind: "unsaved", rolling_save: true },
        { ...listed[0], ref: "refs/instafy/recovery/w3/working", kind: "unsaved", rollingSave: false },
        { ...listed[0], ref: "refs/instafy/recovery/w4/working", kind: "unsaved", rollingSave: "true" },
      ]),
    );
    const result = await fetchWorkspaceRecoveryFromController({ projectId: "p" });
    expect(result?.entries.map((entry) => entry.rollingSave)).toEqual([true, true, undefined, undefined]);
    expect(result?.entries[0]).toMatchObject({ origin: listed[0].origin, kind: "unsaved" });
    expect(result?.entries[2]).not.toHaveProperty("rollingSave");
    expect(result?.entries[3]).not.toHaveProperty("rollingSave");
  });

  it("knows a working slot by its name and never shows one as restored", async () => {
    // An origin built before rolling saves sets neither the flag nor a
    // restore rule for slots: a reused slot name can match an old restore.
    const slot = "refs/instafy/recovery/0b4f2c1e-6a3d-4f5e-8c7b-9a8d7e6f5a4b/working";
    fetchMock().mockResolvedValue(
      json(200, [
        { ...listed[1], ref: slot, restoredRev: "m9" },
        { ...listed[1], ref: slot.replace("0b4f2c1e", "0B4F2C1E"), restoredRev: "m9" },
        { ...listed[1], ref: `${slot}-1`, restoredRev: "m9" },
        { ...listed[1], ref: "refs/instafy/recovery/0b4f2c1e-6a3d-4f5e-8c7b/working", restoredRev: "m9" },
        { ...listed[1], ref: "refs/instafy/recovery/x/0b4f2c1e-6a3d-4f5e-8c7b-9a8d7e6f5a4b/working", restoredRev: "m9" },
      ]),
    );
    const result = await fetchWorkspaceRecoveryFromController({ projectId: "p" });
    expect(result?.entries[0]).toMatchObject({ ref: slot, rollingSave: true });
    expect(result?.entries[0]).not.toHaveProperty("restoredRev");
    for (const entry of result?.entries.slice(1) ?? []) {
      expect(entry).toMatchObject({ restoredRev: "m9" });
      expect(entry).not.toHaveProperty("rollingSave");
    }
  });

  it("treats 404 as unsupported, never as an error", async () => {
    fetchMock().mockResolvedValue(json(404, { message: "origin path not found" }));
    expect(await fetchWorkspaceRecoveryFromController({ projectId: "p" })).toEqual({
      status: "unsupported",
      entries: [],
      originId: "gateway",
      originMode: "hosted",
    });
    expect(mocks.signal).toHaveBeenCalledWith("gateway", "recovery_unsupported");
    fetchMock().mockResolvedValue(new Response("", { status: 404 }));
    expect((await fetchWorkspaceRecoveryFromController({ projectId: "p" }))?.status).toBe("unsupported");
  });

  it("reports a 502 as an error the section can show", async () => {
    fetchMock().mockResolvedValue(json(502, { error: "canonical unreachable", code: "canonical_unreachable" }));
    const result = await fetchWorkspaceRecoveryFromController({ projectId: "p" });
    expect(result).toMatchObject({ status: "error", error: { status: 502, code: "canonical_unreachable" } });
    expect(mocks.signal).not.toHaveBeenCalled();
  });

  it("restores with rev, baseRev and a deduplicated keep list under a lease", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "m2", baseRev: "m1", committed: true, notRestored: [".env"], refDeleted: true }));
    const result = await restoreWorkspaceRecoveryFromController({
      projectId: "p",
      originId: "gateway",
      ref: listed[0].ref,
      rev: "r1",
      baseRev: "m1",
      keep: ["a.md", "a.md", " "],
    });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/recovery/restore`);
    expect(lastRequest().init.body).toBe(JSON.stringify({ ref: listed[0].ref, rev: "r1", baseRev: "m1", keep: ["a.md"] }));
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ scopes: ["fs.write"], leaseId: "lease-1", originId: "gateway" });
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: true,
      rev: "m2",
      baseRev: "m1",
      committed: true,
      notRestored: [".env"],
      notRestoredReasons: {},
      refDeleted: true,
      originId: "gateway",
      originMode: "hosted",
    });
  });

  it("omits keep when empty and reads an older answer", async () => {
    fetchMock().mockResolvedValue(json(200, { rev: "m2" }));
    const result = await restoreWorkspaceRecoveryFromController({ projectId: "p", ref: "refs/instafy/recovery/o/x", keep: [] });
    expect(lastRequest().init.body).toBe(JSON.stringify({ ref: "refs/instafy/recovery/o/x" }));
    expect(result).toMatchObject({ ok: true, committed: null, notRestored: [], notRestoredReasons: {}, refDeleted: false });
  });

  it("reads why each path was not restored when the answer says", async () => {
    // The gateway lists {path, reason}; Desktop lists bare paths.
    fetchMock().mockResolvedValue(
      json(200, {
        rev: "m3",
        committed: true,
        notRestored: [
          { path: ".env", reason: "secret" },
          { path: "chat-upload-1.png", reason: "attachment" },
          { path: "src/kept.ts", reason: "kept" },
          { path: "no-reason.txt" },
          "bare.txt",
        ],
        refDeleted: false,
      }),
    );
    const result = await restoreWorkspaceRecoveryFromController({ projectId: "p", ref: "refs/instafy/recovery/o/x" });
    expect(result).toMatchObject({
      ok: true,
      notRestored: [".env", "chat-upload-1.png", "src/kept.ts", "no-reason.txt", "bare.txt"],
      notRestoredReasons: { ".env": "secret", "chat-upload-1.png": "attachment", "src/kept.ts": "kept" },
    });
  });

  it("returns restore conflicts with head and paths", async () => {
    fetchMock().mockResolvedValue(json(409, { error: "conflict", code: "restore_conflict", head: "m3", paths: ["a.md"] }));
    const result = await restoreWorkspaceRecoveryFromController({ projectId: "p", ref: "r", rev: "x" });
    expect(result).toMatchObject({ ok: false, stage: "response", error: { code: "restore_conflict", head: "m3", paths: ["a.md"] } });
    fetchMock().mockResolvedValue(json(404, { message: "origin path not found" }));
    expect(await restoreWorkspaceRecoveryFromController({ projectId: "p", ref: "r" })).toMatchObject({
      ok: false,
      error: { routeUnavailable: true },
    });
  });

  it("dismisses with ref and rev", async () => {
    fetchMock().mockResolvedValue(json(200, { dismissed: true }));
    expect(await dismissWorkspaceRecoveryFromController({ projectId: "p", ref: "r", rev: "x" })).toMatchObject({ ok: true, dismissed: true, missing: false });
    expect(lastRequest().url).toBe(`${ENDPOINT}/git/recovery/dismiss`);
    expect(lastRequest().init.body).toBe(JSON.stringify({ ref: "r", rev: "x" }));
    fetchMock().mockResolvedValue(json(200, { dismissed: false, missing: true }));
    expect(await dismissWorkspaceRecoveryFromController({ projectId: "p", ref: "r", rev: "x" })).toMatchObject({ ok: true, dismissed: false, missing: true });
    fetchMock().mockResolvedValue(json(409, { error: "moved", code: "recovery_ref_moved" }));
    expect(await dismissWorkspaceRecoveryFromController({ projectId: "p", ref: "r", rev: "x" })).toMatchObject({
      ok: false,
      stage: "response",
      error: { code: "recovery_ref_moved" },
    });
  });
});
