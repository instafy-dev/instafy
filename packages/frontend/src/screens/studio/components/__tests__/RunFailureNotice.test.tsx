// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRunFailureRetryMetadata,
  isRunFailureRetrySuperseded,
  resolveRunFailurePresentation,
  type RunFailurePresentation,
} from "../../../../conversations/runFailurePresentation";
import type { ChatMessage } from "../../types";
import {
  RunFailureMessageBody,
  RunFailureRetryProvider,
  type RunFailureRetryContextValue,
} from "../RunFailureNotice";

const PROVIDER_RATE_LIMITED = "exceeded retry limit, last status: 429 Too Many Requests";

function createMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "message",
    role: "assistant",
    authorId: null,
    content: "",
    timestamp: 0,
    files: null,
    messageType: null,
    metadata: null,
    ...overrides,
  };
}

const PROMPT = createMessage({
  id: "user-1",
  role: "user",
  content: "Build me a landing page",
  timestamp: 1,
});
const FAILURE = createMessage({
  id: "failure-1",
  content: PROVIDER_RATE_LIMITED,
  timestamp: 2,
  messageType: "error",
  metadata: { source: "agent", outcome: "failed", messageType: "error", jobId: "job-1" },
});

function presentationFor(message: ChatMessage): RunFailurePresentation {
  const presentation = resolveRunFailurePresentation({
    metadata: message.metadata,
    content: message.content,
    assumeFailed: true,
  });
  if (!presentation) {
    throw new Error("expected a failure presentation");
  }
  return presentation;
}

function contextValue(
  overrides: Partial<RunFailureRetryContextValue> = {},
): RunFailureRetryContextValue {
  return {
    pendingRetryKey: null,
    requestRetry: vi.fn(),
    turnEngineOwnerOf: () => ({ isViewer: true, name: null }),
    autoRetryingKey: null,
    ...overrides,
  };
}

