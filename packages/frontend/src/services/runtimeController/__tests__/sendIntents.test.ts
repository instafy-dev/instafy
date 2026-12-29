import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveControllerAccessTokenMock = vi.hoisted(() => vi.fn());
const senderChangedMock = vi.hoisted(() => vi.fn());
const readControllerErrorMock = vi.hoisted(() =>
  vi.fn(async (_response: unknown, fallback: string) => ({
    status: 400,
    message: fallback,
    code: null,
    details: null,
    url: null,
  })),
);

vi.mock("../core", () => ({
  ControllerApiError: class ControllerApiError extends Error {
    constructor(payload: { message: string }) {
      super(payload.message);
    }
  },
  readControllerApiError: readControllerErrorMock,
  controllerSenderChanged: senderChangedMock,
  resolveControllerRequestContext: async (desired: string | null) => ({
    baseUrl: "http://controller.test",
    accessToken: await resolveControllerAccessTokenMock(desired),
    credentialSource: "ambient",
    generation: 1,
  }),
  runtimeControllerEnabled: true,
  safeJson: (value: unknown) => value,
}));

import {
  createConversationClientSendId,
  createConversationSendIntentAttemptKey,
  sendConversationIntent,
  steerQueuedMessage,
} from "../sendIntents";

const CONVERSATION_ID = "22222222-2222-2222-2222-222222222222";

