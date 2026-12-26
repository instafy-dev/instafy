import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../core", () => ({
  readControllerError: vi.fn(async (_response: unknown, fallback: string) => fallback),
  readControllerApiError: vi.fn(async (response: Response, fallback: string) => {
    const body = JSON.parse(await response.text()) as { message?: string; code?: string };
    return {
      status: response.status,
      message: body.message ?? fallback,
      code: body.code ?? null,
      details: null,
    };
  }),
  resolveControllerRequestContext: async () => ({
    baseUrl: "http://controller.test",
    accessToken: "token-123",
    credentialSource: "ambient",
    generation: 1,
  }),
  runtimeControllerEnabled: true,
}));

import {
  createCodexCredential,
  getCredentialRequirements,
  getDeviceAuthStatus,
  listMyCredentials,
  parseManagedAiAccess,
  parseSubscriptionUsage,
  renameMyCredential,
  revokeMyCredential,
  setDefaultCredential,
  startDeviceAuth,
} from "../credentials";

function answer(status: number, value: unknown) {
  return () => Promise.resolve(new Response(JSON.stringify(value), { status }));
}

function sent(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return {
    url,
    method: init.method,
    headers: init.headers as Record<string, string>,
    body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
}

describe("parseSubscriptionUsage (controller contract boundary)", () => {
  it("keeps a window that has no reset time (proxy omits resetAt)", () => {
    // The proxy emits windows without a resetAt when the upstream sends no
    // reset header. Such a window is still usable and must not be dropped.
    const usage = parseSubscriptionUsage({
      windows: [{ kind: "primary", usedPercent: 42, windowMinutes: 300 }],
      planName: "GPT-5.5-Codex",
      capturedAt: 1756377600,
    });
    expect(usage).not.toBeNull();
    expect(usage?.windows).toHaveLength(1);
    expect(usage?.windows[0]?.resetAt).toBe(0); // defaulted, not dropped
    expect(usage?.planName).toBe("GPT-5.5-Codex");
  });

  it("drops windows missing a numeric percent or length", () => {
    const usage = parseSubscriptionUsage({
      windows: [
        { kind: "primary", windowMinutes: 300 }, // no usedPercent
        { kind: "bogus", usedPercent: 5, windowMinutes: 300 }, // bad kind
        { kind: "secondary", usedPercent: 40, windowMinutes: 10080, resetAt: 123 },
      ],
      capturedAt: 1756377600,
    });
    expect(usage?.windows).toHaveLength(1);
    expect(usage?.windows[0]?.kind).toBe("secondary");
  });

  it("returns null for missing, malformed, or empty payloads", () => {
    expect(parseSubscriptionUsage(null)).toBeNull();
    expect(parseSubscriptionUsage(undefined)).toBeNull();
    expect(parseSubscriptionUsage({})).toBeNull();
    expect(parseSubscriptionUsage({ windows: [] })).toBeNull();
  });
});

describe("parseManagedAiAccess (controller contract boundary)", () => {
  const usedUp = {
    enabled: true,
    available: false,
    label: "Instafy AI",
    creditBurnAmount: 1,
    dailyPromptLimit: 20,
    dailyPromptsUsed: 20,
    remainingPrompts: 0,
  };

  it("keeps when the next hosted AI prompt frees up", () => {
    expect(
      parseManagedAiAccess({ ...usedUp, nextAvailableAt: "2026-10-27T08:00:00Z" })?.nextAvailableAt,
    ).toBe("2026-10-27T08:00:00Z");
  });

  it("reads an older controller without the time, or a malformed one, as unknown", () => {
    expect(parseManagedAiAccess(usedUp)).toMatchObject({ remainingPrompts: 0, nextAvailableAt: null });
    expect(parseManagedAiAccess({ ...usedUp, nextAvailableAt: "soon" })?.nextAvailableAt).toBeNull();
    expect(parseManagedAiAccess({ ...usedUp, nextAvailableAt: 1761552000 })?.nextAvailableAt).toBeNull();
  });

  it("keeps why hosted AI is unavailable, and drops reasons it does not know", () => {
    expect(
      parseManagedAiAccess({ ...usedUp, unavailableReason: "daily_limit_reached" })?.unavailableReason,
    ).toBe("daily_limit_reached");
    expect(parseManagedAiAccess({ ...usedUp, unavailableReason: "no_proxy" })?.unavailableReason).toBe(
      "no_proxy",
    );
    expect(parseManagedAiAccess({ ...usedUp, unavailableReason: "solar_flare" })?.unavailableReason).toBeNull();
    expect(parseManagedAiAccess(usedUp)?.unavailableReason).toBeNull();
  });

  it("returns null without a managedAi block", () => {
    expect(parseManagedAiAccess(undefined)).toBeNull();
    expect(parseManagedAiAccess(null)).toBeNull();
    expect(parseManagedAiAccess("managed")).toBeNull();
  });
});

describe("listed and renamed credentials", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const listed = {
    id: "cred-1",
    kind: "codex_auth_json",
    label: "Work plan",
    isDefault: false,
    metadata: { account_id: "acct_123456", default_model: "gpt-6.1-sol" },
    defaultModel: "gpt-6.3-astra",
    subscriptionUsage: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-22T00:00:00Z",
  };

  it("uses the effective default from the controller, ignoring an older model in metadata", async () => {
    vi.stubGlobal("fetch", vi.fn(answer(200, [listed, { ...listed, id: "legacy", defaultModel: undefined }])));
    const result = await listMyCredentials();
    expect(result.credentials.map(credential => credential.defaultModel)).toEqual(["gpt-6.3-astra", null]);
  });

  it("sends the new name and reads the renamed connection as the list does", async () => {
    const fetchMock = vi.fn(answer(200, listed));
    vi.stubGlobal("fetch", fetchMock);
    const result = await renameMyCredential("cred-1", "Work plan");
    expect(sent(fetchMock)).toMatchObject({
      url: "http://controller.test/me/credentials/cred-1",
      method: "PATCH",
      body: { label: "Work plan" },
    });
    expect(result).toEqual({ success: true, credential: listed });
  });

  it("keeps a refusal's code and plain sentence", async () => {
    const refusal = "Leave the email address out of the name. Teammates see it on this connection's agent.";
    vi.stubGlobal(
      "fetch",
      vi.fn(answer(400, { message: refusal, code: "credential_label_has_email" })),
    );
    expect(await renameMyCredential("cred-1", "ann@example.com")).toEqual({
      success: false,
      error: refusal,
      code: "credential_label_has_email",
      status: 400,
    });
  });
});

