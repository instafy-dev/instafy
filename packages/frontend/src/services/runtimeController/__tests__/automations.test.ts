import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const resolveControllerRequestContextMock = vi.hoisted(() => vi.fn());
const readControllerErrorMock = vi.hoisted(() => vi.fn());
const readControllerApiErrorMock = vi.hoisted(() => vi.fn());

vi.mock("../core", async (importOriginal) => ({
  ControllerApiError: (await importOriginal<typeof import("../core")>()).ControllerApiError,
  normalizeUuidParam: (await importOriginal<typeof import("../core")>()).normalizeUuidParam,
  readControllerError: readControllerErrorMock,
  readControllerApiError: readControllerApiErrorMock,
  resolveControllerRequestContext: resolveControllerRequestContextMock,
  runtimeControllerEnabled: true,
}));

import {
  createProjectAutomationInController,
  fetchProjectAutomationsFromController,
  fetchAutomationConnections,
  fetchAutomationProposalPermission,
  grantAutomationProposalPermission,
  revokeAutomationProposalPermission,
  fetchPendingAutomationConnectionOffer,
  previewAutomationConnectionOffer,
  acceptAutomationConnectionOffer,
  revokeAutomationConnection,
  updateAutomationInController,
} from "../automations";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const AUTOMATION_ID = "22222222-2222-4222-8222-222222222222";

const defaultRequestContext = Object.freeze({
  baseUrl: "http://controller.test",
  accessToken: "token-123",
  credentialSource: "ambient" as const,
  generation: 1,
});

function automationPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: AUTOMATION_ID,
    projectId: PROJECT_ID,
    userId: "33333333-3333-4333-8333-333333333333",
    name: "Bug scan",
    promptText: "Look for bugs.",
    metadata: {},
    scheduleKind: "weekly",
    runAt: null,
    intervalHours: null,
    byDay: ["mo"],
    byHour: 9,
    byMinute: 0,
    timezone: "UTC",
    runtimeMode: "auto",
    runtimeProvider: null,
    conversationId: null,
    status: "active",
    lockedUntil: null,
    lastRunAt: null,
    nextRunAt: "2026-08-17T09:00:00Z",
    lastError: null,
    createdAt: "2026-08-15T09:00:00Z",
    updatedAt: "2026-08-15T09:00:00Z",
    ...overrides,
  };
}