describe("send intents controller client", () => {
  beforeEach(() => {
    senderChangedMock.mockReset().mockReturnValue(false);
    resolveControllerAccessTokenMock.mockReset();
    resolveControllerAccessTokenMock.mockResolvedValue("token-123");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses Web Crypto for send IDs even when randomUUID is unavailable", () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(0xab));
    vi.stubGlobal("crypto", { getRandomValues });
    expect(createConversationClientSendId()).toBe("abababab-abab-4bab-abab-abababababab");
    expect(getRandomValues).toHaveBeenCalledOnce();
  });

  it("declines to create a send ID without Web Crypto", () => {
    vi.stubGlobal("crypto", undefined);
    expect(createConversationClientSendId()).toBeNull();
  });

  it.each(["auth", "post", "body"])("bounds an intent stalled at %s without replaying it", async (step) => {
    vi.useFakeTimers();
    let release!: () => void;
    const stalled = new Promise(resolve => { release = () => resolve("token"); });
    if (step === "auth") resolveControllerAccessTokenMock.mockReturnValue(stalled);
    const fetchMock = vi.fn().mockResolvedValue(step === "post" ? stalled : { ok: true, json: () => stalled });
    vi.stubGlobal("fetch", fetchMock);
    const timedOut = expect(sendConversationIntent({
      conversationId: CONVERSATION_ID,
      clientSendId: "client-stalled",
      mode: step === "body" ? "queue" : "steer",
      request: { promptText: "continue" },
    })).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(30_000);
    await timedOut;
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(step === "auth" ? 0 : 1);
    if (step !== "auth") expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("keeps an attempt key stable for ambiguous retries and changes it with the payload", () => {
    const base = {
      conversationId: CONVERSATION_ID,
      mode: "queue" as const,
      request: { promptText: "keep going" },
      targetAgentHandles: ["octo"],
    };
    expect(createConversationSendIntentAttemptKey(base)).toBe(
      createConversationSendIntentAttemptKey({ ...base }),
    );
    expect(
      createConversationSendIntentAttemptKey({
        ...base,
        request: { promptText: "different" },
      }),
    ).not.toBe(createConversationSendIntentAttemptKey(base));
  });

  it("posts a queue intent with an idempotency id and prompt request", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        clientSendId: "client-1",
        requestedMode: "queue",
        appliedMode: "queue",
        state: "queued",
        deduplicated: false,
        queueEntry: { id: "queue-1" },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      sendConversationIntent({
        conversationId: CONVERSATION_ID,
        clientSendId: "client-1",
        mode: "queue",
        request: { promptText: "follow up" },
        targetAgentHandles: ["octo"],
      }),
    ).resolves.toMatchObject({ state: "queued", queueEntry: { id: "queue-1" } });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://controller.test/conversations/${CONVERSATION_ID}/send-intents`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      clientSendId: "client-1",
      mode: "queue",
      request: { promptText: "follow up" },
      targetAgentHandles: ["octo"],
    });
  });

  it("normalizes the steer delivery status and optional identifiers", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        clientSendId: "client-2",
        requestedMode: "steer",
        appliedMode: "steer",
        status: "applied",
        commandId: "command-1",
        jobId: "job-1",
        runId: "run-1",
        messageId: "message-1",
        sequence: 2,
      }),
    }));

    await expect(
      sendConversationIntent({
        conversationId: CONVERSATION_ID,
        clientSendId: "client-2",
        mode: "steer",
        request: { promptText: "use the smaller type" },
        expectedActiveJobId: "job-1",
      }),
    ).resolves.toMatchObject({
      state: "applied",
      commandId: "command-1",
      jobId: "job-1",
      runId: "run-1",
    });
  });

  describe("steering a queued message", () => {
    const body = {
      clientSendId: "steer-1",
      expectedActiveJobId: "job-1",
      expectedUpdatedAt: "2026-10-23T12:00:00.123456Z",
      targetAgentHandle: "octo",
    };
    const params = { conversationId: "chat/1", entryId: "entry/1", expectedUserId: "sender-1", ...body };
    const receipt = {
      clientSendId: body.clientSendId,
      jobId: body.expectedActiveJobId,
      commandId: "command-1",
      requestedMode: "steer",
      appliedMode: "steer",
      state: "pending",
    };

    it("posts only the identifiers and exact queue revision, returning the normalized receipt", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => receipt });
      vi.stubGlobal("fetch", fetchMock);
      await expect(steerQueuedMessage(params)).resolves.toEqual({
        ...receipt, deduplicated: false, queueEntry: null, runId: null, messageId: null, sequence: null,
      });
      expect(senderChangedMock).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "token-123" }), params.expectedUserId);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        "http://controller.test/conversations/chat%2F1/send-queue/entry%2F1/steer",
        expect.objectContaining({
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer token-123" },
          signal: expect.any(AbortSignal),
        }),
      );
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(body);
    });

    it.each([
      { clientSendId: "different" }, { jobId: "replacement" }, { jobId: null }, { commandId: " " },
      { requestedMode: "queue" }, { appliedMode: "queue" }, { state: "queued" },
    ])("rejects a mismatched receipt without replaying the POST (%j)", async (override) => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...receipt, ...override }) });
      vi.stubGlobal("fetch", fetchMock);
      await expect(steerQueuedMessage(params)).rejects.toThrow("invalid send intent response");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("never posts for a missing or changed sender", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(steerQueuedMessage({ ...params, expectedUserId: "" })).resolves.toBeNull();
      senderChangedMock.mockReturnValue(true);
      await expect(steerQueuedMessage(params)).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("propagates cancellation and controller conflicts without retrying", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409 });
      vi.stubGlobal("fetch", fetchMock);
      await expect(steerQueuedMessage({ ...params, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(steerQueuedMessage(params)).rejects.toThrow("send intent failed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("returns null without issuing a request when authentication is unavailable", async () => {
    resolveControllerAccessTokenMock.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      sendConversationIntent({
        conversationId: CONVERSATION_ID,
        clientSendId: "client-3",
        mode: "queue",
        request: {},
      }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { ok: true },
    { clientSendId: "earlier", requestedMode: "steer", appliedMode: "steer", state: "applied" },
    { clientSendId: "client-4", requestedMode: "steer", appliedMode: "steer", state: "unknown" },
  ])("rejects malformed or mismatched successful responses %j", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(body),
    }));

    await expect(
      sendConversationIntent({
        conversationId: CONVERSATION_ID,
        clientSendId: "client-4",
        mode: "steer",
        request: {},
      }),
    ).rejects.toThrow("invalid send intent response");
  });
});
