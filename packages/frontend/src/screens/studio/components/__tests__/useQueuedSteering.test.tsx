// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../test-utils/deferred";
import type { QueuedChatPrompt } from "../ChatSendQueue";
import type { ServerQueuedChatSendItem } from "../useChatServerSendQueue";
import { useQueuedSteering } from "../useQueuedSteering";

const { steer, createId } = vi.hoisted(() => ({ steer: vi.fn(), createId: vi.fn() }));
vi.mock("../../../../services/runtimeController/sendIntents", () => ({
  steerQueuedMessage: steer,
  createConversationClientSendId: createId,
}));

type Options = Parameters<typeof useQueuedSteering>[0];
const sage = { handle: "sage", jobId: "job-sage", runId: "run-sage" };
const octo = { handle: "octo", jobId: "job-octo", runId: "run-octo" };
const item: ServerQueuedChatSendItem = {
  id: "entry", message: "Shorten the answer", targetAgentHandles: ["sage"],
  updatedAt: "2026-10-23T12:00:00.123456Z", createdAt: 1, source: "server",
  status: "queued", canSteer: true, errorMessage: null, editorState: null,
  browserPageTarget: null, browserLaunchMode: null,
};
const display: QueuedChatPrompt = { id: item.id, message: item.message, targetHandles: ["sage"] };
const pending = { state: "pending", commandId: "command", runId: sage.runId };
const applied = { ...pending, state: "applied", messageId: "message" };