function okAutomationResponse(): Response {
  return new Response(JSON.stringify(automationPayload()), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function requestBody(fetchMock: Mock, index: number) {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

describe("automation controller client", () => {
  beforeEach(() => {
    resolveControllerRequestContextMock.mockReset();
    resolveControllerRequestContextMock.mockResolvedValue(defaultRequestContext);
    readControllerErrorMock.mockReset();
    readControllerApiErrorMock.mockReset();
  });

  it.each([401, 403, 404, 503])("preserves HTTP %s so protected lists can distinguish denial from temporary failure", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status })));
    readControllerApiErrorMock.mockResolvedValue({ status, message: "List unavailable", code: null, details: null });

    await expect(fetchProjectAutomationsFromController({ projectId: PROJECT_ID })).rejects.toMatchObject({
      name: "ControllerApiError", status, message: "List unavailable",
    });
  });

  it("treats a missing session as an authorization failure", async () => {
    resolveControllerRequestContextMock.mockResolvedValue({ ...defaultRequestContext, accessToken: null });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchProjectAutomationsFromController({ projectId: PROJECT_ID })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not mistake a malformed response for an empty list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    await expect(fetchProjectAutomationsFromController({ projectId: PROJECT_ID })).rejects.toThrow("missing automations list");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const access = {
    id: "44444444-4444-4444-8444-444444444444", action: "github.repository.metadata.read",
    appId: "11", accountId: "12", installationId: "13", repositoryId: "9007199254740993",
    grantedAt: "2026-12-01T10:00:00Z",
  };
  const path = `${defaultRequestContext.baseUrl}/automations/${AUTOMATION_ID}/connections`;
  const target = { automationId: AUTOMATION_ID, connectionId: access.id };

  it("creates a private event draft without sending a cadence and reads it back without hourly defaults", async () => {
    const draft = automationPayload({
      mode: "prompt", resultVisibility: "private", scheduleKind: "event", status: "paused",
      byDay: [], byHour: null, byMinute: null, nextRunAt: null,
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(draft))
      .mockResolvedValueOnce(Response.json([draft]));
    vi.stubGlobal("fetch", fetchMock);
    const created = await createProjectAutomationInController({
      projectId: PROJECT_ID, name: "Bug scan", promptText: "Look for bugs.",
      scheduleKind: "event", status: "paused",
    });
    expect(requestBody(fetchMock, 0)).toEqual({
      name: "Bug scan", promptText: "Look for bugs.", mode: "prompt",
      resultVisibility: "private", scheduleKind: "event", status: "paused",
    });
    expect(created).toMatchObject({
      mode: "prompt", resultVisibility: "private", scheduleKind: "event", status: "paused",
      nextRunAt: null, conversationId: null,
    });
    expect(await fetchProjectAutomationsFromController({ projectId: PROJECT_ID })).toEqual([created]);
  });

  it.each([{ status: "active" }, { resultVisibility: "team" }, { intervalHours: 24 }])(
    "refuses to show an inconsistent event response as a paused draft (%j)",
    async (overrides) => {
      const row = automationPayload({
        mode: "prompt", resultVisibility: "private", scheduleKind: "event", status: "paused",
        byDay: [], byHour: null, byMinute: null, nextRunAt: null, ...overrides,
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json([row])));
      await expect(fetchProjectAutomationsFromController({ projectId: PROJECT_ID })).rejects.toThrow("verify");
    },
  );

  it("reads only explicit Support intake states and sends just the status when resuming", async () => {
    const states = ["unconfigured", "disabled", "enabled", "retired"];
    const task = { mode: "prompt", resultVisibility: "private", nextRunAt: null };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json([
        ...states.map((supportIntake) => automationPayload({ ...task, supportIntake })),
        automationPayload({ ...task, metadata: { supportIntake: "enabled" } }),
        automationPayload({ ...task, supportIntake: "unknown" }),
      ]))
      .mockResolvedValueOnce(Response.json(automationPayload({ ...task, supportIntake: "enabled" })));
    vi.stubGlobal("fetch", fetchMock);
    const list = await fetchProjectAutomationsFromController({ projectId: PROJECT_ID });
    expect(list?.map((row) => row.supportIntake)).toEqual([...states, undefined, undefined]);

    const resumed = await updateAutomationInController({ automationId: AUTOMATION_ID, status: "active" });
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
    expect(requestBody(fetchMock, 1)).toEqual({ status: "active" });
    expect(resumed?.supportIntake).toBe("enabled");
  });

  it("preserves private prompt eligibility, then reads and revokes an exact binding using only the user session", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json([automationPayload({ mode: "prompt", resultVisibility: "private" })]))
      .mockResolvedValueOnce(Response.json([{ ...access, extra: "drop" }]))
      .mockResolvedValueOnce(Response.json({ id: access.id, revokedAt: "2026-12-02T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const tasks = await fetchProjectAutomationsFromController({ projectId: PROJECT_ID });
    expect(tasks?.[0]).toMatchObject({ mode: "prompt", resultVisibility: "private" });
    const signal = new AbortController().signal;
    expect(await fetchAutomationConnections({ automationId: AUTOMATION_ID, signal })).toEqual([access]);
    const options = { headers: { authorization: "Bearer token-123" }, redirect: "error", credentials: "omit" };
    expect(fetchMock).toHaveBeenNthCalledWith(2, path, expect.objectContaining({ ...options, signal }));
    await revokeAutomationConnection(target);
    expect(fetchMock).toHaveBeenNthCalledWith(3, path + "/" + access.id,
      expect.objectContaining({ ...options, method: "DELETE" }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([403, 404, 405])("hides unavailable or unsupported connections on HTTP %s", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    expect(await fetchAutomationConnections({ automationId: AUTOMATION_ID })).toBeNull();
  });

  const permissionPath = path + "/" + access.id + "/proposal-permission";
  const granted = { state: "granted", id: "66666666-6666-4666-8666-666666666666", grantedAt: "2026-12-01T10:01:00Z" };

  it("uses a separate scoped decision to allow proposals and revoke only that permission", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ state: "available" }))
      .mockResolvedValueOnce(Response.json(granted))
      .mockResolvedValueOnce(Response.json({ state: "revoked" }));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    expect(await fetchAutomationProposalPermission({ ...target, signal })).toEqual({ state: "available" });
    expect(await grantAutomationProposalPermission(target)).toEqual(granted);
    expect(await revokeAutomationProposalPermission({ ...target, permissionId: granted.id })).toEqual({ state: "revoked" });
    const options = { redirect: "error", cache: "no-store", credentials: "omit" };
    const headers = { authorization: "Bearer token-123" };
    expect(fetchMock).toHaveBeenNthCalledWith(1, permissionPath, expect.objectContaining({ ...options, headers, signal, method: "GET" }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, permissionPath, expect.objectContaining({
      ...options, headers: { ...headers, "content-type": "application/json" },
      method: "POST", body: JSON.stringify({ action: "github.pull_request.propose" }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, permissionPath + "/" + granted.id,
      expect.objectContaining({ ...options, headers, method: "DELETE", body: undefined }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("hides unsupported proposal reads and refuses ambiguous writes and invalid IDs", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ state: "available", id: granted.id }))
      .mockResolvedValueOnce(Response.json({ ...granted, id: "bad" }))
      .mockResolvedValueOnce(Response.json({ ...granted, grantedAt: "yesterday" }))
      .mockResolvedValueOnce(Response.json({ state: "revoked" }))
      .mockResolvedValueOnce(Response.json(granted));
    vi.stubGlobal("fetch", fetchMock);
    await expect(grantAutomationProposalPermission({ ...target, connectionId: "../other" })).rejects.toThrow();
    await expect(revokeAutomationProposalPermission({ ...target, permissionId: " " + granted.id })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await fetchAutomationProposalPermission(target)).toBeNull();
    for (let i = 0; i < 3; i++) await expect(fetchAutomationProposalPermission(target)).rejects.toThrow();
    await expect(grantAutomationProposalPermission(target)).rejects.toThrow();
    await expect(revokeAutomationProposalPermission({ ...target, permissionId: granted.id })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  const review = { automationId: AUTOMATION_ID, offerId: "55555555-5555-4555-8555-555555555555" };
  const offer = {
    ...access, id: review.offerId, grantedAt: undefined,
    verifiedAt: "2026-12-01T09:59:00Z", expiresAt: "2026-12-01T10:09:00Z",
  };

  it("finds one verified offer using only the signed-in automation owner and never accepts it", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json([{ ...offer, extra: "discard" }]));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchPendingAutomationConnectionOffer({ automationId: AUTOMATION_ID })).toEqual(offer);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(path + "/offers", expect.objectContaining({
      method: "GET", headers: { authorization: "Bearer token-123" }, body: undefined,
      redirect: "error", cache: "no-store", credentials: "omit",
    }));
  });

  it("allows manual preview when there is no pending offer or the controller predates discovery", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 405 }));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 3; i++) expect(await fetchPendingAutomationConnectionOffer(target)).toBeNull();
  });

  it("does not pick an ambiguous offer, widen scope or treat access errors as no offer", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(offer))
      .mockResolvedValueOnce(Response.json([offer, offer]))
      .mockResolvedValueOnce(Response.json([{ ...offer, action: "github.pull_request.propose" }]))
      .mockResolvedValueOnce(Response.json([{ ...offer, id: "invalid" }]))
      .mockResolvedValueOnce(Response.json([{ ...offer, expiresAt: "2026-12-01T10:20:00Z" }]))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    readControllerApiErrorMock.mockResolvedValue({ status: 403, message: "Not available" });
    await expect(fetchPendingAutomationConnectionOffer({ automationId: "../other" })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) await expect(fetchPendingAutomationConnectionOffer(target)).rejects.toThrow();
    await expect(fetchPendingAutomationConnectionOffer(target)).rejects.toMatchObject({ status: 403 });
  });

  it("previews one opaque offer and sends only an empty object to its explicit consent endpoint", async () => {
    const receipt = { id: access.id, grantedAt: access.grantedAt };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(offer)).mockResolvedValueOnce(Response.json(receipt));
    vi.stubGlobal("fetch", fetchMock);
    expect(await previewAutomationConnectionOffer(review)).toEqual(offer);
    const endpoint = path + "/offers/" + review.offerId;
    expect(fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "GET", redirect: "error" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await acceptAutomationConnectionOffer(review)).toEqual(receipt);
    expect(fetchMock).toHaveBeenLastCalledWith(endpoint + "/accept", expect.objectContaining({
      method: "POST", credentials: "omit", redirect: "error", body: "{}",
      headers: { authorization: "Bearer token-123", "content-type": "application/json" },
    }));
  });

  it("never sends non-UUID input or accepts another offer, wider scope, invalid expiry or missing receipt", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...offer, id: access.id }))
      .mockResolvedValueOnce(Response.json({ ...offer, action: "github.pull_request.create" }))
      .mockResolvedValueOnce(Response.json({ ...offer, expiresAt: offer.verifiedAt }))
      .mockResolvedValueOnce(Response.json({ id: access.id }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(previewAutomationConnectionOffer({ ...review, offerId: "not-an-offer" })).rejects.toThrow();
    await expect(acceptAutomationConnectionOffer({ ...review, offerId: "../other" })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    for (let n = 0; n < 3; n++) await expect(previewAutomationConnectionOffer(review)).rejects.toThrow();
    await expect(acceptAutomationConnectionOffer(review)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("refuses an unsafe path, absent login, malformed metadata and a mismatched revocation receipt", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json([{ ...access, repositoryId: 123 }]))
      .mockResolvedValueOnce(Response.json({ id: PROJECT_ID, revokedAt: access.grantedAt }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(revokeAutomationConnection({ ...target, connectionId: "../other" })).rejects.toThrow();
    resolveControllerRequestContextMock.mockResolvedValueOnce({ ...defaultRequestContext, accessToken: null });
    await expect(revokeAutomationConnection(target)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(fetchAutomationConnections({ automationId: AUTOMATION_ID })).rejects.toThrow();
    await expect(revokeAutomationConnection(target)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("defaults missing silence flags to false and preserves explicit true values", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          automationPayload(),
          automationPayload({
            id: "44444444-4444-4444-8444-444444444444",
            silentWhenNothingToReport: true,
          }),
        ]),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new AbortController();
    const automations = await fetchProjectAutomationsFromController({
      projectId: PROJECT_ID,
      signal: request.signal,
    });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: request.signal });

    expect(automations?.map((automation) => automation.silentWhenNothingToReport)).toEqual([
      false,
      true,
    ]);
  });

  it("preserves quiet check settings, including explicit reset and absent legacy fields", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(automationPayload({ maxSkippedRuns: 7, stopWhenResolved: true })))
      .mockResolvedValueOnce(Response.json(automationPayload({ maxSkippedRuns: 0, stopWhenResolved: false })))
      .mockResolvedValueOnce(okAutomationResponse());
    vi.stubGlobal("fetch", fetchMock);
    const metadata = { agentSelection: { active: ["reviewer"] } };
    const created = await createProjectAutomationInController({
      projectId: PROJECT_ID, name: "Check changes", promptText: "Review changes", scheduleKind: "weekly",
      silentWhenNothingToReport: true, maxSkippedRuns: 7, stopWhenResolved: true, metadata,
    });
    expect(created?.maxSkippedRuns).toBe(7);
    expect(created?.stopWhenResolved).toBe(true);
    expect(requestBody(fetchMock, 0)).toMatchObject({ metadata, maxSkippedRuns: 7, stopWhenResolved: true });
    const updated = await updateAutomationInController({ automationId: AUTOMATION_ID, maxSkippedRuns: 0, stopWhenResolved: false });
    expect(updated?.maxSkippedRuns).toBe(0);
    expect(updated?.stopWhenResolved).toBe(false);
    expect(requestBody(fetchMock, 1)).toEqual({ maxSkippedRuns: 0, stopWhenResolved: false });
    const legacy = await updateAutomationInController({ automationId: AUTOMATION_ID, name: "New name" });
    expect(legacy?.maxSkippedRuns).toBeUndefined();
    expect(legacy?.stopWhenResolved).toBeUndefined();
    expect(requestBody(fetchMock, 2)).toEqual({ name: "New name" });
  });

  it("serializes explicit true and false silence flags when creating", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => okAutomationResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (const silentWhenNothingToReport of [true, false]) {
      await createProjectAutomationInController({
        projectId: PROJECT_ID,
        name: "Bug scan",
        promptText: "Look for bugs.",
        scheduleKind: "weekly",
        silentWhenNothingToReport,
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 0).silentWhenNothingToReport).toBe(true);
    expect(requestBody(fetchMock, 1).silentWhenNothingToReport).toBe(false);
  });

  it("serializes explicit true and false silence flags when updating", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => okAutomationResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (const silentWhenNothingToReport of [true, false]) {
      await updateAutomationInController({
        automationId: AUTOMATION_ID,
        silentWhenNothingToReport,
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 0)).toEqual({ silentWhenNothingToReport: true });
    expect(requestBody(fetchMock, 1)).toEqual({ silentWhenNothingToReport: false });
  });
});
