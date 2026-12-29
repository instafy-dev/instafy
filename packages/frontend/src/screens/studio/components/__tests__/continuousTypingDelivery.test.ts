import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../test-utils/deferred";

import { sendContinuousFollowUp, type ContinuousFollowUp } from "../continuousTypingDelivery";

// Keep the same sender check, request serializer and receipt parser as the manual composer.
const resolveContext = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/runtimeController/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../services/runtimeController/core")>(),
  runtimeControllerEnabled: true,
  resolveControllerRequestContext: resolveContext,
}));

const userId = "11111111-2222-4333-8444-555555555555";
const session = {
  baseUrl: "https://controller.test",
  credentialSource: "ambient",
  accessToken: `test.${btoa(JSON.stringify({ sub: userId }))}.test`,
};
const fetchMock = vi.fn<typeof fetch>();
const refreshQueue = vi.fn();
const refreshMessages = vi.fn();
const destination = { userId, jobId: "job", refreshQueue, refreshMessages };
const applied = {
  clientSendId: "thought", requestedMode: "steer", appliedMode: "steer",
  state: "applied", jobId: "job", runId: "run", messageId: "message",
};
const queued = {
  clientSendId: "thought", requestedMode: "queue", appliedMode: "queue",
  state: "queued", queueEntry: { id: "entry" },
};

function followUp(mode: ContinuousFollowUp["mode"] = "steer"): ContinuousFollowUp {
  return {
    mode, conversationId: "chat", clientMessageId: "thought", targetAgentHandle: "sage",
    expectedRunId: mode === "steer" ? "run" : null, content: "Use navy for the title",
    signal: new AbortController().signal,
  };
}

describe("continuous typing delivery", () => {
  beforeEach(() => {
    resolveContext.mockResolvedValue(session);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each(["queue", "steer"] as const)("sends one %s intent for the selected agent and requires a receipt", async mode => {
    const input = followUp(mode);
    fetchMock.mockResolvedValueOnce(Response.json(mode === "queue" ? queued : applied));
    await expect(sendContinuousFollowUp(input, destination)).resolves.toBe("accepted");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://controller.test/conversations/chat/send-intents");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      mode, clientSendId: "thought", targetAgentHandles: ["sage"],
      ...(mode === "steer" ? { expectedActiveJobId: "job" } : {}),
      request: expect.objectContaining({
        promptText: input.content,
        metadata: expect.objectContaining({
          ...(mode === "queue" ? { clientMessageId: "thought" } : {}),
          agentSelection: { active: ["sage"], mentions: ["sage"] },
        }),
      }),
    });
    expect(refreshQueue).toHaveBeenCalledTimes(mode === "queue" ? 1 : 0);
    expect(refreshMessages).toHaveBeenCalledTimes(mode === "steer" ? 1 : 0);
  });

  it("never posts when canceled during credential resolution, even if the session arrives later", async () => {
    const credentials = deferred<typeof session>();
    resolveContext.mockReturnValueOnce(credentials.promise);
    const controller = new AbortController();
    const delivery = sendContinuousFollowUp({ ...followUp(), signal: controller.signal }, destination);
    await Promise.resolve();
    expect(resolveContext).toHaveBeenCalledOnce();
    controller.abort();
    credentials.resolve(session);
    await expect(delivery).resolves.toBe("unknown");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("holds the draft if a different account resolved the credentials", async () => {
    await expect(sendContinuousFollowUp(followUp(), {
      ...destination, userId: "22222222-2222-4333-8444-555555555555",
    })).resolves.toBe("unknown");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["no_active_job", "active_job_conflict"])("never falls back to another send after %s", async code => {
    fetchMock.mockResolvedValueOnce(Response.json({ code, message: "Turn changed" }, { status: 409 }));
    await expect(sendContinuousFollowUp(followUp(), destination)).resolves.toBe("unavailable");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(refreshQueue).not.toHaveBeenCalled();
  });

  it.each(["pending", "delivering"])("reconciles a %s steer with the identical intent", async state => {
    const input = followUp();
    fetchMock.mockResolvedValueOnce(Response.json({ ...applied, state, messageId: null }))
      .mockResolvedValueOnce(Response.json({ ...applied, deduplicated: true }));
    await expect(sendContinuousFollowUp(input, destination)).resolves.toBe("pending");
    expect(refreshMessages).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(sendContinuousFollowUp(input, destination)).resolves.toBe("accepted");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshMessages).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[1][1]?.body).toBe(fetchMock.mock.calls[0][1]?.body);
  });

  it.each([
    { jobId: "other" }, { runId: "other" }, { clientSendId: "other" }, { messageId: null },
  ])("holds a mismatched or incomplete steer receipt %j", async mismatch => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...applied, ...mismatch }));
    await expect(sendContinuousFollowUp(followUp(), destination)).resolves.toBe("unknown");
    expect(refreshMessages).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not acknowledge queued content without a durable entry", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...queued, queueEntry: null }));
    await expect(sendContinuousFollowUp(followUp("queue"), destination)).resolves.toBe("unknown");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["queue", "steer"] as const)("does not replay a %s intent after losing the receipt", async mode => {
    fetchMock.mockRejectedValueOnce(new TypeError("Connection lost"));
    await expect(sendContinuousFollowUp(followUp(mode), destination)).resolves.toBe("unknown");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(refreshQueue).not.toHaveBeenCalled();
  });
});
