/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    decide.mockReset().mockResolvedValue({ decision: "send", prefix: first });
    steer.mockReset().mockResolvedValue("accepted");
    consumePrefix.mockReset().mockReturnValue(true);
    submit.mockReset().mockResolvedValue(true);
    await render({
      scope: "account-one:project:chat:octo", projectId: "project", controllerId: "chat", credentialId: "personal",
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

  it("submits the exact typed words after a slow draft check and the usual review time", async () => {
    const raw = "write a trvael guide";
    const response = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(raw + " then suggest a name");
    await advance(5);
    expect(hook.control).toMatchObject({ phase: "checking", prefix: null });
    await advance(1200);
    expect(submit).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0].signal.aborted).toBe(false);
    await act(async () => response.resolve({ decision: "send", prefix: raw }));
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
    const receipt = Promise.withResolvers<string>();
    await render({ targets: [{ handle: "octo", runId: "one" }] });
    steer.mockReturnValueOnce(receipt.promise);
    decide.mockResolvedValueOnce({ decision: "send", prefix: raw }).mockResolvedValue({ decision: "wait" });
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
    decide.mockResolvedValueOnce({ decision: "send", prefix: raw });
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
    decide.mockResolvedValueOnce({ decision: "send", prefix: raw }).mockResolvedValue({ decision: "wait" });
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

  it("does not infer a specialist from a misspelled keyword", async () => {
    await render({ targets: [
      { handle: "octo", description: "UI designer", runId: null }, { handle: "sage", description: "Database engineer", runId: null },
    ] });
    await enable();
    await type("suggest a buton color");
    await advance(3500);
    expect(decide).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses the time Luna spends deciding as part of the quiet window", async () => {
    const reply = Promise.withResolvers<unknown>();
    const prefix = "name a seaside cafe";
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(prefix);
    await advance(350);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix, suffix: "" }));
    await advance(750);
    await act(async () => reply.resolve({ decision: "send", prefix }));
    expect(hook.control.phase).toBe("pending");
    await advance(449);
    expect(submit).not.toHaveBeenCalled();
    await advance(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
  });

  it("keeps a visible cancellation window even for a slow response", async () => {
    const reply = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(first);
    await advance(400);
    await advance(2200);
    await act(async () => reply.resolve({ decision: "send", prefix: first }));
    await advance(399);
    expect(hook.control.phase).toBe("pending");
    await act(async () => hook.hold());
    await advance(1000);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for late qualifiers even on instant approvals (resumed %s)", async resumed => {
    const prefix = "give me a quick recipe for soup";
    decide.mockResolvedValueOnce({ decision: "send", prefix }).mockResolvedValue({ decision: "wait" });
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
    const reply = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(reply.promise).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(first + " then ");
    await advance(1);
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prefix: first, suffix: " then " }));
    await type(first + " then " + word);
    await act(async () => reply.resolve({ decision: "send", prefix: first }));
    await advance(2000);
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses an early approval exactly once after the next verb is confirmed", async () => {
    const prefix = "give me three colors";
    decide.mockResolvedValue({ decision: "send", prefix });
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
    decide.mockResolvedValueOnce({ decision: "wait" }).mockResolvedValue({ decision: "send", prefix });
    await enable();
    await type(prefix + " then ");
    await advance(650);
    await type(prefix + " then pick ");
    await advance(1);
    expect(decide).toHaveBeenCalledTimes(2);
    await advance(400);
    expect(submit).toHaveBeenCalledExactlyOnceWith(prefix, "octo", expect.any(AbortSignal));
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
    const decision = Promise.withResolvers<unknown>();
    const delivery = Promise.withResolvers<boolean>();
    decide.mockReturnValueOnce(decision.promise);
    submit.mockReturnValueOnce(delivery.promise);
    await enable();
    await type(first);
    await advance(420);
    await type(first + " Also check");
    await act(async () => decision.resolve({ decision: "send", prefix: first }));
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
      const reply = Promise.withResolvers<unknown>();
      decide.mockResolvedValueOnce({ decision: "send", prefix: first }).mockReturnValueOnce(reply.promise)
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
      await act(async () => reply.resolve({ decision: "send", prefix: next }));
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
      const response = Promise.withResolvers<unknown>();
      decide.mockReturnValueOnce(response.promise).mockResolvedValue({ decision: "wait" });
      await enable();
      await type(prefix);
      await advance(950);
      await type(prefix + tail);
      await act(async () => response.resolve({ decision: "send", prefix }));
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
    const reply = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(reply.promise).mockResolvedValue({ decision: "wait" });
    await enable();
    await type(prefix + word);
    await advance(400);
    await type(prefix + word + more);
    await act(async () => reply.resolve({ decision: "send", prefix }));
    expect(hook.control.prefix).toBeNull();
    await advance(2500);
    expect(submit).not.toHaveBeenCalled();
    expect(consumePrefix).not.toHaveBeenCalled();
  });

  it("uses time spent typing during a slow check and retries only a newer draft once", async () => {
    const response = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<unknown>();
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
    "limits correction context after a line clears (%s)", async mode => {
      const prefix = "describe paris";
      await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
      decide.mockResolvedValueOnce({ decision: "send", prefix }).mockResolvedValue({ decision: "wait" });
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
      expect(decide.mock.calls[1][0]).toMatchObject({ prefix: next, recent: mode === "same" || mode === "short revision" ? prefix : undefined });
    },
  );

  it("uses acknowledged context for the remainder of an uninterrupted stream", async () => {
    const prefix = "suggest three names";
    const remainder = "then choose your favorite";
    decide.mockResolvedValueOnce({ decision: "send", prefix }).mockResolvedValue({ decision: "wait" });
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
    expect(decide.mock.calls[2][0].recent).toBeUndefined();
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
    const response = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await render({ targets: [{ handle: "octo", runId: "run" }] });
    await enable();
    await type(first);
    await advance(400);
    await render({ targets: [{ handle: "octo", runId: null }] });
    await advance(3000);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0].signal.aborted).toBe(false);
    await act(async () => response.resolve({ decision: "send", prefix: first }));
    expect(hook.control.phase).toBe("pending");
    await advance(1500);
    expect(steer).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledExactlyOnceWith(first, "octo", expect.any(AbortSignal));
  });

  it("keeps a connector with the next word and waits to see what 'and' connects", async () => {
    const prefix = "choose a name";
    decide.mockResolvedValue({ decision: "send", prefix });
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
    const response = Promise.withResolvers<unknown>();
    const prefix = "show the logs";
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(prefix + " " + word);
    await advance(950);
    await type(prefix + " then compare them");
    await act(async () => response.resolve({ decision: "send", prefix }));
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
    const waiting = Promise.withResolvers<string>();
    const next = "then give me a headline";
    steer.mockReturnValueOnce(waiting.promise);
    decide.mockResolvedValueOnce({ decision: "send", prefix: first }).mockResolvedValue({ decision: "send", prefix: next });
    await enable();
    await type(first);
    await advance(350);
    await advance(1300);
    await type(first + " " + next);
    await advance(900);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0]).toMatchObject({ prefix: next, suffix: "" });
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
    expect(steer.mock.calls[1][0]).toMatchObject({ content: next, expectedRunId: "run" });
  });

  it.each(["hold", "uncertain", "qualifier", "edit", "switch", "run changed"])(
    "discards a speculative check on %s and never sends it independently", async reason => {
      await render({ targets: [{ handle: "octo", runId: "run" }] });
      const waiting = Promise.withResolvers<string>();
      steer.mockReturnValueOnce(waiting.promise);
      const next = "then write a slogan";
      decide.mockResolvedValueOnce({ decision: "send", prefix: first })
        .mockResolvedValueOnce({ decision: "send", prefix: next }).mockResolvedValue({ decision: "wait" });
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
    const waiting = Promise.withResolvers<string>();
    const correction = "no i meant a red button";
    if (delivering) {
      steer.mockReturnValueOnce(waiting.promise);
      await type(first);
      await advance(350);
      await advance(1300);
    }
    decide.mockResolvedValue({ decision: "send", prefix: correction });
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
    decide.mockResolvedValueOnce({ decision: "send", prefix: first }).mockResolvedValue({ decision: "send", prefix: rest });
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
    const waiting = Promise.withResolvers<string>();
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
    ["Make it blue.", "steer", false],
    ["Write a four word headline for Rome.", "queue", false],
    ["Do the same for pure white.", "queue", false],
    ["Make it two words.", "queue", true],
  ] as const)("uses the correct busy delivery for %s", async (text, mode, backlog) => {
    await render({ targets: [{ handle: "octo", runId: "run", backlog }] });
    decide.mockResolvedValueOnce({ decision: "send", prefix: text });
    await enable();
    await type(text);
    await advance(400);
    await advance(1500);
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode, content: text }));
    expect(submit).not.toHaveBeenCalled();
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
    const response = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(response.promise);
    await enable();
    await type(first);
    await advance(450);
    await type("Make it small.");
    expect(decide.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => response.resolve({ decision: "send", prefix: first }));
    await advance(1500);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([null, "replacement"])("invalidates pending dispatch when a bound chat becomes %s", async controllerId => {
    const delayed = Promise.withResolvers<boolean>();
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
    const delayed = Promise.withResolvers<boolean>();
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
    const stalled = Promise.withResolvers<boolean>();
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
    const pending = Promise.withResolvers<boolean>();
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
    const reply = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(reply.promise);
    await enable();
    await type(first);
    await advance(400);
    await type(first + " no i");
    await act(async () => reply.resolve({ decision: "send", prefix: first }));
    expect(hook.control.phase).toBe("idle");
    const corrected = first + " no i meant green";
    decide.mockResolvedValueOnce({ decision: "send", prefix: corrected });
    await type(corrected);
    await advance(2600);
    await advance(1500);
    expect(submit).toHaveBeenCalledExactlyOnceWith(corrected, "octo", expect.any(AbortSignal));
  });

  it("pauses after delivery without swallowing a late cancellation or implying recall", async () => {
    const delivery = Promise.withResolvers<boolean>();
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
    decide.mockResolvedValueOnce({ decision: "send", prefix: ui }).mockResolvedValueOnce({ decision: "send", prefix: sql });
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
    decide.mockResolvedValue({ decision: "send", prefix: "suggest a color" });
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
    decide.mockResolvedValueOnce({ decision, prefix: short }).mockResolvedValue({ decision: "send", prefix: full });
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
    const slow = Promise.withResolvers<unknown>();
    decide.mockReturnValueOnce(slow.promise).mockResolvedValue({ decision: "send", prefix: text });
    await enable();
    await type(address + prefix + " then");
    await advance(100);
    await type(address + text);
    await act(async () => slow.resolve({ decision: "send", prefix }));
    await advance(550);
    await advance(810);
    expect(submit).not.toHaveBeenCalled();
    await advance(1600);
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: text, suffix: "" }));
    expect(submit).toHaveBeenCalledExactlyOnceWith(address + text, "octo", expect.any(AbortSignal));
  });

  it.each([false, true])("only continues on a queued job with its receipt (acknowledged=%s)", async acknowledgedTurn => {
    const rest = "then tell me teh capital of sweden one word only";
    await render({ targets: [{ handle: "octo", runId: "old" }] });
    await enable();
    await type("then tell me");
    await render({ targets: [{ handle: "octo", runId: "new", acknowledgedTurn }] });
    decide.mockResolvedValue({ decision: "send", prefix: rest });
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
    expect(hook.control.message).toContain("@agent");
    expect(decide).not.toHaveBeenCalled();
    const a = "name two colors";
    const b = "suggest a greeting";
    decide.mockResolvedValueOnce({ decision: "send", prefix: a }).mockResolvedValueOnce({ decision: "send", prefix: b });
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
    decide.mockResolvedValueOnce({ decision: "send", prefix: correction });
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

  it("blocks manual broadcast and switching the mode off during delivery", async () => {
    await render({ targets: [{ handle: "octo", runId: null }, { handle: "sage", runId: null }] });
    await enable();
    await type("make it blue");
    await act(async () => { expect(hook.beforeManualSubmit()).toBe(false); });
    expect(hook.control.message).toMatch(/one request/);
    const delivery = Promise.withResolvers<boolean>();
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
    decide.mockResolvedValueOnce({ decision: "send", prefix });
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
    decide.mockResolvedValueOnce(reason === "wait" ? { decision: "wait" } : { decision: "send", prefix })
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
    for (const prefix of [a, b, c]) decide.mockResolvedValueOnce({ decision: "send", prefix });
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
      decide.mockResolvedValue({ decision: "send", prefix });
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
