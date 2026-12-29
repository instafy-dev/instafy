// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../test-utils/deferred";
import { createInitialConversation, type ConversationState } from "../conversationState";
import type { SubmitConversationOptions } from "../conversationSubmitTypes";
import type { ChatMessage } from "../../screens/studio/types";
import { browserRequestContinuedKeys } from "../../screens/studio/components/browserRequest";

const { sendMessage, createBlank, recordMessage, resolveParticipation } = vi.hoisted(() => ({
  sendMessage: vi.fn(), createBlank: vi.fn(), recordMessage: vi.fn(), resolveParticipation: vi.fn(),
}));
vi.mock("../../sdk/instafy", async () => {
  const actual = await vi.importActual<typeof import("../../sdk/instafy")>("../../sdk/instafy");
  return { ...actual, controllerClient: {
    ...actual.controllerClient,
    core: { ...actual.controllerClient.core, enabled: true },
    conversations: {
      ...actual.controllerClient.conversations, sendMessage, createBlank, recordMessage, resolveParticipation,
      listMessages: vi.fn().mockResolvedValue(null),
    },
    runtimes: { ...actual.controllerClient.runtimes, ensure: vi.fn(), fetchStatus: vi.fn() },
  } };
});
vi.mock("../useConversationAutoTitle", () => ({ useConversationAutoTitle: () => ({
  maybeAutoTitleConversation: vi.fn(), queueAutoTitleConversation: vi.fn(),
}) }));

import { useConversationSubmitFlow } from "../useConversationSubmitFlow";
import { useSkillsImportFlow } from "../../screens/studio/components/useSkillsImportFlow";
import { StudioDraftsProvider } from "../../workspace/StudioDrafts";

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const CONTROLLER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const RUNTIME_ID = "99999999-8888-4777-8666-555555555555";
const prompt = "I have finished the manual browser step. Continue the previous browser task on this same page.";
const browserOptions: SubmitConversationOptions = {
  requireDispatch: true, expectedLaneIdle: true, agentHandles: ["octo"], imageFiles: [], editorState: null,
  runtimeOverride: { runtimeId: RUNTIME_ID, runtimeDisplayName: null, preferRuntime: false },
  metadata: { browserTransport: "shared", browserConsentVersion: 1, browserRuntimeId: RUNTIME_ID, browserPageId: "page-1" },
};
type Flow = ReturnType<typeof useConversationSubmitFlow>;
const appendMessages = vi.fn();
type ImportFlow = ReturnType<typeof useSkillsImportFlow>;
const showStatus = vi.fn();
function Harness({ conversation, onReady }: {
  conversation: ConversationState;
  onReady: (flow: Flow, skills: ImportFlow) => void;
}) {
  const flow = useConversationSubmitFlow({
    conversations: [conversation], activeConversation: conversation, activeProjectId: PROJECT_ID,
    currentUserId: "user-1", preferredRuntimeId: null, runtimeStatuses: [], effectiveRuntimeId: null,
    effectiveRuntimeSource: "auto", showStatus: vi.fn(), createConversation: vi.fn(), selectConversation: vi.fn(),
    markConversationRead: vi.fn(), setConversationDraft: vi.fn(), setConversationControllerId: vi.fn(),
    setConversationTitle: vi.fn(), setConversationGoal: vi.fn(), appendMessages, removeUnsentMessage: vi.fn(),
    updateMessage: vi.fn(), linkRunToConversation: vi.fn(),
  });
  const skills = useSkillsImportFlow({
    activeConversationId: conversation.localId,
    assistantEnabled: true,
    onSubmit: flow.handleSubmit,
    showStatus,
  });
  onReady(flow, skills);
  return null;
}

