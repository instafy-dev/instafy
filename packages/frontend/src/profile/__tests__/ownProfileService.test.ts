import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOwnProfile, saveOwnProfile } from "../ownProfileService";

const core = vi.hoisted(() => ({
  runtimeControllerEnabled: true,
  resolveControllerRequestContext: vi.fn(),
}));
vi.mock("../../services/runtimeController/core", () => core);

const TOKEN = "own-session-token";
const ownToken = vi.fn(async (): Promise<string | null> => TOKEN);
const profile = { fullName: "Alex Teammate", avatarUrl: "https://example.test/alex.png", bio: null };

function answer(status: number, body: unknown = null) {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(body === null ? null : JSON.stringify(body), { status }));
}

describe("a person's own profile through the controller", () => {
  beforeEach(() => {
    core.runtimeControllerEnabled = true;
    core.resolveControllerRequestContext.mockImplementation(async (accessToken: string | null) => ({
      baseUrl: "https://controller.test", accessToken,
    }));
    ownToken.mockResolvedValue(TOKEN);
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads the profile with the person's own token", async () => {
    answer(200, { userId: "person-1", displayName: profile.fullName, avatarUrl: profile.avatarUrl, bio: null });
    expect(await readOwnProfile(ownToken)).toEqual(profile);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://controller.test/me/profile", {
      method: "GET", headers: { authorization: `Bearer ${TOKEN}`, accept: "application/json" },
      signal: expect.any(AbortSignal),
    });
  });

  it("saves all three fields, an empty one as null", async () => {
    answer(204);
    expect(await saveOwnProfile(ownToken, profile)).toBe(true);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect([url, init?.method]).toEqual(["https://controller.test/me/profile", "PUT"]);
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({
      displayName: profile.fullName, avatarUrl: profile.avatarUrl, bio: null,
    });
  });

  it.each([400, 401, 404, 413, 429, 500, 502, 503])("leaves it to the caller after a %i", async (status) => {
    answer(status, { message: "no" });
    expect(await readOwnProfile(ownToken)).toBeNull();
    answer(status, { message: "no" });
    expect(await saveOwnProfile(ownToken, profile)).toBe(false);
  });

  it("leaves it to the caller when no answer, or not the controller's, comes back", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await readOwnProfile(ownToken)).toBeNull();
    expect(await saveOwnProfile(ownToken, profile)).toBe(false);
    for (const body of ["<!doctype html>", '{"status":"ok"}', "null"]) {
      vi.mocked(fetch).mockImplementation(async () => new Response(body));
      expect(await readOwnProfile(ownToken)).toBeNull();
      expect(await saveOwnProfile(ownToken, profile)).toBe(false);
    }
  });

  it.each([
    ["a read", 10_000, () => readOwnProfile(ownToken), null],
    ["a save with a photo of 3 MB", 40_000, () => saveOwnProfile(ownToken, {
      ...profile, avatarUrl: "A".repeat(3_000_000),
    }), false],
  ])("waits for the answer to %s about %i ms", async (_what, limit, request, left) => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
    const done = vi.fn();
    void request().then(done);
    await vi.advanceTimersByTimeAsync(limit - 100);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalledExactlyOnceWith(left);
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("lets a large profile arrive in its own time once the answer has started", async () => {
    vi.useFakeTimers();
    let finish!: (body: unknown) => void;
    const arriving = Object.assign(new Response(), { json: () => new Promise((resolve) => { finish = resolve; }) });
    vi.mocked(fetch).mockResolvedValue(arriving);
    const read = readOwnProfile(ownToken);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
    finish({ displayName: profile.fullName, avatarUrl: profile.avatarUrl, bio: null });
    expect(await read).toEqual(profile);
  });

  it("asks nobody when there is no controller", async () => {
    core.runtimeControllerEnabled = false;
    expect(await readOwnProfile(ownToken)).toBeNull();
    expect(await saveOwnProfile(ownToken, profile)).toBe(false);
    expect(ownToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends nothing without the person's own token, nor to a controller linked with another one", async () => {
    ownToken.mockResolvedValue(null);
    expect(await readOwnProfile(ownToken)).toBeNull();
    ownToken.mockResolvedValue(TOKEN);
    core.resolveControllerRequestContext.mockResolvedValue({
      baseUrl: "http://localhost:9999", accessToken: "token-the-link-came-with",
    });
    expect(await readOwnProfile(ownToken)).toBeNull();
    expect(await saveOwnProfile(ownToken, profile)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