describe("first ChatGPT connection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only offers the automatic default when the controller explicitly allows it", async () => {
    for (const value of [true, false, undefined, "false", 1]) {
      vi.stubGlobal("fetch", vi.fn(answer(200, { canDefaultFirstChatGpt: value })));
      expect((await getCredentialRequirements()).canDefaultFirstChatGpt).toBe(value === true);
    }
  });

  const first = { credentialId: "cred-1", kind: "codex_auth_json", isDefault: true };

  it("uses the guarded route for setup and keeps the ordinary Make default route separate", async () => {
    const fetchMock = vi.fn(answer(200, first));
    vi.stubGlobal("fetch", fetchMock);
    expect(await setDefaultCredential("cred-1", { onlyIfFirstChatGpt: true })).toEqual({
      success: true,
      ...first,
    });
    expect(sent(fetchMock)).toMatchObject({
      url: "http://controller.test/me/credentials/cred-1/default-if-first",
      method: "POST",
      headers: { authorization: "Bearer token-123" },
    });
    await setDefaultCredential("cred-1");
    expect(sent(fetchMock, 1).url).toBe("http://controller.test/me/credentials/cred-1/default");
  });

  it.each([
    [404, {}],
    [200, { ...first, isDefault: false }],
    [200, { ...first, credentialId: "cred-2" }],
    [200, { ...first, kind: "openai_api_key" }],
    [200, { ...first, isDefault: "true" }],
  ] as const)("rejects an unconfirmed default without an unconditional retry (%s, %j)", async (status, body) => {
    const fetchMock = vi.fn(answer(status, body));
    vi.stubGlobal("fetch", fetchMock);
    expect((await setDefaultCredential("cred-1", { onlyIfFirstChatGpt: true })).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(fetchMock).url).toBe("http://controller.test/me/credentials/cred-1/default-if-first");
  });
});

describe("createCodexCredential", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const authJson = { tokens: { access_token: "inert-access" } };
  const created = { credentialId: "cred-new", kind: "codex_auth_json", isDefault: false };

  it("names the sign-in an upload replaces only when Reconnect gives one", async () => {
    const fetchMock = vi.fn(answer(200, created));
    vi.stubGlobal("fetch", fetchMock);
    await createCodexCredential({ authJson, label: "Work plan", makeDefault: false, replacesCredentialId: " cred-old " });
    expect(sent(fetchMock)).toMatchObject({
      url: "http://controller.test/me/credentials/codex",
      method: "POST",
      body: { authJson, label: "Work plan", makeDefault: false, replacesCredentialId: "cred-old" },
    });

    // An upload or import that adds a connection sends what it sent before.
    await createCodexCredential({ authJson, label: "Browser upload" });
    expect(sent(fetchMock, 1).body).toEqual({ authJson, label: "Browser upload" });
    await createCodexCredential({ authJson, label: "Browser upload", replacesCredentialId: null });
    expect(sent(fetchMock, 2).body).toEqual({ authJson, label: "Browser upload" });
  });

  it("asks for no agent only for a key that replaces another, and reads the one it was given", async () => {
    const fetchMock = vi.fn(answer(200, { ...created, agentId: "agent-new", agentHandle: "openai" }));
    vi.stubGlobal("fetch", fetchMock);
    const key = { OPENAI_API_KEY: "inert-key" };
    expect((await createCodexCredential({ authJson: key })).agentId).toBe("agent-new");
    expect(sent(fetchMock).body).toEqual({ authJson: key });

    fetchMock.mockImplementation(answer(200, created));
    expect((await createCodexCredential({ authJson: key, makeAgent: false })).agentId).toBeNull();
    expect(sent(fetchMock, 1).body).toEqual({ authJson: key, makeAgent: false });
  });

  it("reads whether the upload took the place of the sign-in it named", async () => {
    const read = async (extra: Record<string, unknown>) => {
      vi.stubGlobal("fetch", vi.fn(answer(200, { ...created, ...extra })));
      const result = await createCodexCredential({ authJson, replacesCredentialId: "cred-old" });
      return [result.success, result.replaced, result.notReplacedReason];
    };
    expect(await read({ replaced: true })).toEqual([true, true, null]);
    expect(await read({ replaced: false, reason: "different_account" })).toEqual([true, false, "different_account"]);
    expect(await read({ replaced: false, reason: "account_unknown" })).toEqual([true, false, "account_unknown"]);
    // An older controller, which says nothing, or a reason it does not know.
    expect(await read({})).toEqual([true, null, null]);
    expect(await read({ replaced: false, reason: "solar_flare" })).toEqual([true, false, null]);
  });
});