describe("real submit flow and controller dispatch", () => {
  let root: Root;
  let container: HTMLDivElement;
  let conversation: ConversationState;
  let flow: Flow;
  let skills: ImportFlow;
  beforeEach(async () => {
    vi.clearAllMocks();
    sendMessage.mockReset(); createBlank.mockReset(); recordMessage.mockReset(); resolveParticipation.mockReset();
    sendMessage.mockResolvedValue({ runId: "accepted-run" });
    resolveParticipation.mockResolvedValue("unsupported");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    conversation = createInitialConversation({ localId: "conversation-local", controllerId: CONTROLLER_ID });
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    await act(async () => root.render(
      <StudioDraftsProvider>
        <Harness conversation={conversation} onReady={(submit, imports) => { flow = submit; skills = imports; }} />
      </StudioDraftsProvider>,
    ));
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("sends a one-time helper beside the explicit recipient, only on the controller request", async () => {
    const text = "@alpha Organize the tasks and write a summary.";
    const automaticPartner = { primaryId: "primary", partnerId: "helper", partnerHandle: "sage", research: true };
    const options = {
      expectedLaneIdle: true, agentHandles: ["alpha", "sage"], imageFiles: [], editorState: null,
      metadata: { input: { kind: "person" }, automaticPartner },
    };
    await flow.handleSubmit("conversation-local", text, options);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      conversationId: CONTROLLER_ID, promptText: text, expectedLaneIdle: true, projectId: PROJECT_ID,
      metadata: {
        input: { kind: "person" }, automaticPartner, clientMessageId: expect.any(String), writeIntent: true,
        agentSelection: { active: ["octo"], mentions: ["alpha"] },
        agentCollaboration: { mode: "inline", policySkillPath: ".agents/skills/instafy-agent-collaboration/SKILL.md" },
      },
    });
    expect(Object.keys(sendMessage.mock.calls[0][0].metadata).sort()).toEqual([
      "agentCollaboration", "agentSelection", "automaticPartner", "client", "clientMessageId", "input", "writeIntent",
    ]);
    expect(appendMessages.mock.calls[0][1][0].metadata).not.toHaveProperty("automaticPartner");
    expect(resolveParticipation).not.toHaveBeenCalled();
    await flow.handleSubmit("conversation-local", "Next step?", options);
    await flow.handleSubmit("conversation-local", text, { ...options, metadata: { ...options.metadata, writeIntent: false } });
    await flow.handleSubmit("conversation-local", text, { ...options, dispatchInput: "Different message" });
    expect(sendMessage).toHaveBeenCalledTimes(4);
    for (const [payload] of sendMessage.mock.calls.slice(1)) expect(payload.metadata).not.toHaveProperty("automaticPartner");
  });

  it.each(["controller unavailable", "expectedLaneIdle: browser lane is busy"])("rejects failed dispatch: %s", async (message) => {
    sendMessage.mockRejectedValue(new Error(message));
    await expect(flow.handleSubmit("conversation-local", prompt, browserOptions)).rejects.toThrow(message);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ expectedLaneIdle: true, runtimeId: RUNTIME_ID });
    expect(recordMessage).not.toHaveBeenCalled();
  });

  it.each([null, {}, { runId: null, runIds: [] }])("requires an actual controller run, not a record-only response: %j", async (response) => {
    sendMessage.mockResolvedValue(response);
    await expect(flow.handleSubmit("conversation-local", prompt, browserOptions)).rejects.toThrow(/Controller unavailable|did not start a browser turn/);
  });

  it("counts a continuation the controller queued behind a busy lane as sent", async () => {
    // The controller keeps it in the conversation's send queue and runs it
    // next: the notice stays, the card reads continued, and nothing failed.
    sendMessage.mockResolvedValue({ runId: null, runIds: null, promptId: null, jobId: null, jobIds: null, status: "queued",
      conversationId: CONTROLLER_ID });
    await expect(flow.handleSubmit("conversation-local", "Octo opened Instafy's browser", {
      ...browserOptions,
      dispatchInput: prompt,
      metadata: { ...browserOptions.metadata, browserRequestOf: "job:job-1" },
    })).resolves.toBeUndefined();
    const appended = appendMessages.mock.calls.flatMap(([, rows]) => rows as ChatMessage[]);
    expect(appended.filter((row) => row.messageType === "error")).toEqual([]);
    const notice = appended.find((row) => row.role === "user");
    expect(notice?.content).toBe("Octo opened Instafy's browser");
    expect(browserRequestContinuedKeys(notice ? [notice] : [])).toEqual(new Set(["job:job-1"]));
  });

  it.each([{ runId: "accepted-run" }, { runIds: ["accepted-run"] }])("acknowledges accepted runs without exposing callbacks on the wire: %j", async (response) => {
    sendMessage.mockResolvedValue(response);
    const assertDispatchCurrent = vi.fn();
    await expect(flow.handleSubmit("conversation-local", prompt, { ...browserOptions, assertDispatchCurrent })).resolves.toBeUndefined();
    expect(assertDispatchCurrent).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).not.toHaveProperty("assertDispatchCurrent");
    expect(sendMessage.mock.calls[0][0]).not.toHaveProperty("requireDispatch");
    expect(resolveParticipation).not.toHaveBeenCalled();
  });

  it.each([
    { response: { runId: "run", jobId: "job" }, receipt: ["run", "job"] },
    { response: { runIds: ["run"], jobIds: ["job"] }, receipt: ["run", "job"] },
    { response: { runId: "run" }, receipt: ["run", null] },
    { response: { runId: "run", jobIds: ["a", "b"] }, receipt: ["run", null] },
    { response: { runIds: ["first", "second"], jobIds: ["a", "b"] }, receipt: null },
    { response: { status: "queued" }, receipt: null },
  ])("binds a follow-up only to a single confirmed run for $response", async ({ response, receipt }) => {
    conversation.extraAgentHandles = ["sage"];
    const onRunAccepted = vi.fn();
    const onWaitingMessageNotSent = vi.fn();
    const text = "give me teh CSS unit for root font size";
    const pending = deferred<unknown>();
    sendMessage.mockReturnValueOnce(pending.promise);
    let sent!: Promise<void>;
    await act(async () => {
      sent = flow.handleSubmit("conversation-local", text, {
        requireDispatch: true, expectedLaneIdle: true, agentHandles: ["octo", "sage"],
        targetAgentHandles: ["sage"], onRunAccepted, onWaitingMessageNotSent,
      });
    });
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      promptText: text, metadata: expect.objectContaining({ agentSelection: { active: ["octo", "sage"], mentions: ["sage"] } }),
    }));
    expect(sendMessage.mock.calls[0][0]).not.toHaveProperty("onRunAccepted");
    expect(appendMessages).not.toHaveBeenCalled();
    expect(onRunAccepted).not.toHaveBeenCalled();
    pending.resolve(response);
    await sent;
    expect(onRunAccepted.mock.calls).toEqual(receipt ? [receipt] : []);
    expect(onWaitingMessageNotSent).not.toHaveBeenCalled();
    expect(appendMessages).toHaveBeenCalledExactlyOnceWith("conversation-local", [
      expect.objectContaining({ role: "user", content: text }),
    ]);
  });

  it("keeps a failed continuous draft out of the transcript and never acknowledges a run", async () => {
    const onRunAccepted = vi.fn();
    const onWaitingMessageNotSent = vi.fn();
    sendMessage.mockRejectedValueOnce(new Error("controller unavailable"));
    await expect(flow.handleSubmit("conversation-local", "make it two words", {
      requireDispatch: true, expectedLaneIdle: true, agentHandles: ["octo"],
      targetAgentHandles: ["octo"], onRunAccepted, onWaitingMessageNotSent,
    })).rejects.toThrow("controller unavailable");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(onWaitingMessageNotSent).toHaveBeenCalledExactlyOnceWith("not-sent");
    expect(onRunAccepted).not.toHaveBeenCalled();
    const rows = appendMessages.mock.calls.flatMap(([, messages]) => messages as ChatMessage[]);
    expect(rows.filter(row => row.role === "user")).toEqual([]);
  });

  // A hand-back the controller refuses (its browser turn is too old, or
  // someone wrote after it) is reported by the hand-back's own caller, in
  // plain words: the controller's refusal never lands in the chat as a row
  // of its own, while any other send's refusal still does.
  it("leaves a refusal to a caller that reports its own, adding no error row", async () => {
    const refusal = "That browser turn finished too long ago to hand back. Ask Octo to continue instead.";
    sendMessage.mockRejectedValue(new Error(refusal));
    const handBack: SubmitConversationOptions = {
      requireDispatch: true, expectedLaneIdle: true, agentHandles: ["octo"], imageFiles: [], editorState: null,
      dispatchInput: "Continue building with what the browser turn found.",
      metadata: { continuesFromBrowserJob: "job-browser" },
    };
    const errorRows = () => appendMessages.mock.calls
      .flatMap(([, rows]) => rows as ChatMessage[])
      .filter((row) => row.messageType === "error");
    await expect(flow.handleSubmit("conversation-local", "Octo continued in the chat", {
      ...handBack, callerReportsDispatchErrors: true,
    })).rejects.toThrow(refusal);
    expect(errorRows()).toEqual([]);
    await expect(flow.handleSubmit("conversation-local", "Octo continued in the chat", handBack))
      .rejects.toThrow(refusal);
    expect(errorRows().map((row) => row.content)).toEqual([refusal]);
  });

  it.each([
    { response: { runId: "accepted" }, accepted: true },
    { response: { status: "queued" }, accepted: true },
    { response: { status: "recorded" }, accepted: false },
    { response: null, accepted: false },
  ])("reports skill import acceptance for $response", async ({ response, accepted }) => {
    sendMessage.mockResolvedValue(response);
    await act(async () => {
      expect(await skills.queueSkillImportTask({
        source: "sample/ledger", skillName: "ledger", label: "Ledger", overwrite: false,
      })).toBe(accepted);
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      promptText: "/skills import sample/ledger --name ledger --start", expectedLaneIdle: true,
    });
    expect(showStatus).toHaveBeenCalledTimes(1);
    expect(showStatus.mock.calls[0][1]).toBe(accepted ? "info" : "error");
    if (!accepted) expect(showStatus.mock.calls[0][0]).not.toMatch(/Connecting|browser|manual input/i);
  });

  it("shows a confirmed draft and sends a single import kickoff carrying the same task", async () => {
    const text = "Open this room scan.\nKeep the layout private.";
    const dispatch = "/skills import sample/room --name room --start --request\n" + text;
    const assertCurrent = vi.fn();
    await act(async () => {
      expect(await skills.queueSkillImportTask({
        source: "sample/room", skillName: "room", overwrite: false,
        request: { text, recipient: "octo", assertCurrent },
      })).toBe(true);
    });
    expect(assertCurrent).toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      promptText: dispatch, expectedLaneIdle: true,
      metadata: { displayContent: text, dispatchContent: dispatch, agentSelection: { active: ["octo"] } },
    });
    expect(appendMessages.mock.calls[0][1][0].content).toBe(text);
  });

  it("preserves ordinary caller error reporting without changing its void return", async () => {
    sendMessage.mockRejectedValue(new Error("controller unavailable"));
    await expect(flow.handleSubmit("conversation-local", prompt, { ...browserOptions, requireDispatch: false })).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge early no-dispatch paths", async () => {
    await expect(flow.handleSubmit("conversation-local", "", browserOptions)).rejects.toThrow("not dispatched");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("rechecks identity after asynchronous conversation preflight before sending", async () => {
    conversation.controllerId = null;
    let complete!: (value: { conversationId: string }) => void;
    createBlank.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    let current = true;
    const assertDispatchCurrent = vi.fn(() => { if (!current) throw new Error("browser identity changed"); });
    const result = flow.handleSubmit("conversation-local", prompt, { ...browserOptions, assertDispatchCurrent }).catch((error) => error);
    await act(async () => { await Promise.resolve(); });
    expect(createBlank).toHaveBeenCalledTimes(1);
    current = false;
    complete({ conversationId: CONTROLLER_ID });
    expect(await result).toMatchObject({ message: "browser identity changed" });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
