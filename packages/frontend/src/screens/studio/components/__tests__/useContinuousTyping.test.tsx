/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../test-utils/deferred";
import { useContinuousTyping } from "../useContinuousTyping";
import type { ChatInputHandle } from "../chat-input/ChatInput";

const { decide, steer } = vi.hoisted(() => ({ decide: vi.fn(), steer: vi.fn() }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    completions: { requestComposerDecision: decide },
  },
}));

type Options = Parameters<typeof useContinuousTyping>[0];
let options: Options;
let hook: ReturnType<typeof useContinuousTyping>;
let root: Root;
const first = "Make the button blue.";
const consumePrefix = vi.fn();
const submit = vi.fn();

function Harness() {
  hook = useContinuousTyping(options);
  return null;
}

async function render(overrides: Partial<Options> = {}) {
  options = { ...options, ...overrides };
  await act(async () => { root.render(<Harness />); });
}

async function type(value: string) {
  hook.onTyping();
  await render({ value });
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function enable() {
  await act(async () => hook.control.onToggle());
}

describe("continuous typing", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    decide.mockReset().mockResolvedValue({ decision: "send", intent: "revision", prefix: first });
    steer.mockReset().mockResolvedValue("accepted");
    consumePrefix.mockReset().mockReturnValue(true);
    submit.mockReset().mockResolvedValue(true);
    await render({
      scope: "account-one:project:chat:octo", projectId: "project", controllerId: "chat", credentialId: "personal", predict: false,
      targets: [{ handle: "octo", runId: null }], disabledReason: null, submit, followUp: steer,
      editor: { current: { focus: vi.fn(), canSendPrefix: () => true, consumePrefix } as unknown as ChatInputHandle },
      editorState: null, value: "",
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("is opt-in and does not send an existing or restored draft on activation", async () => {
    await type(first);
    await advance(3000);
    await enable();
    await advance(3000);
    expect(hook.control.phase).toBe("held");
    expect(decide).not.toHaveBeenCalled();
    await act(async () => hook.control.onToggleHold());
    await advance(400);
    expect(hook.control.phase).toBe("pending");
    await act(async () => hook.hold());
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["typed", "prefilled", "preview"])("holds a cancelled worker reply until explicit resume (%s)", async mode => {
    await enable();
    if (mode === "preview") {
      await type(first);
      await advance(400);
      expect(hook.control.phase).toBe("pending");
    }
    await render({ manualContext: true, disabledReason: "Worker reply" });
    if (mode === "typed") await type(first);
    if (mode === "prefilled") await render({ value: first });
    decide.mockClear();
    await act(async () => hook.control.onToggleHold());
    await render({ manualContext: false, disabledReason: null });
    await advance(3000);
    expect(hook.control.phase).toBe("held");
    expect(decide).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => hook.control.onToggleHold());
    await advance(400);
    expect(hook.control.phase).toBe("pending");
    await advance(1550);
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.anything());
  });

  it("leaves Auto ready for new text once a manual reply is cleared", async () => {
    await enable();
    await render({ manualContext: true, disabledReason: "Worker reply" });
    await type("yes");
    await render({ manualContext: false, disabledReason: null, value: "" });
    expect(hook.control.phase).toBe("idle");
    expect(decide).not.toHaveBeenCalled();
    await type(first);
    await advance(400);
    expect(hook.control.phase).toBe("pending");
  });

  it("submits the exact typed words after a slow draft check and the usual review time", async () => {
    const raw = "write a trvael guide";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(raw + " then suggest a name");
    await advance(5);
    expect(hook.control).toMatchObject({ phase: "checking", prefix: null });
    await advance(1200);
    expect(submit).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0].signal.aborted).toBe(false);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: raw }));
    await advance(399);
    expect(hook.control.phase).toBe("pending");
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(raw, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(raw);
  });

  it("uses the typed words verbatim for a steer and its acknowledged follow-up context", async () => {
    const raw = "we shoud improve the button";
    const rest = "then explain why";
    const receipt = deferred<string>();
    await render({ targets: [{ handle: "octo", runId: "one" }] });
    steer.mockReturnValueOnce(receipt.promise);
    decide.mockResolvedValueOnce({ decision: "send", intent: "revision", prefix: raw }).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(raw + " " + rest);
    await advance(5);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: raw }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: raw });
    await advance(399);
    expect(steer).not.toHaveBeenCalled();
    await advance(1);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: raw, expectedRunId: "one", targetAgentHandle: "octo",
    }));
    expect(hook.control).toMatchObject({ phase: "sending", prefix: raw });
    await type(raw + " " + rest + " it works");
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => receipt.resolve("accepted"));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(raw);
    await render({ value: rest + " it works" });
    await advance(5);
    await advance(650);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ recent: raw, prefix: rest + " it works" }));
  });

  it("keeps a named address, the recipient boundary and the next private draft intact", async () => {
    const raw = "choose teh button color";
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: raw });
    await enable();
    await type("@sage " + raw + " then @octo show the sidebar");
    await advance(350);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: raw, suffix: "" }));
    expect(hook.control.prefix).toBe("@sage " + raw);
    await advance(1600);
    expect(submit).toHaveBeenCalledExactlyOnceWith("@sage " + raw, "sage", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith("@sage " + raw + " then ");
  });

  it.each(["edit", "cancel", "failed delivery"])("keeps the typed draft on %s", async action => {
    const raw = "fix teh button color";
    submit.mockResolvedValue(false);
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: raw }).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(raw);
    await advance(350);
    expect(hook.control.prefix).toBe(raw);
    if (action === "edit") await type("fix my button color");
    if (action === "cancel") await type(raw + " actually wait");
    await advance(2000);
    if (action === "failed delivery") expect(submit).toHaveBeenCalledExactlyOnceWith(raw, "octo", expect.any(AbortSignal));
    else expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("checks a misspelled specialty and readiness together without rewriting the draft", async () => {
    await render({ targets: [
      { handle: "octo", description: "UI designer. Private style instructions.", isDefault: true, runId: null },
      { handle: "sage", description: "Database engineer", runId: null },
    ] });
    const prefix = "suggest a buton color";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix, recipient: 0 });
    await enable();
    await type(prefix);
    await advance(400);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prefix, suffix: "", recent: undefined, wholeRequest: false, defaultCandidate: 0,
      candidates: ["octo — UI design and frontend", "sage — Databases, SQL, joins, record counts and deduplication"],
    }));
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "octo" });
    expect(submit).not.toHaveBeenCalled();
    await advance(1200);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(prefix);
  });

  const team = [
    { handle: "sage", description: "Database engineer", runId: "active" },
    { handle: "octo", bio: "Product design", runId: null, isDefault: true },
  ];

  const question = "why are my postgres joins slow";
  const continuation = question + " what colour would ";
  async function beginConfirmation(octoRunId?: string) {
    await render({ targets: team, predict: true });
    await enable();
    if (octoRunId) {
      const prefix = "which colour would suit a signup screen?";
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix, recipient: 1 });
      submit.mockResolvedValueOnce({ runId: "design" });
      await type(prefix);
      await advance(400);
      await advance(1300);
      expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
      await render({ value: "", targets: [team[0], { ...team[1], runId: octoRunId }] });
      await advance(600);
      decide.mockClear();
      submit.mockClear();
      consumePrefix.mockClear();
    }
    const firstCheck = deferred<unknown>();
    const verdict = deferred<unknown>();
    decide.mockReturnValueOnce(firstCheck.promise).mockReturnValueOnce(verdict.promise)
      .mockResolvedValue({ decision: "wait" });
    await type(question + " ");
    await advance(1200);
    await type(continuation);
    await act(async () => firstCheck.resolve({
      decision: "send", intent: "request", prefix: question, recipient: 0,
    }));
    await advance(1);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: question, recipient: "sage" });
    expect(decide).toHaveBeenCalledTimes(2);
    const [input] = decide.mock.calls[1];
    expect(input).toMatchObject({
      confirmPrefix: question, confirmRecipient: 0, prefix: continuation.trimEnd(),
      classifyIntent: true, suffix: "", wholeRequest: false,
    });
    expect(input.predict).toBeFalsy();
    expect(input.multiRequest).toBeFalsy();
    return verdict;
  }

  it.each([80, 1200])("overlaps a %ims confirmation with the same visible preview", async delay => {
    const verdict = await beginConfirmation();
    await type(continuation + "suit a signup screen");
    await advance(delay);
    expect(steer).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => verdict.resolve({ decision: "send", intent: "request", prefix: question, recipient: 0 }));
    if (delay < 400) {
      await advance(310);
      expect(steer).not.toHaveBeenCalled();
    }
    await advance(15);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: "queue", targetAgentHandle: "sage", content: question, expectedRunId: "active",
    }));
    expect(submit).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("keeps Sage’s confirmation and review time when Octo’s acknowledged turn finishes", async () => {
    const verdict = await beginConfirmation("design");
    const { signal } = decide.mock.calls[1][0];
    await advance(120);
    await render({ targets: team });
    expect(signal.aborted).toBe(false);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: question, recipient: "sage" });
    await act(async () => verdict.resolve({ decision: "send", intent: "request", prefix: question, recipient: 0 }));
    await advance(275);
    expect(steer).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await advance(10);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: "queue", targetAgentHandle: "sage", content: question, expectedRunId: "active",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(question + " ");
    expect(submit).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it.each(["replacement", "backlog", "queued", "disabled", "unconfirmed"])(
    "discards Sage’s confirmation when Octo’s transition is unsafe (%s)", async reason => {
      const verdict = await beginConfirmation(reason === "unconfirmed" ? "other" : "design");
      const { signal } = decide.mock.calls[1][0];
      await render({ targets: [team[0], {
        ...team[1], runId: reason === "replacement" ? "new" : null,
        backlog: reason === "backlog", queued: reason === "queued",
        disabledReason: reason === "disabled" ? "Waiting for a single matching turn." : null,
      }] });
      expect(signal.aborted).toBe(true);
      await act(async () => verdict.resolve({ decision: "send", intent: "request", prefix: question, recipient: 0 }));
      await advance(2000);
      expect(steer).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it.each(["wait", "other agent", "revision", "edit", "pause", "turn", "cancel", "scope"])(
    "never delivers a provisional preview after %s", async reason => {
      const verdict = await beginConfirmation();
      if (reason === "turn") await render({ targets: [{ ...team[0], runId: "new" }, team[1]] });
      if (reason === "edit") await type("rephrase my question");
      if (reason === "pause") await act(async () => hook.hold());
      if (reason === "cancel") await type(continuation + "actually cancel that");
      if (reason === "scope") await render({ scope: "different" });
      await advance(600);
      await act(async () => verdict.resolve(reason === "wait" ? { decision: "wait" } : {
        decision: "send", intent: reason === "revision" ? "revision" : "request",
        prefix: question, recipient: reason === "other agent" ? 1 : 0,
      }));
      await advance(2000);
      expect(steer).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it.each(["confirmed", "edit", "wait", "shorter"])(
    "keeps a single-agent confirmation bound to its checked words (%s)", async mode => {
      const request = "can you suggest a colour";
      const wait = mode === "wait" || mode === "shorter";
      const draft = request + (wait ? " matching my brand" : " explain the plan");
      const response = deferred<unknown>();
      const verdict = deferred<unknown>();
      decide.mockReturnValueOnce(response.promise).mockReturnValueOnce(verdict.promise)
        .mockResolvedValueOnce(wait ? { decision: "send", prefix: mode === "wait" ? draft : request, intent: "request" } : { decision: "wait" })
        .mockResolvedValue({ decision: "wait" });
      await render({ predict: true });
      await enable();
      await type(request + " ");
      await advance(400);
      await type(draft);
      await act(async () => response.resolve({ decision: "send", prefix: request, intent: "request" }));
      await advance(800);
      expect(decide.mock.calls[1][0]).toMatchObject({ confirmPrefix: request, prefix: draft });
      expect(decide.mock.calls[1][0].confirmRecipient).toBeUndefined();
      if (mode === "edit") await type(draft + "ning process");
      await advance(500);
      expect(submit).not.toHaveBeenCalled();
      await act(async () => verdict.resolve(wait ? { decision: "wait" } :
        { decision: "send", intent: "request", prefix: request }));
      await advance(800);
      await advance(2000);
      if (wait) {
        expect(decide).toHaveBeenCalledTimes(3);
        expect(decide.mock.calls[2][0].prefix).toBe(draft);
        expect(decide.mock.calls[2][0].confirmPrefix).toBeUndefined();
      }
      if (mode === "shorter" || mode === "edit") expect(submit).not.toHaveBeenCalled();
      else expect(submit).toHaveBeenCalledExactlyOnceWith(wait ? draft : request, "octo", expect.anything());
    },
  );

  it("can recover a different split when the provisional cut included part of the next question", async () => {
    const first = "what is the difference between a primary key and a foreign key";
    const second = "what is the difference between padding and margin in css";
    const proposed = first + " what is the difference";
    const draft = first + " " + second;
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValueOnce({ decision: "wait" })
      .mockResolvedValueOnce({ decision: "send", prefix: first, recipient: 0, intent: "request" })
      .mockResolvedValue({ decision: "wait" });
    await render({ targets: team, predict: true });
    await enable();
    await type(proposed + " ");
    await advance(400);
    await type(draft);
    await act(async () => response.resolve({ decision: "send", prefix: proposed, recipient: 0, intent: "request" }));
    await advance(800);
    expect(decide.mock.calls[1][0].confirmPrefix).toBe(proposed);
    expect(steer).not.toHaveBeenCalled();
    await advance(800);
    expect(decide.mock.calls[2][0]).toMatchObject({ wholeRequest: false, prefix: draft });
    expect(hook.control).toMatchObject({ phase: "pending", prefix: first });
    await advance(399);
    expect(steer).not.toHaveBeenCalled();
    await advance(2);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: first, targetAgentHandle: "sage" }));
  });

  it("uses the first eligible word break to verify an exact typed forecast", async () => {
    const start = "what is the difference between a primary key and a foreign";
    const text = start + " key";
    const prediction = deferred<unknown>();
    const verdict = deferred<unknown>();
    decide.mockReturnValueOnce(prediction.promise).mockReturnValueOnce(verdict.promise);
    await render({ targets: team, predict: true });
    await enable();
    await type(start + " ");
    await advance(400);
    await advance(800);
    await type(text + " what ");
    await act(async () => prediction.resolve({ decision: "wait", prediction: {
      insert: " key", recipient: 0, intent: "request",
    } }));
    await advance(50);
    expect(decide).toHaveBeenCalledTimes(1);
    await type(text + " what is ");
    await advance(5);
    expect(decide.mock.calls[1][0]).toMatchObject({ confirmPrefix: text, confirmRecipient: 0, prefix: text + " what is" });
    expect(hook.control.prefix).toBe(text);
    await advance(700);
    expect(steer).not.toHaveBeenCalled();
    await act(async () => verdict.resolve({ decision: "send", prefix: text, recipient: 0, intent: "request" }));
    await advance(10);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: text, targetAgentHandle: "sage" }));
  });

  it("uses the model's boundary between two unpunctuated questions for the same specialist", async () => {
    const first = "explain common postgres indexing mistakes with an example for each";
    const second = "how can i back up a postgres database";
    const stream = first + " " + second;
    await render({ targets: team });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first })
      .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: second, recipient: 0 });
    await enable();
    await type(stream);
    await advance(400);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: stream, suffix: "" }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: first, recipient: "sage" });
    expect(steer).not.toHaveBeenCalled();
    await advance(420);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: "queue", content: first, targetAgentHandle: "sage",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    await render({ value: second });
    await advance(10);
    await advance(750);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: second, suffix: "" }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: second, recipient: "sage" });
    await advance(1600);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({ content: second, targetAgentHandle: "sage" }));
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["confirmed", "unknown", "conflict"])("batches a known specialist only with a matching turn (%s)", async scenario => {
    const first = "explain postgres indexing mistakes";
    const second = "how can i back up a postgres database";
    const idleTeam = [{ ...team[0], runId: null }, team[1]];
    await render({ targets: idleTeam });
    if (scenario === "confirmed") submit.mockResolvedValueOnce({ runId: "active" });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first,
      recipient: scenario === "conflict" ? 1 : 0,
      additional: [{ prefix: second, recipient: 0, intent: "request" }] })
      .mockResolvedValue({ decision: "wait" });
    await enable();
    await type(first + "   " + second);
    await advance(400);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ multiRequest: true, wholeRequest: false }));
    await advance(450);
    if (scenario === "conflict") {
      expect(submit).not.toHaveBeenCalled();
      expect(hook.control.phase).toBe("held");
      return;
    }
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first + "   ");
    await render({ value: second, targets: scenario === "confirmed" ? team : idleTeam });
    await advance(1);
    await advance(1800);
    expect(submit).toHaveBeenCalledTimes(1);
    if (scenario === "confirmed") {
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "queue", content: second }));
      expect(decide).toHaveBeenCalledTimes(1);
    } else {
      expect(steer).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledTimes(2);
    }
  });

  it.each(["without changing any existing indexes", "actually use sqlite instead", "make it shorter please"])(
    "keeps a proposed same-agent split attached to a modifier (%s)", async tail => {
      const prefix = "explain common postgres indexing mistakes";
      await render({ targets: team });
      decide.mockResolvedValue({ decision: "send", intent: "request", prefix });
      await enable();
      await type(prefix + " " + tail);
      await advance(400);
      await advance(2000);
      expect(steer).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    },
  );

  it("rechecks a question with added context before sending it once to the main assistant", async () => {
    const question = "can you tell me what the weather is?";
    const whole = question + "  I think I need help understanding what I shoudl wear";
    await render({ targets: team });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: question, recipient: 1 })
      .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: whole, recipient: 1 });
    await enable();
    await type(question);
    await advance(200);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: question });
    await type(whole);
    await advance(1200);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({
      prefix: whole, suffix: "", wholeRequest: false, defaultCandidate: 1,
    }));
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "octo", prefix: whole, message: null });
    expect(submit).not.toHaveBeenCalled();
    await advance(600);
    expect(submit).toHaveBeenCalledExactlyOnceWith(whole, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(whole);
  });

  it("lets a joint decision distinguish complete questions ending in a preposition from unfinished constraints", async () => {
    const first = "what does sql stand for";
    const second = "what does css stand for";
    await render({ targets: team });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first, recipient: 0,
      additional: [{ prefix: second, recipient: 1, intent: "request" }] });
    await enable();
    await type(first + " " + second);
    await advance(350);
    await advance(1200);
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first + " ");
    await render({ value: second });
    await advance(1);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: second });
    await type(second + " in");
    decide.mockResolvedValueOnce({ decision: "wait" });
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).toHaveBeenCalledTimes(1);
  });

  it("reuses three exact requests from one decision after separate receipts and previews", async () => {
    const first = "why are my postgres joins slow";
    const second = "which css unit scales with text";
    const third = "what does a primary key do";
    const accepted = deferred<string>();
    steer.mockReturnValueOnce(accepted.promise).mockResolvedValue("accepted");
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first, recipient: 0,
      additional: [{ prefix: second, recipient: 1, intent: "request" }, { prefix: third, recipient: 0, intent: "request" }] });
    await render({ targets: team });
    await enable();
    await type(first + "   " + second + " " + third);
    await advance(350);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ multiRequest: true, wholeRequest: false }));
    await advance(1200);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => accepted.resolve("accepted"));
    expect(consumePrefix).toHaveBeenLastCalledWith(first + "   ");
    await render({ value: second + " " + third });
    await advance(1);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: second, recipient: "octo" });
    await advance(399);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(second, "octo", expect.any(AbortSignal));
    await render({ value: third });
    await advance(1);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: third, recipient: "sage" });
    await advance(410);
    expect(steer.mock.calls.map(([r]) => [r.mode, r.content])).toEqual([["queue", first], ["queue", third]]);
    expect(consumePrefix.mock.calls.map(([p]) => p)).toEqual([first + "   ", second + " ", third]);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it.each(["edit", "append", "pause", "run change", "wrong recipient", "no receipt"])(
    "discards cached recipients on %s", async reason => {
      const first = "what type of paint lasts longest";
      const second = "explain how postgres indexes work";
      const fresh = second + (reason === "append" ? " on a large table" : "");
      await render({ targets: team });
      await enable();
      if (reason === "no receipt") submit.mockResolvedValueOnce(false);
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first, recipient: 1,
        additional: [{ prefix: second, recipient: reason === "wrong recipient" ? 1 : 0, intent: "request" }] })
        .mockResolvedValue({ decision: "wait" });
      await type(first + " " + second + " ");
      await advance(360);
      await advance(450);
      expect(submit).toHaveBeenCalledTimes(1);
      if (reason === "pause") await act(async () => hook.hold());
      if (reason !== "no receipt") await render({
        targets: reason === "run change" ? [{ ...team[0], runId: "replacement" }, team[1]] : team,
        value: reason === "edit" ? "explain how postgres tables work " : fresh + " ",
      });
      await advance(5);
      await advance(2500);
      expect(steer).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(consumePrefix).toHaveBeenCalledTimes(reason === "no receipt" ? 0 : 1);
    });

  it("offers Tab without ever treating an unaccepted prediction as editor text", async () => {
    const prefix = "can you give me an example of a";
    await render({ predict: true });
    await enable();
    decide.mockResolvedValue({ decision: "wait", prediction: { insert: " metaphor?", intent: "request" } });
    await type(prefix);
    expect(hook.prediction).toBeNull();
    await advance(400);
    expect(hook.prediction).toEqual({ value: prefix, remainder: " metaphor?" });
    await advance(5000);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, predict: true }));
    expect(hook.control.prefix).toBeNull();
    await type(prefix + " met");
    expect(hook.prediction).toEqual({ value: prefix + " met", remainder: "aphor?" });
    await act(async () => hook.hold());
    await advance(500);
    expect(hook.prediction).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["fixed", "group", "while checking"])("uses a prepared exact match after a full quiet window (%s)", async mode => {
    const prefix = "what is the difference between a primary key and a";
    const insert = " foreign key?";
    const response = deferred<unknown>();
    await render({ predict: true, ...(mode !== "fixed" ? { targets: team } : {}) });
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(prefix + " ");
    await advance(400);
    if (mode === "while checking") await type(prefix + " for");
    await act(async () => response.resolve({ decision: "wait", prediction: {
      insert, intent: "request", recipient: mode === "fixed" ? undefined : 0,
    } }));
    expect(hook.prediction?.remainder).toBe(mode === "while checking" ? "eign key?" : "foreign key?");
    await type(prefix + insert);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: prefix + insert });
    expect(hook.prediction).toBeNull();
    await advance(1549);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(1);
    if (mode === "fixed") expect(submit).toHaveBeenCalledExactlyOnceWith(prefix + insert, "octo", expect.anything());
    else expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "queue", targetAgentHandle: "sage", content: prefix + insert }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(prefix + insert);
  });

  it.each(["different", "display only", "hold", "change turn", "late constraint", "toggle", "dismiss", "restore", "IME"])(
    "does not reuse a prediction after %s", async reason => {
      const prefix = "what is a primary";
      const full = prefix + " key?";
      await render({ predict: true, targets: team });
      await enable();
      const prediction = reason === "display only" ? { insert: " key?" } : { insert: " key?", intent: "request", recipient: 0 };
      decide.mockResolvedValueOnce({ decision: "wait", prediction }).mockResolvedValue({ decision: "wait" });
      await type(prefix);
      await advance(400);
      expect(hook.prediction?.remainder).toBe(" key?");
      if (reason === "toggle") await render({ predict: false });
      if (reason === "hold") await act(async () => hook.hold());
      if (reason === "dismiss") await act(async () => hook.dismissPrediction());
      if (reason === "IME") await act(async () => hook.onCompositionStart());
      if (reason === "change turn") await render({ targets: [{ ...team[0], runId: "new" }, team[1]] });
      if (reason === "restore") await render({ value: full });
      else await type(reason === "different" ? prefix + " color" : full);
      if (reason === "late constraint") {
        await advance(1250);
        await type(full + " with examples please");
      }
      await advance(3000);
      expect(hook.prediction).toBeNull();
      expect(steer).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
      if (reason === "different" || reason === "display only") expect(decide).toHaveBeenCalledTimes(2);
    });

  it.each(["fixed", "group"])("starts a forecast at an early word break and waits after the last real key (%s)", async mode => {
    const prefix = "what makes a good";
    const full = prefix + " headline";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await render({ predict: true, ...(mode === "group" ? { targets: team } : {}) });
    await enable();
    for (let i = 1; i <= full.length; i++) {
      await type(full.slice(0, i));
      if (i <= prefix.length) expect(decide).not.toHaveBeenCalled();
      await advance(100);
    }
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, predict: true, suffix: "" }));
    await act(async () => response.resolve({ decision: "wait", prediction: {
      insert: " headline", intent: "request", ...(mode === "group" ? { recipient: 1 } : {}),
    } }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: full });
    await advance(1449);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(full, "octo", expect.anything());
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it.each(["typing", "restore", "divergence"])("checks the origin of a prediction completed before the earlier receipt (%s)", async mode => {
    const a = "which sql aggregate gives the largest value";
    const b = "what css unit is relative to the";
    const insert = " root font size";
    const full = b + (mode === "divergence" ? " viewport width" : insert);
    const response = deferred<unknown>();
    await render({ predict: true, targets: team });
    await enable();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await type(a + " " + b + " ");
    await advance(400);
    if (mode === "restore") await render({ value: a + " " + full });
    else await type(a + " " + full);
    await act(async () => response.resolve({ decision: "send", prefix: a, intent: "request", recipient: 0,
      prediction: { insert, recipient: 1, intent: "request" } }));
    await advance(450);
    expect(steer.mock.calls.map(([r]) => r.content)).toEqual([a]);
    await render({ value: full });
    await advance(1);
    await advance(1098);
    expect(submit).not.toHaveBeenCalled();
    await advance(1000);
    if (mode === "typing") {
      expect(submit).toHaveBeenCalledExactlyOnceWith(full, "octo", expect.anything());
      expect(decide).toHaveBeenCalledTimes(1);
    } else {
      expect(submit).not.toHaveBeenCalled();
      expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: full }));
    }
  });

  it.each(["what css unit ", "with no duplicate "])("asks about the actual words after typing past an exact forecast (%s)", async tail => {
    const prefix = "which sql aggregate gives the largest";
    const end = prefix + " value";
    await render({ predict: true, targets: team });
    await enable();
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await type(prefix + " ");
    await advance(400);
    await advance(900);
    const words = tail.trim().split(" ");
    await type(end + " " + words[0] + " ");
    await act(async () => response.resolve({ decision: "wait", prediction: {
      insert: " value", recipient: 0, intent: "request",
    } }));
    await advance(100);
    await type(end + " " + words.slice(0, 2).join(" ") + " ");
    await advance(100);
    expect(decide).toHaveBeenCalledTimes(1);
    const draft = end + " " + tail;
    await type(draft);
    await advance(10);
    expect(decide).toHaveBeenCalledTimes(2);
    const check = decide.mock.calls[1][0];
    expect(check).toMatchObject({
      prefix: draft.trimEnd(), suffix: "", wholeRequest: false, classifyIntent: true, candidates: expect.any(Array),
    });
    expect(check.predict).toBeUndefined();
    expect(check.multiRequest).toBeUndefined();
    if (tail === "what css unit ") expect(check).toMatchObject({ confirmPrefix: end, confirmRecipient: 0 });
    else expect(check.confirmPrefix).toBeUndefined();
    await advance(2000);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each(["pause", "overrun"])("focuses a follow-up check on one boundary after a %s", async mode => {
    await render({ predict: true, targets: team });
    await enable();
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    const start = "how do css grids";
    await type(start + " ");
    await advance(400);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ multiRequest: true, predict: true }));
    await advance(mode === "pause" ? 800 : 3100);
    const full = start + " handle variable width columns";
    await type(full + (mode === "pause" ? "" : " "));
    await act(async () => response.resolve({ decision: "wait" }));
    await advance(450);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({
      prefix: full, suffix: "", wholeRequest: false, classifyIntent: true, multiRequest: undefined,
      predict: mode === "pause" ? true : undefined,
    }));
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it("defers the predicted tail until both typed requests have receipts", async () => {
    const a = "which sql aggregate gives the largest value";
    const b = "what is a primary key";
    const c = "what css unit is relative to the";
    const insert = " root font size?";
    await render({ predict: true, targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", prefix: a, intent: "request", recipient: 0,
      additional: [{ prefix: b, recipient: 0, intent: "request" }], prediction: { insert, recipient: 1, intent: "request" } });
    await type([a,b,c].join(" "));
    await advance(400);
    expect(hook.prediction).toBeNull();
    await advance(450);
    await render({ value: b + " " + c });
    await advance(1);
    expect(hook.prediction).toBeNull();
    await advance(450);
    await render({ value: c });
    await advance(1);
    expect(steer.mock.calls.map(([r]) => r.content)).toEqual([a,b]);
    expect(hook.prediction).toEqual({ value: c, remainder: insert });
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
    await type(c + insert);
    await advance(1550);
    expect(submit).toHaveBeenCalledExactlyOnceWith(c + insert, "octo", expect.anything());
    expect(decide).toHaveBeenCalledTimes(1);
  });

  const heading = "suggest a short heading for the signup screen of a surf school without using the word surf";

  async function checkRemainder(text: string, result = "wait") {
    await render({ targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: question, recipient: 0 })
      .mockResolvedValueOnce({ decision: result }).mockResolvedValue({ decision: "wait" });
    await type(question + " " + text);
    await advance(400);
    await advance(450);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: question, mode: "queue" }));
    expect(consumePrefix).toHaveBeenCalledOnce();
    consumePrefix.mockClear();
    await render({ value: text });
    await advance(1);
    await advance(250);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: text, wholeRequest: false });
    expect(Boolean(decide.mock.calls[1][0].multiRequest)).toBe(!options.predict);
  }

  it("checks a deferred group remainder as one request after the quiet window and previews it before delivery", async () => {
    await checkRemainder(heading);
    decide.mockResolvedValueOnce({ decision: "send", prefix: heading, recipient: 1, intent: "request" });
    await advance(448);
    expect(decide).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(3);
    const check = decide.mock.calls[2][0];
    expect(check).toMatchObject({
      prefix: heading, suffix: "", candidates: decide.mock.calls[1][0].candidates, wholeRequest: true, classifyIntent: true,
    });
    expect(check.multiRequest).toBeFalsy();
    expect(check.predict).toBeFalsy();
    expect(hook.control).toMatchObject({ phase: "pending", prefix: heading, recipient: "octo" });
    await advance(399);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(heading, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(heading);
  });

  it.each([true, false])("reviews a deferred ending once even if autocomplete changes (initially %s)", async predict => {
    await render({ predict });
    await checkRemainder(heading);
    const review = deferred<unknown>();
    decide.mockReturnValueOnce(review.promise);
    await advance(500);
    expect(decide).toHaveBeenCalledTimes(3);
    const check = decide.mock.calls[2][0];
    expect(check.wholeRequest).toBe(true);
    expect(check.predict).toBeFalsy();
    await render({ predict: !predict });
    expect(check.signal.aborted).toBe(false);
    expect(decide).toHaveBeenCalledTimes(3);
    await act(async () => review.resolve({ decision: "send", intent: "request", prefix: heading, recipient: 1 }));
    await advance(400);
    expect(submit).toHaveBeenCalledExactlyOnceWith(heading, "octo", expect.any(AbortSignal));
  });

  it("does not apply the final check to a heading extended during preview", async () => {
    await checkRemainder(heading);
    decide.mockResolvedValueOnce({ decision: "send", prefix: heading, recipient: 1, intent: "request" });
    await advance(500);
    expect(hook.control.phase).toBe("pending");
    await type(heading + " and keep it under ten characters");
    await advance(2000);
    await advance(2000);
    expect(decide.mock.calls.filter(([r]) => r.wholeRequest)).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each(["wait", "prefix only", "new words", "pause", "new chat"])(
    "keeps the unsent draft when the final review cannot authorize it (%s)", async mode => {
      await checkRemainder(heading);
      const review = deferred<unknown>();
      decide.mockReturnValueOnce(review.promise);
      await advance(500);
      expect(decide.mock.calls[2][0].wholeRequest).toBe(true);
      if (mode === "new words") await type(heading + " and make it suitable for kids");
      if (mode === "pause") await act(async () => hook.hold());
      if (mode === "new chat") await render({ scope: "new chat" });
      await act(async () => review.resolve(mode === "wait" ? { decision: "wait" } : {
        decision: "send", intent: "request", recipient: 1,
        prefix: mode === "prefix only" ? "suggest a short heading for the signup screen" : heading,
      }));
      await advance(3000);
      await advance(3000);
      expect(decide.mock.calls.filter(([r]) => r.wholeRequest)).toHaveLength(1);
      expect(submit).not.toHaveBeenCalled();
      expect(steer).toHaveBeenCalledTimes(1);
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it.each(["clarify", "incomplete", "pause", "edit"])(
    "does not ask for a final decision after %s", async mode => {
      await checkRemainder(mode === "incomplete" ? "suggest a short label for" : heading,
        mode === "clarify" ? mode : "wait");
      if (mode === "pause") await act(async () => hook.hold());
      if (mode === "edit") await type(heading + " but only if");
      await advance(4000);
      await advance(4000);
      expect(decide.mock.calls.filter(([r]) => r.wholeRequest)).toHaveLength(0);
      expect(submit).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it("uses the first joint decision to split a topic change and checks the remainder after receipt", async () => {
    const first = "but I want a nice oen, can you help me pick one?";
    const second = "Btw what is 2+3?";
    await render({ targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first, recipient: 1 })
      .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: second, recipient: 1 });
    await type(first + " " + second + " ");
    await advance(200);
    expect(hook.control.prefix).toBe(first);
    await advance(450);
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first + " ");
    await render({ value: second + " " });
    await advance(5);
    await advance(700);
    await advance(1200);
    expect(decide.mock.calls.map(([r]) => [r.prefix, r.suffix, r.wholeRequest])).toEqual([
      [first + " " + second, "", false], [second, "", false],
    ]);
    expect(submit.mock.calls.map(([text, handle]) => [text, handle])).toEqual([[first, "octo"], [second, "octo"]]);
  });

  it.each([
    ["why are my postgres joins slow?", "unrelated thought what shade suits a cafe logo?"],
    ["why are my postgres joins slow", "cambio de tema qué color usarías para un botón"],
    ["why are my postgres joins slow?", "another thought which button looks more inviting?"],
  ])("previews only the selected words and consumes only their delimiter (%s %s)", async (a, b) => {
    await render({ targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: a, recipient: 0 });
    await type("  " + a + "   " + b);
    await advance(380);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prefix: a + "   " + b, suffix: "", wholeRequest: false, defaultCandidate: 1,
    }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: "  " + a, recipient: "sage" });
    await advance(450);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: "  " + a, targetAgentHandle: "sage", mode: "queue",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith("  " + a + "   ");
  });

  it.each([
    ["why are my joins slow without an index", "why are my joins slow", 0],
    ["why are my postgres joins slow? my database", "why are my postgres joins slow?", 0],
    ["can you suggest a colour? I", "can you suggest a colour?", 1],
    ["can you compare the results only for today", "can you compare the results", 1],
    ["is this SQL or UI", "is this SQL or UI", 0],
    ["is this SQL or UI", "is this SQL", 0],
    ["review the database and button", "review the database and button", 1],
    ["review the database and button", "review the database", 0],
    ["can you choose a font actually change it", "can you choose a font", 1],
    ["write a SQL query. different topic what is a mocha?", "write a SQL query.", 1],
    ["can you tell me what this means", "can you tell me wh", 0],
    ["how does this work? other topic where is Rome?", "injected", 0],
  ])("rejects an unsafe or mismatched joint cut for %s", async (draft, prefix, recipient) => {
    await render({ targets: team });
    await enable();
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix, recipient });
    await type(draft);
    await advance(400);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(hook.control.prefix).toBeNull();
    await advance(2000);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("checks a known specialist at the first word break after 4.2s and rechecks a late constraint", async () => {
    const request = "explain how postgres uses composite indexes";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    for (let i = 1; i <= request.length; i++) {
      await type(request.slice(0, i));
      await advance(100);
    }
    expect(decide).not.toHaveBeenCalled();
    await type(request + " ");
    await advance(10);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: request }));
    expect(hook.control).toMatchObject({ phase: "checking", recipient: "sage" });

    const full = request + " for a table with sparse data";
    await type(full);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: request }));
    await advance(700);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: full }));
    await advance(1600);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("counts time spent typing during a group preview toward the next 2.1s sample", async () => {
    const question = "why are my postgres joins slow";
    let tail = "what colour would ";
    const draft = question + " " + tail;
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: question, recipient: 0 })
      .mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    await type(draft);
    await advance(350);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: question, recipient: "sage" });
    for (const key of "look") {
      tail += key;
      await type(question + " " + tail);
      await advance(100);
    }
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(question + " ");
    await render({ value: tail });
    for (const key of " best on a house") {
      tail += key;
      await type(tail);
      await advance(100);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    await type(tail + " ");
    await advance(100);
    expect(decide.mock.calls.map(([r]) => r.prefix)).toEqual([draft.trimEnd(), tail]);
    expect(consumePrefix).toHaveBeenCalledTimes(1);
  });

  it.each(["explain how postgres uses indexes", "why do postgres indexes help"])(
    "keeps an isolated split when the next question gains a second specialty (%s)", async request => {
      const response = deferred<unknown>();
      decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
      await render({ targets: team });
      await enable();
      const snapshot = request + " what size should ";
      await type(snapshot);
      await advance(350);
      const check = decide.mock.calls[0][0];
      await type(snapshot + "a button");
      expect(check.signal.aborted).toBe(false);
      await act(async () => response.resolve({
        decision: "send", intent: "request", prefix: request, recipient: check.candidates ? 0 : undefined,
      }));
      expect(hook.control).toMatchObject({ phase: "pending", prefix: request, recipient: "sage" });
      await type(snapshot + "a button be on a phone");
      await advance(410);
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        content: request, targetAgentHandle: "sage",
      }));
      expect(submit).not.toHaveBeenCalled();
    });

  it.each([
    ["why postgres", "what size should ", "a button be", "pending"],
    ["why is postgres slow", "what about ", "css", "checking"],
    ["explain postgres", "what size should ", "a button be", "checking"],
    ["explain postgres", "what size should ", "a button be", "pending"],
  ])("rejects a short mixed-topic split after appending to %s %s%s during %s", async (prefix, rest, extra, phase) => {
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    const snapshot = prefix + " " + rest;
    await type(snapshot);
    await advance(350);
    const recipient = decide.mock.calls[0][0].candidates ? 0 : undefined;
    if (phase === "checking") await type(snapshot + extra);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix, recipient }));
    if (phase === "pending") {
      expect(hook.control.prefix).toBe(prefix);
      await type(snapshot + extra);
    }
    expect(hook.control.prefix).toBeNull();
    await advance(2000);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each(["checking", "pending"])("suspends a split while the next thought is unresolved during %s", async phase => {
    const prefix = "which css unit is relative to the root element";
    const draft = prefix + " how many rows are in ";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    await type(draft);
    await advance(350);
    const tail = draft + "a cross join of four rows and ";
    if (phase === "checking") await type(tail);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix, recipient: 1 }));
    if (phase === "pending") await type(tail);
    await advance(600);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await type(tail + "eight rows");
    await advance(10);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(prefix + " ");
  });

  it("uses a joint cut while typing keeps extending the second question without a pause", async () => {
    const a = "why are my postgres joins so painfully slow";
    const stream = a + " what colour would look best on the front of a bakery in a small village in the countryside";
    const response = deferred<unknown>();
    decide.mockResolvedValueOnce({ decision: "wait" }).mockReturnValueOnce(response.promise);
    await render({ targets: team });
    await enable();
    let typed = "";
    for (const key of stream) {
      await type(typed += key);
      await advance(100);
      if (decide.mock.calls.length === 2) break;
    }
    expect(typed.endsWith(" ")).toBe(true);
    expect(typed.length * 100).toBeLessThan(7400);
    expect(typed).toContain(a + " what colour would ");
    expect(decide.mock.calls.map(([r]) => r.prefix)).toEqual([a, typed.trimEnd()]);
    expect(decide.mock.calls[1][0]).toMatchObject({ suffix: "", wholeRequest: false });
    await type(stream.slice(0, typed.length + 3));
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: a, recipient: 0 }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: a, recipient: "sage" });
    await type(stream);
    await advance(410);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: a, targetAgentHandle: "sage" }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(a + " ");
  });

  it("checks a new sentence at a word break and keeps the full preview window while typing", async () => {
    const first = "why are my postgres joins slow?";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await render({ targets: team });
    await enable();
    const start = first + " unrelated";
    for (let i = 1; i <= start.length; i++) {
      await type(start.slice(0, i));
      await advance(70);
    }
    expect(decide).not.toHaveBeenCalled();
    await type(start + " ");
    await advance(5);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prefix: start, wholeRequest: false, suffix: "",
    }));
    await type(start + " thought what shade suits");
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: first, recipient: 0 }));
    expect(hook.control).toMatchObject({ phase: "pending", prefix: first, recipient: "sage" });
    await advance(399);
    expect(steer).not.toHaveBeenCalled();
    await type(start + " thought what shade suits a cafe");
    await advance(1);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: first, targetAgentHandle: "sage" }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first + " ");
  });

  it("declines an early model cut on a short fragment followed by supporting detail", async () => {
    const first = "how could i improve the cafe?";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    await type(first + " My ");
    await advance(110);
    expect(decide).not.toHaveBeenCalled();
    await advance(300);
    await type(first + " My walls are blue");
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: first, recipient: 1 }));
    await advance(2100);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: first + " My walls are blue" }));
    expect(consumePrefix).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("checks a revision attached to an unsent question once, without retrying the question alone", async () => {
    const draft = "can you suggest a colour for a cafe? This needs to work with a blue floor";
    await render({ targets: team });
    await enable();
    decide.mockImplementation(async ({ prefix }) => ({ decision: "send", intent: "request", prefix, recipient: 1 }));
    await type(draft);
    await advance(400);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: draft, wholeRequest: false }));
    await advance(1600);
    expect(submit).toHaveBeenCalledExactlyOnceWith(draft, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(draft);
  });

  it.each(["@sage ", ""])("keeps a late revision with a punctuated, locally routed request (%s)", async address => {
    const body = "write a SQL query.";
    const full = body + " Make it faster";
    await render({ targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: body })
      .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: full });
    await type(address + body);
    await advance(200);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: address + body });
    await type(address + full);
    expect(hook.control.prefix).toBeNull();
    await advance(800);
    await advance(1600);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: address + full, targetAgentHandle: "sage",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(address + full);
  });

  it.each(["checking", "pending"])("withdraws a split that turns into a revision while %s", async phase => {
    const a = "what colour would you use";
    const draft = a + " change the title ";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    await type(draft);
    await advance(380);
    const approve = () => act(async () => response.resolve({ decision: "send", intent: "request", prefix: a, recipient: 1 }));
    if (phase === "pending") await approve();
    expect(hook.control.phase).toBe(phase);
    await type(draft + "instead");
    if (phase === "checking") await approve();
    expect(hook.control.prefix).toBeNull();
    await advance(2200);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("discards a whole-draft approval if the group question gained more context", async () => {
    const question = "could you suggest a colour?";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
    await render({ targets: team });
    await enable();
    await type(question + " ");
    await advance(400);
    await type(question + " I have blue walls");
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: question, recipient: 1 }));
    await advance(2200);
    expect(decide.mock.calls[1][0].prefix).toBe(question + " I have blue walls");
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each(["why are my postgres joins slow", "explain why postgres joins are slow"])(
    "rechecks at a word break after a superseded approval for %s", async first => {
      const response = deferred<unknown>();
      decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
      await render({ targets: team });
      await enable();
      await type(first + " ");
      await advance(380);
      await advance(1100);
      await type(first + " what colour wo");
      const recipient = decide.mock.calls[0][0].candidates ? 0 : undefined;
      await act(async () => response.resolve({ decision: "send", intent: "request", prefix: first, recipient }));
      await advance(50);
      expect(decide).toHaveBeenCalledTimes(1);
      await type(first + " what colour would ");
      await advance(10);
      expect(decide.mock.calls.map(([r]) => r.prefix)).toEqual([first, first + " what colour would"]);
      expect(decide.mock.calls[1][0].confirmPrefix).toBe(first);
      await advance(4000);
      // The boundary was rejected. Allow one check of the settled draft.
      expect(decide).toHaveBeenCalledTimes(3);
      const whole = decide.mock.calls[2][0];
      expect(whole).toMatchObject({ wholeRequest: false, prefix: first + " what colour would" });
      expect(whole.confirmPrefix).toBeUndefined();
      expect(whole.multiRequest).toBeUndefined();
      await advance(4000);
      expect(decide).toHaveBeenCalledTimes(3);
      expect(steer).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it("checks a new topic with one routing hint while keeping both deliveries separate", async () => {
    const a = "why are my joins so sloow";
    const b = "how can i make the sign up page less busy";
    await render({ targets: team });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: a, recipient: 0 })
      .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: b, recipient: 1 });
    await enable();
    await type(a + " then how can i");
    await advance(50);
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "sage" });
    await type(a + " then " + b);
    await advance(450);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: "queue", targetAgentHandle: "sage", content: a, expectedRunId: "active",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(a + " then ");
    await render({ value: b });
    await advance(5);
    await advance(650);
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "octo" });
    await advance(1100);
    expect(submit).toHaveBeenCalledExactlyOnceWith(b, "octo", expect.any(AbortSignal));
    expect(decide.mock.calls.map(([r]) => [r.prefix, r.suffix, r.recent, r.defaultCandidate])).toEqual([
      [a, "", undefined, 1], [b, "", "Last recipient #0: " + a, 1],
    ]);
  });

  it.each(["remove", "steer", "unrelated"] as const)("reconciles an acknowledged queue receipt on %s", async action => {
    const original = "could you make the examples shorter";
    const next = "what would another version cost";
    const revision = "please limit the examples to three";
    await render({ targets: team });
    await enable();
    decide.mockResolvedValueOnce({ decision: "send", prefix: original, recipient: 0, intent: "revision" })
      .mockResolvedValueOnce({ decision: "send", prefix: next, recipient: 0, intent: "request" })
      .mockResolvedValueOnce({ decision: "send", prefix: revision, recipient: 0, intent: "revision" });
    for (const prefix of [original, next]) {
      await type(prefix);
      await advance(400);
      await advance(1300);
      await render({ value: "" });
      await advance(600);
    }
    expect(steer.mock.calls.map(([r]) => r.mode)).toEqual(["steer", "queue"]);
    const id = steer.mock.calls[1][0].clientMessageId;
    await act(async () => hook.resolveQueuedMessage(action === "unrelated" ? "other" : id, action === "steer" ? "active" : null));
    await render({ targets: [{ ...team[0], backlog: action === "unrelated" }, team[1]] });
    await type(revision);
    await advance(400);
    expect(decide.mock.calls[2][0].recent).toBe(action === "unrelated" ? "Last recipient #0: " + next
      : "Last recipient #0 (active): " + (action === "remove" ? original : next));
    await advance(1300);
    expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: action === "unrelated" ? "queue" : "steer", targetAgentHandle: "sage", content: revision,
    }));
  });

  it.each(["active", "replacement"])("binds intent and context to the chosen agent when two are busy (%s)", async runId => {
    const targets = [team[0], { ...team[1], runId: "design" }];
    await render({ targets });
    await enable();
    const a = "could you reduce the length by half";
    const b = "what would another version cost";
    decide.mockResolvedValueOnce({ decision: "send", prefix: a, recipient: 0, intent: "revision" })
      .mockResolvedValueOnce({ decision: "send", prefix: b, recipient: 1, intent: "request" })
      .mockResolvedValue({ decision: "wait" });
    for (const prefix of [a, b]) {
      await type(prefix);
      await advance(400);
      await advance(1300);
      await render({ value: "" });
      await advance(600);
    }
    expect(steer.mock.calls.map(([r]) => [r.content, r.mode, r.targetAgentHandle, r.expectedRunId])).toEqual([
      [a, "steer", "sage", "active"], [b, "queue", "octo", "design"],
    ]);
    expect(decide.mock.calls[1][0]).toMatchObject({ recent: "Last recipient #0 (active): " + a, classifyIntent: true });
    await render({ targets: [{ ...team[0], runId }, targets[1]] });
    await type("@sage could you go even shorter");
    await advance(600);
    expect(decide).toHaveBeenCalledTimes(3);
    expect(decide.mock.calls[2][0].recent).toBe(runId === "active" ? a : undefined);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["normal", "then", "pause", "expiry", "scope", "explicit"] as const)(
    "keeps confirmed group topics across auto-clearing only within a live stream (%s)", async mode => {
      const body = "compare two pricing plans";
      const question = "how expensive would that be";
      await render({ targets: team });
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: body }).mockResolvedValue({ decision: "wait" });
      await enable();
      await type("@sage " + body);
      await advance(400);
      await advance(1250);
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "@sage " + body }));
      await render({ value: "" });
      await advance(600);
      if (mode === "pause") {
        await act(async () => hook.hold());
        await act(async () => hook.control.onToggleHold());
      }
      if (mode === "scope") {
        await render({ scope: "different-chat" });
        await enable();
      }
      if (mode === "expiry") await advance(300_001);
      await type((mode === "explicit" ? "@octo " : "") + question + (mode === "then" ? " then" : ""));
      await advance(900);
      expect(decide).toHaveBeenCalledTimes(2);
      const check = decide.mock.calls[1][0];
      expect(check.prefix).toBe(question);
      expect(check.recent).toBe(["normal", "then"].includes(mode) ? "Last recipient #0: " + body : undefined);
      expect(submit).not.toHaveBeenCalled();
      expect(steer).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["checking", "pending", "different run", "replacement", "backlog", "queued"] as const)(
    "keeps a group question when the previous confirmed answer finishes (%s)", async phase => {
      const question = "can you suggest a flavour?";
      const prefix = "but could you help me choose one?";
      const response = deferred<unknown>();
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: question, recipient: 1 }).mockReturnValueOnce(response.promise);
      submit.mockResolvedValueOnce({ runId: "mine" });
      await render({ targets: team });
      await enable();
      await type(question);
      await advance(300);
      await advance(1350);
      expect(submit).toHaveBeenCalledTimes(1);
      const active = { ...team[1], runId: phase === "different run" ? "other" : "mine", queued: phase === "queued" };
      await render({ value: "", targets: [team[0], active] });
      await advance(600);
      await type(prefix);
      await advance(400);
      expect(hook.control.phase).toBe("checking");
      const idle = { ...team[1], backlog: phase === "backlog" };
      if (phase !== "pending") await render({ targets: [team[0], idle] });
      await act(async () => response.resolve({ decision: "send", intent: "request", prefix, recipient: 1 }));
      if (phase === "pending") await render({ targets: team });
      if (phase === "replacement") await render({ targets: [team[0], { ...team[1], runId: "new" }] });
      await advance(1800);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(steer).not.toHaveBeenCalled();
      if (phase === "checking" || phase === "pending") {
        expect(submit).toHaveBeenCalledTimes(2);
        expect(submit).toHaveBeenLastCalledWith(prefix, "octo", expect.any(AbortSignal));
      } else {
        expect(hook.control.phase).toBe("held");
        expect(submit).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["request", "revision", "backlog", "replaced"])(
    "returns to an earlier agent whose acknowledged turn ended while routing (%s)", async mode => {
      const idleSage = { ...team[0], runId: null };
      await render({ targets: [idleSage, team[1]] });
      await enable();
      const database = "why are my postgres joins slow";
      const design = "which colour would suit a signup screen";
      const followUp = "how many rows would the result contain";
      const response = deferred<unknown>();
      decide.mockResolvedValueOnce({ decision: "send", prefix: database, recipient: 0, intent: "request" })
        .mockResolvedValueOnce({ decision: "send", prefix: design, recipient: 1, intent: "request" })
        .mockReturnValueOnce(response.promise);
      submit.mockResolvedValueOnce({ runId: "active" }).mockResolvedValueOnce({ runId: "design" });
      for (const prefix of [database, design]) {
        await type(prefix);
        await advance(400);
        await advance(1400);
        await render({ value: "", targets: team });
        await advance(550);
      }
      expect(submit).toHaveBeenCalledTimes(2);
      await type(followUp);
      await advance(400);
      expect(decide.mock.calls[2][0].recent).toContain("Active #0: " + database);
      await render({ targets: [{ ...idleSage, backlog: mode === "backlog", runId: mode === "replaced" ? "other" : null }, team[1]] });
      await act(async () => response.resolve({
        decision: "send", prefix: followUp, recipient: 0, intent: mode === "revision" ? "revision" : "request",
      }));
      await advance(1700);
      expect(steer).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledTimes(mode === "request" ? 3 : 2);
      if (mode === "request") expect(submit).toHaveBeenLastCalledWith(followUp, "sage", expect.anything());
      else expect(hook.control.phase).toBe("held");
    },
  );

  it.each(["checking", "pending", "wrong receipt", "unconfirmed", "replaced", "revision checking", "revision pending"] as const)(
    "keeps a group follow-up bound to the exact queued request as it starts (%s)", async phase => {
      const body = "would you cache the results";
      const prefix = "and how often would that need refreshing";
      const response = deferred<unknown>();
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: body, recipient: 0 }).mockReturnValueOnce(response.promise);
      await render({ targets: team });
      await enable();
      await type(body);
      await advance(400);
      await advance(1250);
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "queue", content: body }));
      const queuedId = steer.mock.calls[0][0].clientMessageId;
      await render({ value: "" });
      await advance(600);
      await type(prefix);
      await advance(450);
      expect(hook.control.phase).toBe("checking");
      const next = {
        ...team[0], runId: "next", acknowledgedTurn: phase !== "unconfirmed",
        clientMessageId: phase === "wrong receipt" ? "unrelated" : queuedId,
      };
      const pending = phase === "pending" || phase === "revision pending";
      const intent = phase === "revision checking" || phase === "revision pending" ? "revision" : "request";
      if (!pending) await render({ targets: [next, team[1]] });
      await act(async () => response.resolve({ decision: "send", intent, prefix, recipient: 0 }));
      if (pending) await render({ targets: [next, team[1]] });
      if (phase === "replaced") await render({ targets: [team[0], team[1]] });
      await advance(1800);
      expect(submit).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledTimes(2);
      if (phase === "checking" || phase === "pending") {
        expect(steer).toHaveBeenCalledTimes(2);
        expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({
          content: prefix, mode: "queue", expectedRunId: "next", targetAgentHandle: "sage",
        }));
      } else {
        expect(hook.control.phase).toBe("held");
        expect(steer).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("starts a single specialist check on then and waits for a separate instruction", async () => {
    const prefix = "why are my joins so sloow";
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix, recipient: 0 });
    await render({ targets: team });
    await enable();
    await type(prefix + " then");
    await advance(800);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prefix, suffix: "", defaultCandidate: 1, wholeRequest: true,
    }));
    expect(steer).not.toHaveBeenCalled();
    await type(prefix + " then how many");
    await advance(100);
    expect(steer).not.toHaveBeenCalled();
    await type(prefix + " then how many colours would look nice");
    await advance(100);
    await advance(450);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetAgentHandle: "sage", content: prefix,
    }));
  });

  it.each(["edit", "cancel", "blur", "roster", "busy", "unavailable", "late turn"])(
    "keeps a model-routed draft local after %s", async change => {
      const prefix = "why is my join so slow";
      const response = deferred<unknown>();
      decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
      await render({ targets: team });
      await enable();
      await type(prefix);
      await advance(450);
      expect(hook.control.phase).toBe("checking");
      if (change === "edit") await type(prefix + " without");
      if (change === "cancel") await type(prefix + " actually wait");
      if (change === "blur") await act(async () => hook.hold());
      if (change === "roster") await render({ targets: [...team].reverse() });
      if (change === "busy") await render({ targets: [{ ...team[0], runId: "other" }, team[1]] });
      if (change === "unavailable") await render({ targets: [{ ...team[0], disabledReason: "Review first." }, team[1]] });
      await act(async () => response.resolve({ decision: "send", intent: "request", prefix, recipient: 0 }));
      if (change === "late turn") {
        expect(hook.control.phase).toBe("pending");
        await render({ targets: [{ ...team[0], runId: "other" }, team[1]] });
        expect(hook.control.phase).toBe("held");
      }
      await advance(3000);
      expect(submit).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    },
  );

  it("asks for names only after an ambiguous decision and accepts an explicit override", async () => {
    const prefix = "can anybody here check my plan";
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockResolvedValueOnce({ decision: "send", intent: "request", prefix });
    await render({ targets: team });
    await enable();
    await type(prefix);
    await advance(450);
    await advance(1300);
    expect(hook.control.message).toBeNull();
    await act(async () => response.resolve({ decision: "clarify" }));
    expect(hook.control.message).toContain("@sage or @octo");
    expect(steer).not.toHaveBeenCalled();
    await type("@octo " + prefix);
    await advance(450);
    expect(hook.control.message).toBeNull();
    expect(decide.mock.calls[1][0].candidates).toBeUndefined();
    await advance(1200);
    expect(submit).toHaveBeenCalledExactlyOnceWith("@octo " + prefix, "octo", expect.any(AbortSignal));
  });

  it("uses the time Luna spends deciding as part of the quiet window", async () => {
    const reply = deferred<unknown>();
    const prefix = "name a seaside cafe";
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(prefix);
    await advance(350);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, suffix: "" }));
    await advance(750);
    await act(async () => reply.resolve({ decision: "send", intent: "request", prefix }));
    expect(hook.control.phase).toBe("pending");
    await advance(449);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
  });

  it("keeps a visible cancellation window even for a slow response", async () => {
    const reply = deferred<unknown>();
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(2200);
    await act(async () => reply.resolve({ decision: "send", intent: "request", prefix: first }));
    await advance(399);
    expect(hook.control.phase).toBe("pending");
    await act(async () => hook.hold());
    await advance(1000);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for late qualifiers even on instant approvals (resumed %s)", async resumed => {
    const prefix = "give me a quick recipe for soup";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix }).mockResolvedValue({ decision: "wait" });
    await enable();
    if (resumed) {
      await act(async () => hook.hold());
      await advance(3000);
    }
    await type(prefix);
    if (resumed) await act(async () => hook.control.onToggleHold());
    await advance(350);
    expect(hook.control.phase).toBe("pending");
    await advance(1000);
    await type(prefix + " ");
    await advance(150);
    await type(prefix + " without milk or nuts");
    await advance(1500);
    expect(submit).not.toHaveBeenCalled();
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: prefix + " without milk or nuts" }));
  });

  it.each(["c", "give", "given", "cancel that"])("does not commit on an ambiguous next word (%s)", async word => {
    const reply = deferred<unknown>();
    decide.mockReturnValueOnce(reply.promise).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(first + " then ");
    await advance(1);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: first, suffix: " then " }));
    await type(first + " then " + word);
    await act(async () => reply.resolve({ decision: "send", intent: "request", prefix: first }));
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses an early approval exactly once after the next verb is confirmed", async () => {
    const prefix = "give me three colors";
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix });
    await enable();
    await type(prefix + " then");
    await advance(50);
    await type(prefix + " then give");
    await advance(800);
    expect(hook.control.prefix).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    await type(prefix + " then give ");
    expect(hook.control.phase).toBe("pending");
    await advance(399);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
  });

  it("rechecks a deferred boundary as soon as the action is complete", async () => {
    const prefix = "give me three colors";
    decide.mockResolvedValueOnce({ decision: "wait" }).mockResolvedValue({ decision: "send", intent: "request", prefix });
    await enable();
    await type(prefix + " then ");
    await advance(650);
    await type(prefix + " then pick ");
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(2);
    await advance(400);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
  });

  it.each([false, true])("paces uninterrupted group checks without exhausting the pause reserve (predict %s)", async predict => {
    const starts: number[] = [];
    decide.mockImplementation(async () => {
      starts.push(Date.now());
      return { decision: "wait" };
    });
    await render({ targets: team, predict });
    await enable();
    let text = "explain how postgres ";
    for (let i = 0; i < 690; i++) {
      await type(text += i % 2 ? " " : "x");
      await advance(100);
    }
    expect(starts.length).toBeGreaterThan(20);
    for (const [i, start] of starts.entries()) {
      if (i) expect(start - starts[i - 1]).toBeLessThan(5000);
      if (i >= 20) expect(start - starts[i - 20]).toBeGreaterThanOrEqual(60_000);
    }
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("budgets frequent pauses across a rolling minute and resumes automatically", async () => {
    decide.mockResolvedValue({ decision: "wait" });
    await enable();
    for (let i = 0; i < 35; i++) {
      await type("show option " + i);
      await advance(1000);
    }
    expect(decide).toHaveBeenCalledTimes(30);
    await advance(26000);
    expect(decide).toHaveBeenCalledTimes(31);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: "show option 34" }));
  });

  it("queues a separate question behind an identified run before it starts", async () => {
    await render({ targets: [{ ...team[0], queued: true }, team[1]] });
    const prefix = "does it allow nulls";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix, recipient: 0 });
    await enable();
    await type(prefix);
    await advance(400);
    expect(hook.control).toMatchObject({ phase: "pending", prefix, recipient: "sage" });
    await advance(1100);
    expect(steer).not.toHaveBeenCalled();
    await advance(60);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: "queue", expectedRunId: "active", content: prefix, targetAgentHandle: "sage",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(prefix);
    expect(submit).not.toHaveBeenCalled();
  });

  it("checks while a known run is queued and only steers once that run starts", async () => {
    await render({ targets: [{ handle: "octo", runId: "run", queued: true }] });
    await enable();
    await type(first);
    await advance(350);
    await advance(2000);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    // The preview has already been visible while the run was queued.
    await advance(10);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedRunId: "run" }));
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["another", null])("does not redirect a queued preview to %s", async runId => {
    await render({ targets: [{ handle: "octo", runId: "run", queued: true }] });
    await enable();
    await type(first);
    await advance(350);
    await render({ targets: [{ handle: "octo", runId }] });
    await advance(2000);
    expect(hook.control.phase).toBe("held");
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps a stable decision through more typing and consumes only after acknowledgment", async () => {
    const decision = deferred<unknown>();
    const delivery = deferred<boolean>();
    decide.mockReturnValueOnce(decision.promise);
    submit.mockReturnValueOnce(delivery.promise);
    await enable();
    await type(first);
    await advance(420);
    await type(first + " Also check");
    await act(async () => decision.resolve({ decision: "send", intent: "request", prefix: first }));
    await advance(900);
    await type(first + " Also check the API");
    await advance(600);
    expect(submit).toHaveBeenCalledWith(first, "octo", expect.any(AbortSignal));
    expect(hook.beforeManualSubmit()).toBe(false);
    expect(consumePrefix).not.toHaveBeenCalled();
    await type(first + " Also check the API route.");
    await act(async () => delivery.resolve(true));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    expect(hook.control.phase).toBe("sent");
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("leaves the model free for the first clear boundary in a fast stream", async () => {
    const prefix = "write a short title for a travel blog";
    decide.mockResolvedValue({ decision: "wait" });
    await enable();
    for (let i = 1; i <= prefix.length; i++) {
      await type(prefix.slice(0, i));
      await advance(70);
    }
    expect(decide).not.toHaveBeenCalled();
    await type(prefix + " then");
    await advance(1);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, suffix: " then" }));
    expect(submit).not.toHaveBeenCalled();
  });

  it("reserves checks for the next boundary during a stream of linked instructions", async () => {
    const next = "then write a caption for a picture of the tram";
    await enable();
    await type(first + " then write a ");
    await advance(10);
    await advance(450);
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    await render({ value: "then write a " });
    await advance(5);
    for (let i = "then write a ".length + 1; i <= next.length; i++) {
      await type(next.slice(0, i));
      await advance(155);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    await type(next + " then");
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: next, suffix: " then", recent: first });
  });

  it.each(["the next day", "that is blue", "then given", "then give", "then give me"])(
    "only uses a speculative connector after a delimited new action (%s)", async continuation => {
      const next = "then write a caption for a picture";
      const reply = deferred<unknown>();
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first }).mockReturnValueOnce(reply.promise)
        .mockResolvedValue({ decision: "wait" });
      await enable();
      await type(first + " then write a ");
      await advance(10);
      await advance(450);
      await render({ value: "then write a " });
      await advance(10);
      await type(next + " th");
      await advance(200);
      expect(decide.mock.calls[1][0]).toMatchObject({ prefix: next, suffix: " th", recent: first });
      await type(next + " " + continuation);
      await act(async () => reply.resolve({ decision: "send", intent: "request", prefix: next }));
      await advance(399);
      expect(submit).toHaveBeenCalledTimes(1);
      await advance(2000);
      if (continuation === "then give me") {
        expect(submit).toHaveBeenLastCalledWith(next, "octo", expect.any(AbortSignal));
        expect(decide).toHaveBeenCalledTimes(2);
      } else {
        expect(submit).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("does not mistake keydown plus input for fast typing", async () => {
    decide.mockResolvedValue({ decision: "wait" });
    await enable();
    for (let i = 0; i < 7; i++) {
      hook.onTyping();
      await advance(5);
      await type("show the results " + i);
      await advance(295);
    }
    expect(decide).not.toHaveBeenCalled();
    await advance(300);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("analyzes a nonstop stream and avoids rechecking an unchanged incomplete draft", async () => {
    decide.mockResolvedValue({ decision: "wait" });
    await enable();
    for (let i = 1; i < 10; i++) {
      await type("Please change the " + "x".repeat(i));
      await advance(300);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    await advance(5000);
    await advance(5000);
    expect(decide.mock.calls.length).toBeLessThanOrEqual(2);
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses the last word as lookahead while moving and checks it once when typing settles", async () => {
    decide.mockResolvedValue({ decision: "wait" });
    await enable();
    for (let i = 0; i <= 10; i++) {
      await type("show the " + "temperature".slice(0, i + 1));
      await advance(200);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toMatchObject({ prefix: "show the", suffix: " temperature" });
    await advance(2200);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: "show the temperature", suffix: "" });
    await advance(6000);
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it.each([" on mobile only", " if the screen is narrow", " without changing the icon", " in dark mode"])(
    "rechecks an unpunctuated thought when more detail arrives during inference (%s)", async tail => {
      const prefix = "make the title blue";
      const response = deferred<unknown>();
      decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
      await enable();
      await type(prefix);
      await advance(950);
      await type(prefix + tail);
      await act(async () => response.resolve({ decision: "send", intent: "request", prefix }));
      await advance(2600);
      expect(submit).not.toHaveBeenCalled();
      expect(decide.mock.calls[1][0].prefix).toEqual(prefix + tail);
    },
  );

  it.each([
    ["give me a one", " line", " description of paris"],
    ["suggest a button", " color", " for a bakery"],
    ["write a title", " and two", " subheadings"],
  ])("rejects a model cut inside a continuing phrase after %s", async (prefix, word, more) => {
    const reply = deferred<unknown>();
    decide.mockReturnValueOnce(reply.promise).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(prefix + word);
    await advance(400);
    await type(prefix + word + more);
    await act(async () => reply.resolve({ decision: "send", intent: "request", prefix }));
    expect(hook.control.prefix).toBeNull();
    await advance(2500);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("uses time spent typing during a slow check and retries only a newer draft once", async () => {
    const response = deferred<unknown>();
    const retry = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise).mockReturnValueOnce(retry.promise);
    await enable();
    await type("suggest three");
    await advance(950);
    await type("suggest three colors");
    await advance(3000);
    const unavailable = { decision: "unavailable", reason: "proxy_unavailable" };
    await act(async () => response.resolve(unavailable));
    await advance(10);
    expect(decide.mock.calls[1][0].prefix).toBe("suggest three colors");
    await type("suggest three colors for the header");
    await act(async () => retry.resolve(unavailable));
    await advance(5000);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(hook.control.phase).toBe("held");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["same", "short revision", "other", "expired", "paused", "unrelated"])(
    "gives the model recent context for any wording from the same recipient after a line clears (%s)", async mode => {
      const prefix = "describe paris";
      await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
      decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix }).mockResolvedValue({ decision: "wait" });
      await enable();
      await type("@octo " + prefix);
      await advance(350);
      await advance(1250);
      expect(submit).toHaveBeenCalledExactlyOnceWith("@octo " + prefix, "octo", expect.any(AbortSignal));
      await render({ value: "" });
      await advance(mode === "expired" ? 11000 : 1000);
      if (mode === "paused") {
        await act(async () => hook.hold());
        await act(async () => hook.control.onToggleHold());
      }
      const handle = mode === "other" ? "sage" : "octo";
      const next = mode === "unrelated" ? "name three cities" : mode === "short revision" ? "make it two words instead" : "no i meant tokyo";
      await type("@" + handle + " " + next);
      await advance(600);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide.mock.calls[1][0]).toMatchObject({
        prefix: next, recent: ["same", "short revision", "unrelated"].includes(mode) ? prefix : undefined,
      });
    },
  );

  it("does not describe a replacement turn with the last acknowledged request", async () => {
    await render({ targets: [{ handle: "octo", runId: "original" }] });
    await enable();
    await type(first);
    await advance(400);
    await advance(1300);
    expect(steer).toHaveBeenCalledOnce();
    await render({ value: "" });
    await advance(600);
    await render({ targets: [{ handle: "octo", runId: "replacement" }] });
    decide.mockResolvedValueOnce({ decision: "wait" });
    await type("could you go even shorter");
    await advance(600);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0].recent).toBeUndefined();
  });

  it("uses acknowledged context for the remainder of an uninterrupted stream", async () => {
    const prefix = "suggest three names";
    const remainder = "then choose your favorite";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix }).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(prefix + " " + remainder);
    await advance(950);
    await advance(800);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
    await render({ value: remainder });
    await advance(500);
    await advance(800);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: remainder, recent: prefix });
    await render({ value: "" });
    await type("show the tests");
    await advance(3000);
    expect(decide.mock.calls[2][0].recent).toBe(prefix);
  });

  it("rechecks after the current turn ends without steering a stale run", async () => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    await enable();
    await type(first);
    await advance(400);
    expect(hook.control.phase).toBe("pending");
    await render({ targets: [{ handle: "octo", runId: null }] });
    await advance(2200);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
    await advance(1500);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.any(AbortSignal));
  });

  it("lets a draft check finish when the agent goes idle instead of racing another check", async () => {
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    await enable();
    await type(first);
    await advance(400);
    await render({ targets: [{ handle: "octo", runId: null }] });
    await advance(3000);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0].signal.aborted).toBe(false);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: first }));
    expect(hook.control.phase).toBe("pending");
    await advance(1500);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.any(AbortSignal));
  });

  it("keeps a connector with the next word and waits to see what 'and' connects", async () => {
    const prefix = "choose a name";
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix });
    await enable();
    for (let i = 0; i <= 10; i++) {
      await type(prefix + " and description".slice(0, i + 1));
      await advance(200);
    }
    expect(decide.mock.calls[0][0]).toMatchObject({ prefix, suffix: " and descri" });
    await advance(1000);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["the", "then"])("checks if the next word was complete when the model saw '%s'", async word => {
    const response = deferred<unknown>();
    const prefix = "show the logs";
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(prefix + " " + word);
    await advance(950);
    await type(prefix + " then compare them");
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix }));
    await advance(800);
    expect(submit).toHaveBeenCalledTimes(word === "then" ? 1 : 0);
  });

  it.each(["edit", "disable", "switch", "manual", "IME", "qualifier", "blur", "permissions", "run ended"])(
    "cancels the pending send on %s", async reason => {
      await render({ targets: [{ handle: "octo", runId: "active" }] });
      await enable();
      await type(first);
      await advance(400);
      expect(hook.control.phase).toBe("pending");
      if (reason === "edit") await type("Make the button red.");
      if (reason === "disable") await enable();
      if (reason === "switch") await render({ scope: "other-chat" });
      if (reason === "manual") await act(async () => { expect(hook.beforeManualSubmit()).toBe(true); });
      if (reason === "IME") await act(async () => hook.onCompositionStart());
      if (reason === "qualifier") await type(first + " Except on mobile");
      if (reason === "blur") await act(async () => { window.dispatchEvent(new Event("blur")); });
      if (reason === "permissions") await render({ disabledReason: "Read-only" });
      if (reason === "run ended") await render({ targets: [{ handle: "octo", runId: null }] });
      await advance(1650);
      expect(submit).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
    },
  );

  it("checks a stable next thought during a slow steer, but waits for receipt and review", async () => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    const waiting = deferred<string>();
    const next = "then give me a headline";
    steer.mockReturnValueOnce(waiting.promise);
    decide.mockResolvedValueOnce({ decision: "send", intent: "revision", prefix: first }).mockResolvedValue({ decision: "send", intent: "request", prefix: next });
    await enable();
    await type(first);
    await advance(350);
    await advance(1300);
    await type(first + " " + next);
    await advance(900);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: next, suffix: "", classifyIntent: true });
    expect(decide.mock.calls[1][0].recent).toBeUndefined();
    await advance(1500);
    expect(hook.control).toMatchObject({ phase: "sending", prefix: first });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => waiting.resolve("accepted"));
    await render({ value: next });
    await advance(10);
    expect(hook.control).toMatchObject({ phase: "pending", prefix: next });
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    await advance(399);
    expect(steer).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[1][0]).toMatchObject({ content: next, expectedRunId: "run", mode: "queue" });
  });

  it.each(["hold", "uncertain", "qualifier", "edit", "switch", "run changed"])(
    "discards a speculative check on %s and never sends it independently", async reason => {
      await render({ targets: [{ handle: "octo", runId: "run" }] });
      const waiting = deferred<string>();
      steer.mockReturnValueOnce(waiting.promise);
      const next = "then write a slogan";
      decide.mockResolvedValueOnce({ decision: "send", intent: "revision", prefix: first })
        .mockResolvedValueOnce({ decision: "send", intent: "request", prefix: next }).mockResolvedValue({ decision: "wait" });
      await enable();
      await type(first);
      await advance(350);
      await advance(1300);
      await type(first + " " + next);
      await advance(1000);
      expect(decide).toHaveBeenCalledTimes(2);
      if (reason === "hold") await act(async () => hook.hold());
      if (reason === "switch") await render({ scope: "new" });
      if (reason === "run changed") await render({ targets: [{ handle: "octo", runId: "other" }] });
      const rest = reason === "qualifier" ? next + " without rhymes" : reason === "edit" ? "then write a title" : next;
      await type(first + " " + rest);
      await act(async () => waiting.resolve(reason === "uncertain" ? "unknown" : "accepted"));
      if (reason !== "uncertain") await render({ value: rest });
      else expect(consumePrefix).not.toHaveBeenCalled();
      await advance(15);
      await advance(2200);
      await advance(2000);
      expect(steer).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])("holds a correction if the turn is replaced, including during delivery (%s)", async delivering => {
    await render({ targets: [{ handle: "octo", runId: "old" }] });
    await enable();
    const waiting = deferred<string>();
    const correction = "no i meant a red button";
    if (delivering) {
      steer.mockReturnValueOnce(waiting.promise);
      await type(first);
      await advance(350);
      await advance(1300);
    }
    decide.mockResolvedValue({ decision: "send", intent: "revision", prefix: correction });
    await type(delivering ? first + " " + correction : correction);
    await render({ targets: [{ handle: "octo", runId: null }] });
    await render({ targets: [{ handle: "octo", runId: "new" }] });
    if (delivering) {
      await act(async () => waiting.resolve("accepted"));
      await render({ value: correction });
      expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    }
    await advance(2500);
    await advance(2500);
    expect(hook.control.phase).toBe("held");
    expect(steer).toHaveBeenCalledTimes(delivering ? 1 : 0);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["mine", "other"])("checks the receipt before continuing a draft on the next turn (%s)", async runId => {
    await render({ targets: [{ handle: "octo", runId: "old" }] });
    await enable();
    await type("Make the button");
    await render({ targets: [{ handle: "octo", runId: null }] });
    const rest = "then give me a headline";
    submit.mockResolvedValueOnce({ runId: "mine" });
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: first }).mockResolvedValue({ decision: "send", intent: "request", prefix: rest });
    await type(first + " " + rest);
    await advance(5);
    await advance(450);
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.any(AbortSignal));
    await render({ value: rest });
    await advance(5);
    await advance(500);
    await render({ targets: [{ handle: "octo", runId }] });
    await advance(2000);
    if (runId === "mine") {
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedRunId: "mine", content: rest }));
    } else {
      expect(hook.control.phase).toBe("held");
      expect(steer).not.toHaveBeenCalled();
    }
  });

  it("reconciles immediately with the same ID after a long pending response", async () => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    const waiting = deferred<string>();
    steer.mockReturnValueOnce(waiting.promise);
    await enable();
    await type(first);
    await advance(350);
    await advance(1500);
    await advance(2500);
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => waiting.resolve("pending"));
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[0][0]).toEqual(steer.mock.calls[1][0]);
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
  });

  it("steers the exact current run and reconciles with the same client message ID", async () => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    steer.mockResolvedValueOnce("pending");
    await enable();
    await type(first);
    await advance(450);
    await advance(1450);
    expect(consumePrefix).not.toHaveBeenCalled();
    await advance(650);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[0][0]).toMatchObject({
      conversationId: "chat", expectedRunId: "run", targetAgentHandle: "octo", content: first, clientMessageId: expect.any(String),
    });
    expect(steer.mock.calls[1][0]).toEqual(steer.mock.calls[0][0]);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
  });

  it.each(["unknown", "unavailable"])("holds a draft on %s steering without resubmitting", async status => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    steer.mockResolvedValue(status);
    await enable();
    await type(first);
    await advance(450);
    await advance(1500);
    await advance(8000);
    expect(hook.control.phase).toBe("held");
    expect(steer).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each([
    ["could you reduce the length by half", "revision", "steer", false],
    ["could you reduce the length by half", "request", "queue", false],
    ["¿Podrías acortarlo a la mitad?", "revision", "steer", false],
    ["Make it blue.", "request", "queue", false],
    ["Write a four word headline for Rome.", "request", "queue", false],
    ["Do the same for pure white.", "request", "queue", false],
    ["Make it two words.", "revision", "queue", true],
  ] as const)("uses the model intent for '%s' (%s → %s)", async (prefix, intent, mode, backlog) => {
    await render({ targets: [{ handle: "octo", runId: "run", backlog }] });
    decide.mockResolvedValueOnce({ decision: "send", intent, prefix });
    await enable();
    await type(prefix);
    await advance(400);
    await advance(1500);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, classifyIntent: true }));
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode, content: prefix, expectedRunId: "run", targetAgentHandle: "octo",
    }));
    expect(submit).not.toHaveBeenCalled();
  });

  it("holds the draft if a controller replies without an intent", async () => {
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    decide.mockResolvedValueOnce({ decision: "send", prefix: first });
    await enable();
    await type(first);
    await advance(400);
    await advance(3000);
    expect(hook.control.phase).toBe("held");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("does not consume failed sends or overwrite an edited draft after acceptance", async () => {
    submit.mockResolvedValueOnce(false);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    expect(hook.control.phase).toBe("held");
    expect(consumePrefix).not.toHaveBeenCalled();
    await act(async () => hook.control.onToggleHold());
    consumePrefix.mockReturnValue(false);
    await advance(1300);
    await advance(1500);
    expect(hook.control.message).toContain("Draft changed");
    await advance(10000);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("aborts outdated checks and ignores out-of-order decisions", async () => {
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(first);
    await advance(450);
    await type("Make it small.");
    expect(decide.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => response.resolve({ decision: "send", intent: "request", prefix: first }));
    await advance(1500);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([null, "replacement"])("invalidates pending dispatch when a bound chat becomes %s", async controllerId => {
    const delayed = deferred<boolean>();
    submit.mockReturnValueOnce(delayed.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    expect(hook.sending).toBe(true);
    await render({ controllerId });
    expect(submit.mock.calls[0][2].aborted).toBe(true);
    expect(hook.control.enabled).toBe(false);
    await act(async () => delayed.resolve(true));
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("preserves the first delivery when a local chat gets its controller ID", async () => {
    await render({ controllerId: null });
    const delayed = deferred<boolean>();
    submit.mockReturnValueOnce(delayed.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    await render({ controllerId: "new" });
    expect(submit.mock.calls[0][2].aborted).toBe(false);
    await act(async () => delayed.resolve(true));
    expect(hook.control.enabled).toBe(true);
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
  });

  it("releases a stalled manual-send lock without consuming text on a late success", async () => {
    const stalled = deferred<boolean>();
    submit.mockReturnValueOnce(stalled.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    expect(hook.sending).toBe(true);
    await advance(15000);
    expect(submit.mock.calls[0][2].aborted).toBe(true);
    expect(hook.sending).toBe(false);
    expect(hook.control.message).toContain("unconfirmed");
    await act(async () => stalled.resolve(true));
    expect(consumePrefix).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("pauses pasted text even when the previous instruction is already sending", async () => {
    const pending = deferred<boolean>();
    submit.mockReturnValueOnce(pending.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    await act(async () => hook.hold());
    await render({ value: first + " Pasted words" });
    await act(async () => pending.resolve(true));
    expect(hook.control.phase).toBe("held");
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
  });

  it("won't resubmit a manual message with new keystrokes while its preflight resolves", async () => {
    await enable();
    await type(first);
    await act(async () => { expect(hook.beforeManualSubmit()).toBe(true); });
    await type(first + " More words.");
    await advance(5000);
    expect(decide).not.toHaveBeenCalled();
    await render({ value: "" });
    expect(hook.control.phase).toBe("idle");
  });

  it("pauses on a cancellation before delivery and will not arm the cancelled draft", async () => {
    await enable();
    await type(first);
    await advance(400);
    await type(first + " actua");
    expect(hook.control.phase).toBe("idle");
    await type(first + " actually wait");
    expect(hook.control.phase).toBe("held");
    await act(async () => hook.control.onToggleHold());
    await advance(5000);
    expect(hook.control.phase).toBe("held");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    await type("make it red instead");
    await act(async () => hook.control.onToggleHold());
    await advance(1000);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: "make it red instead" }));
  });

  it("never previews the first version if a correction arrived during the check", async () => {
    const reply = deferred<unknown>();
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(first);
    await advance(400);
    await type(first + " no i");
    await act(async () => reply.resolve({ decision: "send", intent: "request", prefix: first }));
    expect(hook.control.phase).toBe("idle");
    const corrected = first + " no i meant green";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: corrected });
    await type(corrected);
    await advance(2600);
    await advance(1500);
    expect(submit).toHaveBeenCalledExactlyOnceWith(corrected, "octo", expect.any(AbortSignal));
  });

  it("pauses after delivery without swallowing a late cancellation or implying recall", async () => {
    const delivery = deferred<boolean>();
    submit.mockReturnValueOnce(delivery.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(1500);
    await type(first + " actually wait");
    await act(async () => delivery.resolve(true));
    await render({ value: "actually wait" });
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first);
    expect(hook.control.phase).toBe("held");
    expect(hook.control.message).toMatch(/Earlier messages were sent/);
    expect(hook.control.resumeBlocked).toBe(true);
    await type("start again");
    expect(hook.control.phase).toBe("held");
    expect(hook.control.resumeBlocked).toBe(false);
    expect(hook.control.message).toBeFalsy();
    expect(hook.control.onCorrectLast).toBeUndefined();
    await advance(5000);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("starts a correction only in an empty composer after a confirmed delivery in this chat", async () => {
    const insert = vi.fn();
    Object.assign(options.editor.current!, { acceptGhostSuggestion: insert });
    await enable();
    expect(hook.control.onCorrectLast).toBeUndefined();
    await type(first);
    await advance(400);
    await advance(1500);
    await render({ value: "" });
    const correct = hook.control.onCorrectLast;
    expect(correct).toBeDefined();
    await act(async () => correct?.());
    expect(insert).toHaveBeenCalledExactlyOnceWith("No, I meant ");
    await type("No, I meant ");
    await advance(3000);
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => correct?.());
    expect(insert).toHaveBeenCalledTimes(1);
    await render({ scope: "other", value: "" });
    await enable();
    expect(hook.control.onCorrectLast).toBeUndefined();
  });

  it("routes a stream to distinct specialists without exposing the other request or prior context", async () => {
    await render({ targets: [
      { handle: "octo", description: "UI designer for mobile apps.", runId: "active" },
      { handle: "sage", description: "Database engineer.", runId: null },
    ] });
    await enable();
    const ui = "suggest a button color for a bakery";
    const sql = "write a SQL query to count books";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: ui }).mockResolvedValueOnce({ decision: "send", intent: "request", prefix: sql });
    await type(ui + " then " + sql);
    await advance(50);
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "octo" });
    expect(decide.mock.calls[0][0]).toMatchObject({ prefix: ui, suffix: "", recent: undefined });
    await advance(450);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: ui, targetAgentHandle: "octo" }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(ui + " then ");
    await render({ value: sql });
    await advance(1);
    await advance(650);
    expect(hook.control).toMatchObject({ phase: "pending", recipient: "sage" });
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: sql, suffix: "", recent: undefined });
    await advance(1100);
    expect(submit).toHaveBeenCalledExactlyOnceWith(sql, "sage", expect.any(AbortSignal));
  });

  it("does not borrow a specialist from beyond the approved prefix", async () => {
    await render({ targets: [
      { handle: "octo", displayName: "UI designer", runId: "active" },
      { handle: "sage", displayName: "Database engineer", runId: null },
    ] });
    await enable();
    const text = "suggest a color and button";
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix: "suggest a color" });
    await type(text);
    await advance(450);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ prefix: text }));
    await advance(2000);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["send", "wait"] as const)("discards an unusable speculative group result (%s)", async decision => {
    const short = "give me a four word headline for a trvael blog aobut rome";
    const full = short + " use rome";
    const first = "@octo " + full;
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    decide.mockResolvedValueOnce(decision === "send" ? { decision, intent: "request", prefix: short } : { decision }).mockResolvedValue({ decision: "send", intent: "request", prefix: full });
    await enable();
    await type(first + " then");
    await advance(750);
    await type(first + " then @sage plese count teh unique ids");
    await advance(10);
    await advance(705);
    expect(decide).toHaveBeenCalledTimes(2);
    for (const [request] of decide.mock.calls) {
      expect(request).toMatchObject({ prefix: full, suffix: "", recent: undefined, wholeRequest: true });
    }
    await advance(450);
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.any(AbortSignal));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith(first + " then ");
  });

  it("overlaps a group check with the next mention but never sends on a partial address", async () => {
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    await enable();
    await type("@octo " + first + " then");
    await advance(200);
    await type("@octo " + first + " then @sa");
    await advance(1700);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: first, suffix: "" }));
    expect(submit).not.toHaveBeenCalled();
    await type("@octo " + first + " then @sage write SQL");
    await advance(100);
    expect(hook.control.phase).toBe("pending");
    await advance(400);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith("@octo " + first, "octo", expect.any(AbortSignal));
  });

  it.each([false, true])("keeps an unsent revision with its source (group=%s)", async group => {
    const prefix = "write a three word trvael title about oslo include oslo";
    const text = prefix + " then make it two words wiht oslo still in teh title";
    const address = group ? "@octo " : "";
    if (group) await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    const slow = deferred<unknown>();
    decide.mockReturnValueOnce(slow.promise).mockResolvedValue({ decision: "send", intent: "request", prefix: text });
    await enable();
    await type(address + prefix + " then");
    await advance(100);
    await type(address + text);
    await act(async () => slow.resolve({ decision: "send", intent: "request", prefix }));
    await advance(550);
    await advance(810);
    expect(submit).not.toHaveBeenCalled();
    await advance(1600);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: text, suffix: "" }));
    expect(submit).toHaveBeenCalledExactlyOnceWith(address + text, "octo", expect.any(AbortSignal));
  });

  it.each(["checking", "pending"])("never retargets a single-agent revision to an acknowledged replacement while %s", async phase => {
    const response = deferred<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await render({ targets: [{ handle: "octo", runId: "original" }] });
    await enable();
    await type(first);
    await advance(400);
    const approve = () => act(async () => response.resolve({ decision: "send", intent: "revision", prefix: first }));
    if (phase === "pending") await approve();
    expect(hook.control.phase).toBe(phase);
    await render({ targets: [{ handle: "octo", runId: "next", acknowledgedTurn: true }] });
    if (phase === "checking") await approve();
    await advance(2200);
    expect(hook.control.phase).toBe("held");
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it.each([false, true])("only continues on a queued job with its receipt (acknowledged=%s)", async acknowledgedTurn => {
    const rest = "then tell me teh capital of sweden one word only";
    await render({ targets: [{ handle: "octo", runId: "old" }] });
    await enable();
    await type("then tell me");
    await render({ targets: [{ handle: "octo", runId: "new", acknowledgedTurn }] });
    decide.mockResolvedValue({ decision: "send", intent: "request", prefix: rest });
    await type(rest);
    await advance(500);
    await advance(1600);
    if (acknowledgedTurn) {
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mode: "queue", expectedRunId: "new", content: rest,
      }));
    } else {
      expect(hook.control.phase).toBe("held");
      expect(steer).not.toHaveBeenCalled();
    }
  });

  it("holds Enter when a sticky recipient differs from the only enabled agent", async () => {
    await enable();
    await type(first);
    await act(async () => { expect(hook.beforeManualSubmit(true, ["sage"])).toBe(false); });
    await advance(2000);
    expect(hook.control.phase).toBe("held");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([" then ", " and "])("delivers named requests separated by '%s' without exposing the next draft", async separator => {
    await render({ targets: [{ handle: "octo", runId: "active" }, { handle: "sage", runId: null }] });
    await enable();
    await type("suggest a brand name");
    await advance(2000);
    expect(hook.control.message).toContain("@octo or @sage");
    expect(decide).not.toHaveBeenCalled();
    const a = "name two colors";
    const b = "suggest a greeting";
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix: a }).mockResolvedValueOnce({ decision: "send", intent: "request", prefix: b });
    await type("@octo " + a + separator + "@sage " + b);
    await advance(950);
    expect(decide.mock.calls[0][0]).toMatchObject({ prefix: a, suffix: "" });
    expect(hook.control.prefix).toBe("@octo " + a);
    await advance(800);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: "@octo " + a, targetAgentHandle: "octo", expectedRunId: "active",
    }));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith("@octo " + a + separator);
    await render({ value: "@sage " + b });
    await advance(500);
    await advance(1500);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: b, suffix: "", recent: undefined });
    await advance(1500);
    expect(submit).toHaveBeenCalledExactlyOnceWith("@sage " + b, "sage", expect.any(AbortSignal));
  });

  it("follows the last acknowledged recipient across turns and refuses unrelated or ambiguous routing", async () => {
    await render({ targets: [{ handle: "octo", runId: "first" }, { handle: "sage", runId: "second" }] });
    await enable();
    await type("@sage " + first);
    await advance(400);
    await advance(1500);
    await render({ value: "" });
    await advance(500);
    for (const ambiguous of ["list ten cities", "@missing " + first, "@sage @octo " + first]) {
      await type(ambiguous);
      await advance(3000);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    const correction = "no i meant a red button";
    decide.mockResolvedValueOnce({ decision: "send", intent: "revision", prefix: correction });
    await type(correction);
    await advance(950);
    await advance(1500);
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({
      content: correction, targetAgentHandle: "sage", expectedRunId: "second",
    }));
    expect(submit).not.toHaveBeenCalled();
  });

  it("invalidates the preview when a different agent is named", async () => {
    await render({ targets: [{ handle: "octo", runId: "first" }, { handle: "sage", runId: "second" }] });
    await enable();
    await type("@sage " + first);
    await advance(400);
    expect(hook.control.phase).toBe("pending");
    await type("@octo " + first);
    await advance(1500);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    "review the token", "@octo review the token then @sage write SQL", "two\nlines",
    "@octo explain the logo, sage can you review SQL",
    "@octo explain the logo then actually sage can you review SQL",
  ])("holds manual or ambiguous group drafts on Enter (%s)", async value => {
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    await enable();
    await type(value);
    await advance(2500);
    expect(decide).not.toHaveBeenCalled();
    await act(async () => { expect(hook.beforeManualSubmit()).toBe(false); });
    expect(hook.control.phase).toBe("held");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["checking", "pending", "paused"])(
    "hands Enter to the single-recipient router once while Auto is %s", async phase => {
      const idleTeam = [{ ...team[0], runId: null }, team[1]];
      const approval = deferred<unknown>();
      decide.mockReturnValueOnce(approval.promise);
      await render({ targets: idleTeam });
      await enable();
      await type("Hello?");
      await advance(200);
      const send = { decision: "send", recipient: 1, prefix: "Hello?", intent: "request" };
      if (phase === "pending") await act(async () => approval.resolve(send));
      if (phase === "paused") await act(async () => hook.hold());
      await act(async () => {
        expect(hook.beforeManualSubmit(true, phase === "paused" ? ["sage"] : ["octo", "sage"])).toBe("routeOne");
      });
      expect(hook.control.message).toBeFalsy();
      await act(async () => approval.resolve(send));
      await advance(2000);
      expect(submit).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(consumePrefix).not.toHaveBeenCalled();
      await render({ value: "" });
      expect(hook.control).toMatchObject({ enabled: true, phase: "idle" });
      decide.mockResolvedValueOnce({ ...send, prefix: "how are you?" });
      await type("how are you?");
      await advance(300);
      await advance(1500);
      expect(submit).toHaveBeenCalledExactlyOnceWith("how are you?", "octo", expect.anything());
    });

  it.each(["@unknown hello", "@octo hello then @sage help", "review the token"])(
    "cannot delegate an ambiguous or private draft to the manual router (%s)", async value => {
      await render({ targets: team });
      await enable();
      await type(value);
      await act(async () => { expect(hook.beforeManualSubmit(true, ["sage", "octo"])).toBe(false); });
      expect(hook.control.phase).toBe("held");
      expect(consumePrefix).not.toHaveBeenCalled();
    });

  it("does not hand a stale recipient to the manual router", async () => {
    await render({ targets: team });
    await enable();
    await type("Hello?");
    await act(async () => { expect(hook.beforeManualSubmit(true, ["removed"])).toBe(false); });
    expect(hook.control.phase).toBe("held");
    expect(submit).not.toHaveBeenCalled();
  });

  it("blocks manual broadcast and switching the mode off during delivery", async () => {
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    await enable();
    await type("make it blue");
    await act(async () => { expect(hook.beforeManualSubmit()).toBe(false); });
    expect(hook.control.message).toMatch(/one @agent/);
    const delivery = deferred<boolean>();
    submit.mockReturnValueOnce(delivery.promise);
    await type("@octo " + first);
    await act(async () => hook.control.onToggleHold());
    await advance(400);
    await advance(1500);
    expect(hook.sending).toBe(true);
    await act(async () => hook.control.onToggle());
    expect(hook.control.enabled).toBe(true);
    await act(async () => delivery.resolve(true));
    expect(consumePrefix).toHaveBeenCalledExactlyOnceWith("@octo " + first);
  });

  it.each([1, 25])("checks only the adjacent action even with %i more thoughts in the buffer", async count => {
    const prefix = "suggest three colors";
    const tail = " then choose one" + " then give me a title".repeat(count);
    decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix });
    await enable();
    await type(prefix + tail);
    await advance(1000);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ prefix, suffix: " then choose one" }));
    await advance(800);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
  });

  it.each(["wait", "turn ended"])("rechecks a backlog with the additional words just once on %s", async reason => {
    await render({ targets: [{ handle: "octo", runId: "ending" }] });
    const prefix = "then choose one for the sign";
    const next = " then give me a short slogan";
    const last = " then suggest a pastry to serve with tea";
    decide.mockResolvedValueOnce(reason === "wait" ? { decision: "wait" } : { decision: "send", intent: "request", prefix })
      .mockResolvedValue({ decision: "wait" });
    await enable();
    await type(prefix + next + last);
    await advance(10);
    if (reason === "turn ended") {
      expect(hook.control.phase).toBe("pending");
      await render({ targets: [{ handle: "octo", runId: null }] });
    }
    await advance(800);
    await advance(8000);
    expect(decide.mock.calls.map(([request]) => request.suffix)).toEqual([next, next + last]);
    expect(submit).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("keeps a later correction attached to its own request while a backlog drains", async () => {
    const a = "then compare two ways to get to the waterfront";
    const b = "then give me a name for the chapter about music";
    const c = "then pick a museum for saturday no i meant sunday";
    for (const prefix of [a, b, c]) decide.mockResolvedValueOnce({ decision: "send", intent: "request", prefix });
    await enable();
    await type([a, b, c].join(" "));
    await advance(10);
    await advance(450);
    expect(submit).toHaveBeenCalledExactlyOnceWith(a, "octo", expect.any(AbortSignal));
    await render({ value: b + " " + c });
    await advance(5);
    await advance(300);
    await advance(500);
    expect(submit).toHaveBeenLastCalledWith(b, "octo", expect.any(AbortSignal));
    await render({ value: c });
    await advance(10);
    await advance(900);
    expect(decide.mock.calls[2][0]).toMatchObject({ prefix: c, recent: b });
    await advance(1500);
    expect(submit.mock.calls.map(args => args[0])).toEqual([a, b, c]);
  });

  it.each(["no i meant the first one", "no i meant", "actually wait", "actually cancel that"])(
    "a later ambiguous change of mind blocks earlier automatic sends (%s)", async ending => {
      const prefix = "then describe a route";
      decide.mockResolvedValue({ decision: "send", intent: "request", prefix });
      await enable();
      await type(prefix + " then pick a museum for saturday " + ending);
      await advance(2500);
      await advance(2500);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it("offers a stop only for the last acknowledged agent and requires an explicit click", async () => {
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    await render({ targets: [
      { handle: "octo", runId: "old", stop: firstStop },
      { handle: "sage", runId: "run", stop: secondStop },
    ] });
    await enable();
    await type("@sage " + first);
    await advance(400);
    await advance(1500);
    await render({ value: "" });
    await advance(500);
    await type("actually wait");
    expect(hook.control.stop?.handle).toBe("sage");
    expect(secondStop).not.toHaveBeenCalled();
    vi.mocked(options.editor.current!.focus).mockClear();
    hook.control.stop?.onStop();
    expect(options.editor.current!.focus).toHaveBeenCalledTimes(1);
    expect(secondStop).toHaveBeenCalledTimes(1);
    expect(firstStop).not.toHaveBeenCalled();
    await render({ targets: [{ handle: "octo", runId: "old", stop: firstStop }, { handle: "sage", runId: null }] });
    expect(hook.control.stop).toBeUndefined();
  });

  it("waits locally for an unfinished qualifier before spending a check", async () => {
    await enable();
    await type("then compare it with");
    await advance(5000);
    expect(decide).not.toHaveBeenCalled();
    await type("then compare it with the original");
    await advance(1000);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("does not send commands, mentions, opaque data, high-impact actions or multiline drafts to the model", async () => {
    await enable();
    for (const text of ["/terminal ls", "Ask @octo", "api_key=example", "Delete this file.", "Line one\nline two"]) {
      await type(text);
      await advance(4500);
    }
    expect(decide).not.toHaveBeenCalled();
  });
});