describe("startDeviceAuth", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends preserveDefault only for a new ChatGPT sign-in that requests it", async () => {
    const fetchMock = vi.fn(answer(200, { sessionId: "session-1" }));
    vi.stubGlobal("fetch", fetchMock);
    await startDeviceAuth("codex", { preserveDefault: true });
    expect(sent(fetchMock)).toMatchObject({
      url: "http://controller.test/me/auth/device/codex/start",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { preserveDefault: true },
    });

    await startDeviceAuth("codex", { replacesCredentialId: "old", preserveDefault: true });
    expect(sent(fetchMock, 1).body).toEqual({ replacesCredentialId: "old" });
    await startDeviceAuth("codex", { preserveDefault: false });
    expect(sent(fetchMock, 2).body).toBeUndefined();
    await startDeviceAuth("github", { preserveDefault: true });
    expect(sent(fetchMock, 3).body).toBeUndefined();
  });

  it("keeps the existing requests for replacements and ordinary sign-ins", async () => {
    const fetchMock = vi.fn(
      answer(200, {
        sessionId: "session-1",
        provider: "codex",
        verificationUrl: "https://auth.example.test/codex/device",
        userCode: "INERT-CODE",
        expiresAt: "2026-11-22T00:15:00Z",
        pollIntervalSeconds: 5,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await startDeviceAuth("codex", { replacesCredentialId: "old-chatgpt" })).toMatchObject({
      success: true,
      sessionId: "session-1",
    });
    expect(sent(fetchMock, 0)).toMatchObject({
      url: "http://controller.test/me/auth/device/codex/start",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { replacesCredentialId: "old-chatgpt" },
    });

    await startDeviceAuth("codex");
    const plain = sent(fetchMock, 1);
    expect(plain.body).toBeUndefined();
    expect(plain.headers).not.toHaveProperty("content-type");
  });
});

describe("getDeviceAuthStatus", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads whether a finished sign-in replaced the one it was started to replace", async () => {
    const completed = { sessionId: "session-1", provider: "codex", status: "completed", credentialId: "cred-new" };
    const read = async (extra: Record<string, unknown>) => {
      vi.stubGlobal("fetch", vi.fn(answer(200, { ...completed, ...extra })));
      const status = await getDeviceAuthStatus("session-1");
      return [status.replaced, status.notReplacedReason];
    };
    expect(await read({ replaced: true })).toEqual([true, null]);
    expect(await read({ replaced: false, reason: "different_account" })).toEqual([false, "different_account"]);
    expect(await read({ replaced: false, reason: "gone" })).toEqual([false, "gone"]);
    expect(await read({ replaced: false, reason: "account_unknown" })).toEqual([false, "account_unknown"]);
    // Nothing replaced, an older controller, or a reason it does not know.
    expect(await read({})).toEqual([null, null]);
    expect(await read({ replaced: false, reason: "solar_flare" })).toEqual([false, null]);
  });
});

describe("revokeMyCredential", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("names the connection that takes the revoked one's place only when there is one", async () => {
    const fetchMock = vi.fn(answer(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    // An older controller answers a replacement as it does any revoke.
    expect(await revokeMyCredential("cred-old", { replacementId: " cred/new " })).toEqual({
      success: true,
      replaced: false,
    });
    expect(sent(fetchMock)).toMatchObject({
      url: "http://controller.test/me/credentials/cred-old?replacementId=cred%2Fnew",
      method: "DELETE",
    });
    await revokeMyCredential("cred-old");
    expect(sent(fetchMock, 1).url).toBe("http://controller.test/me/credentials/cred-old");

    fetchMock.mockImplementation(answer(200, { ok: true, replaced: true }));
    expect(await revokeMyCredential("cred-old", { replacementId: "cred-new" })).toEqual({
      success: true,
      replaced: true,
    });
  });
});
