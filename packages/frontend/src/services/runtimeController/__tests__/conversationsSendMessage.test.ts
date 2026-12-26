import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveContext } = vi.hoisted(() => ({ resolveContext: vi.fn() }));
vi.mock("../projectNotFound", () => ({ reportControllerProjectNotFound: vi.fn() }));
vi.mock("../core", async () => ({
  // The error type and the reading of an error answer are the real ones.
  ...(await vi.importActual<typeof import("../core")>("../core")),
  runtimeControllerEnabled: true,
  resolveControllerRequestContext: resolveContext,
}));

import { ControllerApiError } from "../core";
import {
  recordControllerConversationMessage, resolveControllerConversationParticipation, sendControllerConversationMessage,
} from "../conversations";
import { sendConversationIntent } from "../sendIntents";
import { enqueueSendQueueEntry } from "../sendQueue";

const CONVERSATION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("sendControllerConversationMessage", () => {
  beforeEach(() => {
    resolveContext.mockResolvedValue({ baseUrl: "https://controller.test", accessToken: "inert-session" });
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["send", "record", "participate", "enqueue", "queue", "steer"])("checks the sender after resolving the session for a %s", async mode => {
    const sender = "11111111-2222-4333-8444-555555555555";
    const other = "22222222-2222-4333-8444-555555555555";
    const session = (sub: string) => ({
      baseUrl: "https://controller.test", credentialSource: "ambient", accessToken: `test.${btoa(JSON.stringify({ sub }))}.test`,
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      runId: "run-1", id: "message", clientSendId: "queue-1",
      requestedMode: mode, appliedMode: mode, state: mode === "steer" ? "applied" : "queued",
    })));
    vi.stubGlobal("fetch", fetchMock);
    const params = { conversationId: CONVERSATION_ID, projectId: "project-1", expectedUserId: sender };
    const onSenderUnavailable = vi.fn();
    const submit = () => {
      switch (mode) {
        case "steer":
        case "queue": return sendConversationIntent({
          ...params, mode, clientSendId: "queue-1", request: { promptText: "Move it" },
        });
        case "enqueue": return enqueueSendQueueEntry({
          ...params, message: { promptText: "Move it" }, clientSendId: "queue-1", targetAgentHandles: ["octo"],
        });
        case "record": return recordControllerConversationMessage({ ...params, content: "Move it", onSenderUnavailable });
        case "participate": return resolveControllerConversationParticipation({ ...params, content: "Move it" });
        default: return sendControllerConversationMessage({ ...params, promptText: "Move it" });
      }
    };
    resolveContext.mockResolvedValue(session(other));
    await expect(submit()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    if (mode === "record") expect(onSenderUnavailable).toHaveBeenCalledOnce();
    resolveContext.mockResolvedValue(session(sender));
    await submit();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("expectedUserId");
  });

  it("still accepts a fixed controller credential without a user claim", async () => {
    resolveContext.mockResolvedValue({ baseUrl: "https://controller.test", credentialSource: "fixed", accessToken: "fixed" });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ runId: "run-1" })));
    vi.stubGlobal("fetch", fetchMock);
    await sendControllerConversationMessage({
      conversationId: CONVERSATION_ID, projectId: "project-1", expectedUserId: "sender", promptText: "Move it",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("sends its metadata and a one-send runtime pin as given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ runId: "run-1" })));
    vi.stubGlobal("fetch", fetchMock);
    await sendControllerConversationMessage({
      conversationId: CONVERSATION_ID,
      projectId: "project-1",
      promptText: "Fix the failing login test",
      metadata: { agentSelection: { active: ["reviewer"], mentions: ["reviewer"] } },
      runtimeId: "runtime-1",
      preferRuntime: false,
      expectedLaneIdle: true,
    });
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body).toMatchObject({
      promptText: "Fix the failing login test",
      metadata: { agentSelection: { active: ["reviewer"], mentions: ["reviewer"] } },
      runtimeId: "runtime-1",
      preferRuntime: false,
      expectedLaneIdle: true,
    });
  });

  it("keeps a refusal's code and details beside its text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "Claude Code can't take attachments",
            code: "claude_code_turn_unsupported",
            details: { reason: "attachments" },
          }),
          { status: 422 },
        ),
      ),
    );
    const failure = await sendControllerConversationMessage({
      conversationId: CONVERSATION_ID,
      projectId: "project-1",
      promptText: "Fix the failing login test",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControllerApiError);
    expect(failure).toMatchObject({
      message: "Claude Code can't take attachments",
      status: 422,
      code: "claude_code_turn_unsupported",
      details: { reason: "attachments" },
    });
  });

  it("keeps the same text for any other failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 502 })));
    await expect(
      sendControllerConversationMessage({
        conversationId: CONVERSATION_ID,
        projectId: "project-1",
        promptText: "Fix the failing login test",
      }),
    ).rejects.toThrow("conversation message failed (502)");
  });
});