describe("RunFailureMessageBody", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(value: RunFailureRetryContextValue | null, message: ChatMessage = FAILURE) {
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={value}>
          <RunFailureMessageBody message={message} presentation={presentationFor(message)} />
        </RunFailureRetryProvider>,
      );
    });
  }

  const query = (testId: string) =>
    container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;

  it.each([
    "unexpected status 403 Forbidden: This Persistent job reached its limit of 50 model requests. Start a new message to continue., url: http://proxy:8789/v1/responses",
    '{"error":{"code":"persistent_request_limit","type":"invalid_request_error"}}',
  ])("offers a new draft for a spent Persistent turn without replay or reconnect", async (content) => {
    const onStartNewMessage = vi.fn();
    const value = contextValue({ onStartNewMessage, onConnectAi: vi.fn() });
    await render(value, createMessage({ ...FAILURE, content, metadata: {
      ...FAILURE.metadata, aiAccessMode: "byoc", agent: { displayName: "Builder", handle: "build" },
    } }));
    expect(container.querySelector("p")?.textContent).toContain("Builder used all 50 model requests");
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-manage-ai")).toBeNull();
    expect(query("run-failure-connect-ai")).toBeNull();
    await act(async () => query("run-failure-new-message")?.click());
    expect(onStartNewMessage).toHaveBeenCalledExactlyOnceWith("build");
    expect(value.requestRetry).not.toHaveBeenCalled();
    await act(async () => query("run-failure-details-toggle")?.click());
    expect(container.textContent).not.toContain("proxy:8789");
  });

  it.each([
    "unexpected status 403 Forbidden: The controller did not grant another model request for this Persistent job.",
    '{"error":{"code":"persistent_controller_unavailable"}}',
    '{"error":{"code":"persistent_job_ended"}}',
  ])("keeps a Persistent refusal separate from the cap and sign-in failures", async (content) => {
    const value = contextValue({ onStartNewMessage: vi.fn(), onConnectAi: vi.fn() });
    await render(value, createMessage({ ...FAILURE, content }));
    expect(container.querySelector("p")?.textContent).toContain("Persistent turn");
    expect(container.textContent).not.toContain("50 model requests");
    expect(query("run-failure-new-message")).not.toBeNull();
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-manage-ai")).toBeNull();
    expect(query("run-failure-connect-ai")).toBeNull();
  });

  it("opens a draft to restore missing inputs instead of submitting only the text", async () => {
    const value = contextValue({
      onStartNewMessage: vi.fn(), canRetryPrompt: () => false,
      retryInputOf: () => ({ guidance: "Reattach the original files before sending.", draft: "@build Inspect this." }),
    });
    await render(value, createMessage({ ...FAILURE, metadata: { ...FAILURE.metadata, agent: { handle: "build" } } }));
    expect(container.textContent).toContain("Reattach");
    expect(query("run-failure-retry")).toBeNull();
    await act(async () => query("run-failure-new-message")?.click());
    expect(value.onStartNewMessage).toHaveBeenCalledExactlyOnceWith("build", "@build Inspect this.");
    expect(value.requestRetry).not.toHaveBeenCalled();
  });

  it("starts a new draft for a failed research answer without replaying the question", async () => {
    const value = contextValue({ onStartNewMessage: vi.fn() });
    await render(value, createMessage({ ...FAILURE, metadata: {
      ...FAILURE.metadata, evidenceCheck: "answer", agent: { handle: "research" },
    } }));
    expect(query("run-failure-retry")).toBeNull();
    await act(async () => query("run-failure-new-message")?.click());
    expect(value.onStartNewMessage).toHaveBeenCalledExactlyOnceWith("research");
    expect(value.requestRetry).not.toHaveBeenCalled();
  });

  it("keeps the connection action when a research answer needs a sign-in", async () => {
    const value = contextValue({ onStartNewMessage: vi.fn(), onConnectAi: vi.fn() });
    await render(value, createMessage({
      ...FAILURE, content: "credential not found",
      metadata: { ...FAILURE.metadata, evidenceCheck: "answer" },
    }));
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-new-message")).toBeNull();
    await act(async () => query("run-failure-connect-ai")?.click());
    expect(value.onConnectAi).toHaveBeenCalledTimes(1);
  });

  it("explains the skipped step before any engine-specific error", async () => {
    const value = contextValue({ onStartNewMessage: vi.fn() });
    await render(value, createMessage({ ...FAILURE, content: "An earlier step failed.", metadata: {
      ...FAILURE.metadata, source: "controller", kind: "dependency_failed", agent: { handle: "review" },
      aiAccessMode: "claude-code", claudeCode: { version: 1 },
    } }));
    expect(container.textContent).toContain("@review skipped this step");
    expect(container.textContent).toContain("file conflict");
    expect(query("run-failure-retry")).toBeNull();
    await act(async () => query("run-failure-new-message")?.click());
    expect(value.onStartNewMessage).toHaveBeenCalledExactlyOnceWith("review");
  });

  it.each([null, { isViewer: false, name: "Ada" }])("keeps a personal sign-in failure private from %j", async (owner) => {
    const value = contextValue({ onStartNewMessage: vi.fn(), onConnectAi: vi.fn(), turnEngineOwnerOf: () => owner });
    const message = createMessage({ ...FAILURE,
      content: "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed.",
      metadata: { ...FAILURE.metadata, aiAccessMode: "byoc" },
    });
    await render(value, message);
    expect(container.textContent).toContain("The sender can check their connection");
    expect(container.textContent).not.toMatch(/sign in|Manage AI|credentials|Details|Try again/);
    expect(container.querySelector("button")).toBeNull();
  });

  it("gives Try again and Details a touch-sized hit area", async () => {
    await render(contextValue());

    const retry = query("run-failure-retry");
    const details = query("run-failure-details-toggle");
    expect(retry?.textContent).toBe("Try again");
    expect(details?.textContent).toBe("Details");
    for (const button of [retry, details]) {
      const classes = button?.className.split(/\s+/) ?? [];
      // Use the shared Button target policy, including wide touch screens.
      expect(classes).toContain("pointer-coarse:min-h-11");
      expect(classes).not.toContain("text-xxs");
    }
    // A regular small secondary button, not the 11 px pill.
    expect(retry?.className.split(/\s+/)).toContain("text-sm");
    expect(retry?.className.split(/\s+/)).toContain("bg-slate-100");
    // Details still reads as a quiet text button.
    expect(details?.className.split(/\s+/)).toContain("text-xs");
    expect(details?.className.split(/\s+/)).toContain("bg-transparent");
  });

  // A local test: a browser turn's failure block read "Octo couldn't open a page
  // in the browser, so this turn stopped.", and its Details opened that same
  // sentence again above the steps.
  it("never repeats its own sentence in Details", async () => {
    const SENTENCE = "Octo didn't open a page in the browser, so this turn stopped.";
    const plain = createMessage({ ...FAILURE, id: "plain", content: SENTENCE });
    expect(presentationFor(plain).friendlyText).toBe(SENTENCE);
    const steps = <div data-testid="turn-steps">Tried opening roborock.com</div>;
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={contextValue()}>
          <RunFailureMessageBody message={plain} presentation={presentationFor(plain)} steps={steps} />
        </RunFailureRetryProvider>,
      );
    });
    await act(async () => {
      query("run-failure-details-toggle")?.click();
    });
    expect(query("run-failure-details")).toBeNull();
    expect(container.querySelector('[data-testid="turn-steps"]')).not.toBeNull();
    expect(container.textContent?.split(SENTENCE)).toHaveLength(2);

    const remount = async () => {
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
    };
    // With nothing else to show, there is no Details to open.
    await remount();
    await render(contextValue(), plain);
    expect(query("run-failure-details-toggle")).toBeNull();

    // A raw text that says more than the sentence is still there.
    await remount();
    await render(contextValue());
    await act(async () => {
      query("run-failure-details-toggle")?.click();
    });
    expect(query("run-failure-details")?.textContent).toBe(PROVIDER_RATE_LIMITED);
  });

  it("gives Connect AI the same hit area on a missing credential", async () => {
    const onConnectAi = vi.fn();
    const needsAi = createMessage({ ...FAILURE, content: "credential not found" });
    await render(contextValue({ onConnectAi }), needsAi);

    const connect = query("run-failure-connect-ai");
    expect(connect?.className.split(/\s+/)).toContain("pointer-coarse:min-h-11");
    expect(query("run-failure-retry")).toBeNull();
    await act(async () => {
      connect?.click();
    });
    expect(onConnectAi).toHaveBeenCalledTimes(1);
  });

  it("offers no Try again on a spent usage limit, and Manage AI only on the person's own AI", async () => {
    const onConnectAi = vi.fn();
    const limit = "You\u2019ve hit your usage limit. Try again at Oct 23rd, 2026 8:40 AM.";
    const managed = createMessage({
      ...FAILURE,
      content: limit,
      metadata: { ...FAILURE.metadata, aiAccessMode: "managed" },
    });
    await render(contextValue({ onConnectAi }), managed);
    expect(container.textContent).toContain("Instafy AI is unavailable right now");
    expect(container.textContent).not.toContain("Oct 23rd");
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-manage-ai")).toBeNull();
    expect(query("run-failure-details-toggle")).not.toBeNull();

    const own = createMessage({
      ...FAILURE,
      content: limit,
      metadata: { ...FAILURE.metadata, aiAccessMode: "byoc" },
    });
    await render(contextValue({ onConnectAi }), own);
    expect(container.textContent).toContain("Your AI account has reached its usage limit");
    expect(container.textContent).toContain("Oct 23rd, 2026 8:40 AM");
    expect(query("run-failure-retry")).toBeNull();
    await act(async () => {
      query("run-failure-manage-ai")?.click();
    });
    expect(onConnectAi).toHaveBeenCalledTimes(1);
  });

  it("offers Manage AI beside Try again when the person's own AI refused the sign-in", async () => {
    const onConnectAi = vi.fn();
    const refused =
      "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
    const own = createMessage({
      ...FAILURE,
      content: refused,
      metadata: { ...FAILURE.metadata, aiAccessMode: "byoc" },
    });
    await render(contextValue({ onConnectAi }), own);
    expect(container.querySelector("p")?.textContent).toBe("Your AI connection needs you to sign in again.");
    expect(query("run-failure-retry")?.textContent).toBe("Try again");
    expect(query("run-failure-manage-ai")?.className.split(/\s+/)).toContain("pointer-coarse:min-h-11");
    await act(async () => {
      query("run-failure-manage-ai")?.click();
    });
    expect(onConnectAi).toHaveBeenCalledTimes(1);

    const managed = createMessage({
      ...FAILURE,
      content: refused,
      metadata: { ...FAILURE.metadata, aiAccessMode: "managed" },
    });
    await render(contextValue({ onConnectAi }), managed);
    expect(container.querySelector("p")?.textContent).toBe("Instafy AI isn't answering right now.");
    expect(query("run-failure-retry")?.textContent).toBe("Try again");
    expect(query("run-failure-manage-ai")).toBeNull();
  });

  it("shows a pending spinner on Try again while its resend is in flight", async () => {
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry, pendingRetryKey: "failure-1" }));

    const retry = query("run-failure-retry");
    expect(retry?.textContent).toBe("Try again");
    expect(retry?.querySelector('[role="progressbar"]')?.getAttribute("aria-label")).toBe("Loading");
    expect(retry?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      retry?.click();
    });
    expect(requestRetry).not.toHaveBeenCalled();
  });

  it("disables Try again without a spinner while another card's resend is in flight", async () => {
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry, pendingRetryKey: "failure-other" }));

    const retry = query("run-failure-retry");
    expect(retry?.disabled).toBe(true);
    expect(retry?.querySelector('[role="progressbar"]')).toBeNull();
    await act(async () => {
      retry?.click();
    });
    expect(requestRetry).not.toHaveBeenCalled();
  });

  it("shows Retried instead of Try again once the prompt was sent again", async () => {
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry, isRetrySuperseded: () => true }));

    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")?.textContent).toBe("Retried");
    expect(query("run-failure-details-toggle")).not.toBeNull();
  });

  // A resend that cannot go out from this card (a hand-back the controller
  // refused) withdraws Try again: nothing was sent, so it never reads
  // Retried, and Details stays.
  it("shows neither Try again nor Retried once Try again is withdrawn", async () => {
    await render(contextValue({ isRetryWithdrawn: () => true }));

    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")).toBeNull();
    expect(query("run-failure-details-toggle")).not.toBeNull();
  });

  it("keeps the pressed Try again pending until its request settles", async () => {
    await render(
      contextValue({ pendingRetryKey: "failure-1", isRetrySuperseded: () => true }),
    );

    expect(query("run-failure-retry")?.getAttribute("aria-disabled")).toBe("true");
    expect(query("run-failure-retried")).toBeNull();
  });

  it("reads Retried after a reload from the resend stored in the conversation", async () => {
    const resend = createMessage({
      id: "user-2",
      role: "user",
      content: PROMPT.content,
      timestamp: 3,
      metadata: buildRunFailureRetryMetadata(FAILURE),
    });
    const conversationMessages = [PROMPT, FAILURE, resend];
    await render(
      contextValue({
        isRetrySuperseded: (failureMessage) =>
          isRunFailureRetrySuperseded({ conversationMessages, failureMessage }),
      }),
    );

    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")).not.toBeNull();
  });

  it("moves focus from a pressed Try again to Details when it turns into Retried", async () => {
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry }));
    const retry = query("run-failure-retry");
    retry?.focus();
    await act(async () => {
      retry?.click();
    });
    expect(requestRetry).toHaveBeenCalledWith(FAILURE);

    await render(contextValue({ requestRetry, pendingRetryKey: "failure-1" }));
    expect(document.activeElement).toBe(query("run-failure-retry"));

    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await render(contextValue({ requestRetry, isRetrySuperseded: () => true }));
    expect(query("run-failure-retry")).toBeNull();
    expect(document.activeElement).toBe(query("run-failure-details-toggle"));
    // The card can sit above the fold; moving focus must not scroll to it.
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  // A failure whose Details would only repeat its sentence has none: focus
  // goes to "Retried" itself, never to the page.
  it("moves focus from a pressed Try again to Retried when there is no Details", async () => {
    const plain = createMessage({
      ...FAILURE,
      id: "plain",
      content: "Octo didn't open a page in the browser, so this turn stopped.",
    });
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry }), plain);
    expect(query("run-failure-details-toggle")).toBeNull();
    const retry = query("run-failure-retry");
    retry?.focus();
    await act(async () => {
      retry?.click();
    });
    await render(contextValue({ requestRetry, pendingRetryKey: "plain" }), plain);
    await render(contextValue({ requestRetry, isRetrySuperseded: () => true }), plain);
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(query("run-failure-retried"));
  });

  // The chat folds the person's resend like Instafy's own: once it went out,
  // the turn is the quiet "Trying again…" line, with no Details or Retried to
  // take focus. Focus must not drop to the page.
  it("moves focus from a pressed Try again to the Trying again line when the resend goes out", async () => {
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry }));
    const retry = query("run-failure-retry");
    retry?.focus();
    await act(async () => {
      retry?.click();
    });
    await render(contextValue({ requestRetry, pendingRetryKey: "failure-1" }));
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={contextValue({ requestRetry, isRetrySuperseded: () => true })}>
          <RunFailureMessageBody message={FAILURE} presentation={presentationFor(FAILURE)} autoRetryPending />
        </RunFailureRetryProvider>,
      );
    });

    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-auto-retrying")?.textContent).toContain("Trying again…");
    expect(document.activeElement).toBe(query("run-failure-auto-retrying"));
  });

  it("never moves focus later when the press left Try again in place", async () => {
    // The resend was refused, so Try again stayed. Minutes later another
    // update retires the card while focus sits on the page: nothing here was
    // pressed for that, so focus and the transcript stay where they are.
    const requestRetry = vi.fn();
    await render(contextValue({ requestRetry }));
    const retry = query("run-failure-retry");
    retry?.focus();
    await act(async () => {
      retry?.click();
    });
    await render(contextValue({ requestRetry, pendingRetryKey: "failure-1" }));
    await render(contextValue({ requestRetry }));
    expect(query("run-failure-retry")).not.toBeNull();

    retry?.blur();
    expect(document.activeElement).toBe(document.body);
    await render(contextValue({ requestRetry, isRetrySuperseded: () => true }));
    expect(query("run-failure-retried")).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("is one quiet line while Instafy tries the turn again by itself", async () => {
    // Even once the resend counts as a retry of this failure, no "Retried".
    await render(contextValue({ autoRetryingKey: "failure-1", isRetrySuperseded: () => true }));

    expect(query("run-failure-auto-retrying")?.textContent).toContain("Trying again…");
    expect(query("run-failure-body")).toBeNull();
    expect(query("run-failure-retry")).toBeNull();
    expect(query("run-failure-retried")).toBeNull();
    expect(query("run-failure-details-toggle")).toBeNull();
    expect(container.textContent).not.toContain("The AI is busy right now");
  });

  it("stays one quiet line once the transcript shows the resend went out", async () => {
    // After a reload nothing in memory knows the retry: the transcript does.
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={contextValue({ isRetrySuperseded: () => true })}>
          <RunFailureMessageBody message={FAILURE} presentation={presentationFor(FAILURE)} autoRetryPending />
        </RunFailureRetryProvider>,
      );
    });

    expect(query("run-failure-auto-retrying")?.textContent).toContain("Trying again…");
    expect(query("run-failure-retried")).toBeNull();
    expect(query("run-failure-body")).toBeNull();
  });

  describe("automatic retry countdown", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    });

    it("counts down with a Cancel control instead of Try again, announced politely", async () => {
      const cancelAutoRetry = vi.fn();
      const outside = document.createElement("input");
      document.body.appendChild(outside);
      outside.focus();

      // The status region is on the card, empty, before any countdown starts:
      // many screen readers skip a region that appears already filled.
      await render(contextValue({ cancelAutoRetry }));
      const status = container.querySelector('[role="status"]');
      expect(status?.getAttribute("data-testid")).toBe("run-failure-auto-retry-status");
      expect(status?.textContent).toBe("");

      await render(
        contextValue({
          scheduledAutoRetry: { key: "failure-1", dueAt: Date.now() + 20_000 },
          cancelAutoRetry,
        }),
      );

      expect(container.querySelector('[role="status"]')).toBe(status);
      expect(status?.textContent).toBe("Trying again automatically in 20 seconds.");
      // The ticking number is for sighted readers; the region speaks less often.
      expect(query("run-failure-auto-retry-countdown")?.getAttribute("aria-hidden")).toBe("true");
      expect(query("run-failure-auto-retry-countdown-text")?.textContent).toBe(
        "Trying again in 20 s",
      );
      // While it counts down the turn is one quiet line: no failure
      // sentence, no Try again, no Details.
      expect(query("run-failure-retry")).toBeNull();
      expect(query("run-failure-details-toggle")).toBeNull();
      expect(query("run-failure-body")).toBeNull();
      expect(container.textContent).not.toContain("The AI is busy right now");
      // The countdown appearing never takes focus.
      expect(document.activeElement).toBe(outside);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(query("run-failure-auto-retry-countdown-text")?.textContent).toBe(
        "Trying again in 15 s",
      );
      expect(status?.textContent).toBe("Trying again automatically in 20 seconds.");

      // In ten second steps, so someone reaching the card later is not told
      // the starting wait.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(query("run-failure-auto-retry-countdown-text")?.textContent).toBe(
        "Trying again in 9 s",
      );
      expect(status?.textContent).toBe("Trying again automatically in 10 seconds.");

      const cancel = query("run-failure-auto-retry-cancel");
      expect(cancel?.textContent).toBe("Cancel");
      expect(cancel?.getAttribute("aria-label")).toBe("Cancel automatic retry");
      expect(cancel?.className.split(/\s+/)).toContain("pointer-coarse:min-h-11");
      await act(async () => {
        cancel?.click();
      });
      expect(cancelAutoRetry).toHaveBeenCalledWith("failure-1");
      outside.remove();
    });

    it("hands focus from Cancel to the manual Try again it leaves behind", async () => {
      const cancelAutoRetry = vi.fn();
      await render(
        contextValue({
          scheduledAutoRetry: { key: "failure-1", dueAt: Date.now() + 20_000 },
          cancelAutoRetry,
        }),
      );
      const cancel = query("run-failure-auto-retry-cancel");
      cancel?.focus();
      await act(async () => {
        cancel?.click();
      });

      await render(contextValue({ scheduledAutoRetry: null, cancelAutoRetry }));
      expect(query("run-failure-auto-retry-countdown")).toBeNull();
      expect(document.activeElement).toBe(query("run-failure-retry"));
    });

    it("moves focus from Cancel to the Trying again line when the countdown ends on its own", async () => {
      // A keyboard user resting on Cancel when the resend goes out: Cancel
      // goes away, and focus must not drop to the page.
      const cancelAutoRetry = vi.fn();
      await render(
        contextValue({
          scheduledAutoRetry: { key: "failure-1", dueAt: Date.now() + 20_000 },
          cancelAutoRetry,
        }),
      );
      const cancel = query("run-failure-auto-retry-cancel");
      cancel?.focus();
      expect(document.activeElement).toBe(cancel);
      const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");

      await render(contextValue({ scheduledAutoRetry: null, autoRetryingKey: "failure-1", cancelAutoRetry }));

      expect(query("run-failure-auto-retry-cancel")).toBeNull();
      expect(query("run-failure-auto-retrying")?.textContent).toContain("Trying again…");
      expect(query("run-failure-auto-retrying")?.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(query("run-failure-auto-retrying"));
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      focusSpy.mockRestore();
      expect(cancelAutoRetry).not.toHaveBeenCalled();
    });

    it("moves focus from Cancel to Try again when the countdown is dropped and there is no Details", async () => {
      const plain = createMessage({
        ...FAILURE,
        id: "plain",
        content: "Octo didn't open a page in the browser, so this turn stopped.",
      });
      await render(
        contextValue({ scheduledAutoRetry: { key: "plain", dueAt: Date.now() + 20_000 }, cancelAutoRetry: vi.fn() }),
        plain,
      );
      query("run-failure-auto-retry-cancel")?.focus();
      await render(contextValue({ scheduledAutoRetry: null }), plain);
      expect(query("run-failure-details-toggle")).toBeNull();
      expect(document.activeElement).toBe(query("run-failure-retry"));
    });

    it("leaves focus alone when the countdown ends while Cancel does not hold it", async () => {
      const outside = document.createElement("input");
      document.body.appendChild(outside);
      try {
        await render(
          contextValue({
            scheduledAutoRetry: { key: "failure-1", dueAt: Date.now() + 20_000 },
            cancelAutoRetry: vi.fn(),
          }),
        );
        // Cancel had focus once, then the person moved on.
        query("run-failure-auto-retry-cancel")?.focus();
        outside.focus();

        await render(contextValue({ scheduledAutoRetry: null, autoRetryingKey: "failure-1" }));
        expect(document.activeElement).toBe(outside);

        // Nor when nothing on the card held focus and the page has it.
        await render(
          contextValue({
            scheduledAutoRetry: { key: "failure-1", dueAt: Date.now() + 20_000 },
            cancelAutoRetry: vi.fn(),
          }),
        );
        outside.blur();
        await render(contextValue({ scheduledAutoRetry: null }));
        expect(document.activeElement).toBe(document.body);
      } finally {
        outside.remove();
      }
    });

    it("ignores a countdown that belongs to another failure", async () => {
      await render(
        contextValue({ scheduledAutoRetry: { key: "failure-other", dueAt: Date.now() + 20_000 } }),
      );

      expect(query("run-failure-auto-retry-countdown")).toBeNull();
      expect(query("run-failure-retry")).not.toBeNull();
    });
  });
});