describe("steering a server queue entry", () => {
  let root: Root;
  let container: HTMLDivElement;
  let options: Options;
  let hook: ReturnType<typeof useQueuedSteering>;

  function Harness() {
    hook = useQueuedSteering(options);
    return <textarea defaultValue="An unrelated draft" />;
  }

  async function render(overrides: Partial<Options> = {}) {
    options = { ...options, ...overrides };
    await act(async () => { root.render(<Harness />); });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    root = createRoot(container);
    createId.mockReset().mockReturnValue("client-id");
    steer.mockReset().mockResolvedValue(applied);
    options = {
      userId: "user", conversationId: "chat", items: [item], targets: [octo, sage],
      disabled: false, canWrite: vi.fn(() => true), refresh: vi.fn(), onApplied: vi.fn(), warn: vi.fn(),
    };
    await render();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each<Partial<Options>>([
    { disabled: true }, { conversationId: null }, { userId: null }, { items: [] },
    { items: [{ ...item, canSteer: undefined }] }, { items: [{ ...item, canSteer: false }] },
    { items: [{ ...item, updatedAt: undefined }] }, { items: [{ ...item, status: "failed" }] },
    { items: [{ ...item, targetAgentHandles: [] }] },
    { items: [{ ...item, targetAgentHandles: ["octo", "sage"] }] },
    { targets: [octo] }, { targets: [{ ...sage, jobId: null }] }, { targets: [{ ...sage, runId: null }] },
    { targets: [{ ...sage, queued: true }] }, { targets: [{ ...sage, disabledReason: "Read-only" }] },
  ])("requires a versioned, eligible entry and one running target (%j)", async overrides => {
    await render(overrides);
    expect(hook.withSteering(display).steer).toBeUndefined();
  });

  it("excludes manual and non-editable rows and checks write access at click time", async () => {
    expect(hook.withSteering({ ...display, manualSend: { waitReason: null } }).steer).toBeUndefined();
    expect(hook.withSteering({ ...display, editable: false }).steer).toBeUndefined();
    const action = hook.withSteering(display).steer!;
    vi.mocked(options.canWrite).mockReturnValue(false);
    await act(async () => { action.onPress(); });
    expect(steer).not.toHaveBeenCalled();
    expect(hook.steering).toBe(false);
  });

  it("leaves the message queued and retryable when it cannot create a send ID", async () => {
    createId.mockReturnValueOnce(null);
    await act(async () => { hook.withSteering(display).steer!.onPress(); });
    expect(steer).not.toHaveBeenCalled();
    expect(options.warn).toHaveBeenCalledWith(expect.stringContaining("still queued"));
    expect(hook.steering).toBe(false);
    expect(hook.withSteering(display).steer!.disabled).toBeFalsy();
  });

  it("steers the intended active agent once through duplicate clicks and pending receipts, preserving the draft", async () => {
    steer.mockResolvedValueOnce(pending).mockResolvedValueOnce({ ...pending, state: "delivering" });
    const action = hook.withSteering(display).steer!;
    await act(async () => { action.onPress(); action.onPress(); });
    expect(hook.withSteering(display).steer).toMatchObject({ pending: true, disabled: true });
    expect(steer).toHaveBeenCalledExactlyOnceWith({
      conversationId: "chat", expectedUserId: "user", entryId: item.id, expectedUpdatedAt: item.updatedAt,
      targetAgentHandle: "sage", expectedActiveJobId: sage.jobId, clientSendId: "client-id", signal: expect.any(AbortSignal),
    });
    expect(options.onApplied).not.toHaveBeenCalled();
    const draft = container.querySelector("textarea")!;
    draft.value += " still being typed";
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(createId).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledTimes(3);
    expect(steer.mock.calls[1]).toEqual(steer.mock.calls[0]);
    expect(steer.mock.calls[2]).toEqual(steer.mock.calls[0]);
    expect(options.onApplied).toHaveBeenCalledExactlyOnceWith(item, "sage", sage.runId);
    expect(options.warn).not.toHaveBeenCalled();
    expect(options.refresh).toHaveBeenCalledTimes(1);
    expect(hook.steering).toBe(false);
    expect(container.querySelector("textarea")?.value).toBe("An unrelated draft still being typed");
  });

  it.each([
    ["rejection", { ...pending, state: "rejected" }],
    ["network failure", new Error("offline")],
    ["missing receipt", null],
    ["missing command", { ...applied, commandId: null }],
    ["missing message", { ...applied, messageId: null }],
    ["stale run", { ...applied, runId: octo.runId }],
    ["changed command", { ...applied, commandId: "other" }],
  ] as const)("warns and refreshes without applying on %s", async (reason, receipt) => {
    if (reason === "changed command") steer.mockResolvedValueOnce(pending);
    if (receipt instanceof Error) steer.mockRejectedValueOnce(receipt);
    else steer.mockResolvedValueOnce(receipt);
    await act(async () => {
      hook.withSteering(display).steer!.onPress();
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(steer).toHaveBeenCalledTimes(reason === "changed command" ? 2 : 1);
    expect(options.onApplied).not.toHaveBeenCalled();
    expect(options.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason === "rejection" ? "accept" : "confirm"));
    expect(options.refresh).toHaveBeenCalledTimes(1);
    expect(hook.steering).toBe(false);
  });

  it("stops polling an unconfirmed command and leaves the message available for review", async () => {
    steer.mockResolvedValue(pending);
    await act(async () => {
      hook.withSteering(display).steer!.onPress();
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(createId).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledTimes(9);
    expect(options.onApplied).not.toHaveBeenCalled();
    expect(options.warn).toHaveBeenCalledTimes(1);
    expect(options.refresh).toHaveBeenCalledTimes(1);
    expect(hook.steering).toBe(false);
  });

  it.each(["userId", "conversationId"])("aborts and ignores a late receipt after switching %s", async key => {
    const response = deferred<unknown>();
    steer.mockReturnValueOnce(response.promise);
    await act(async () => { hook.withSteering(display).steer!.onPress(); });
    expect(hook.steering).toBe(true);
    await render({ [key]: "other" });
    expect(steer.mock.calls[0][0].signal.aborted).toBe(true);
    expect(hook.steering).toBe(false);
    await act(async () => response.resolve(applied));
    expect(options.onApplied).not.toHaveBeenCalled();
    expect(options.warn).not.toHaveBeenCalled();
    expect(options.refresh).not.toHaveBeenCalled();
  });
});
