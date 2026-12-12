// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRunFailurePresentation } from "../../../../conversations/runFailurePresentation";
import type { ChatMessage } from "../../types";
import { RunFailureMessageBody, RunFailureRetryProvider } from "../RunFailureNotice";

// The proxy's 424 for a sign-in it could not renew, on Instafy AI: a request
// refused before any model answered, whose prompt is refunded.
const PROXY_REFRESH_FAILED =
  "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
const INSTAFY_AI_LIMIT = "You’ve hit your usage limit. Try again at 2026-11-14 23:03 UTC.";

function failure(id: string, error: string, extra: Record<string, unknown>): ChatMessage {
  return {
    id,
    role: "assistant",
    authorId: null,
    content: error,
    timestamp: 2,
    files: null,
    messageType: "error",
    metadata: {
      source: "agent",
      outcome: "failed",
      messageType: "error",
      jobId: `job-${id}`,
      errorMessage: error,
      ...extra,
    },
  };
}

function credits(used: number) {
  return { messageCredits: { used, promptIds: ["prompt-1"] } };
}

describe("a failure row's credits line", () => {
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
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(message: ChatMessage) {
    const presentation = resolveRunFailurePresentation({
      metadata: message.metadata,
      content: message.content,
      assumeFailed: true,
    });
    if (!presentation) {
      throw new Error("expected a failure presentation");
    }
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={{ pendingRetryKey: null, requestRetry: vi.fn(), autoRetryingKey: null, turnEngineOwnerOf: () => ({ isViewer: true, name: null }) }}>
          <RunFailureMessageBody message={message} presentation={presentation} />
        </RunFailureRetryProvider>,
      );
    });
  }

  const line = () => container.querySelector('[data-testid="run-failure-no-credits"]');

  it("reads as one plain line under the sentence, above Try again, when the message cost nothing", async () => {
    await render(failure("free", PROXY_REFRESH_FAILED, { aiAccessMode: "managed", ...credits(0) }));

    expect(line()?.textContent).toBe("This message used no credits.");
    const sentence = line()?.previousElementSibling;
    expect(sentence?.textContent).toBe("Instafy AI isn't answering right now.");
    expect(line()?.nextElementSibling?.querySelector('[data-testid="run-failure-retry"]')).not.toBeNull();
    // Details keeps only the raw text, never the line.
    await act(async () => {
      (container.querySelector('[data-testid="run-failure-details-toggle"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="run-failure-details"]')?.textContent).not.toContain("credits");
  });

  it("is not there when any part of the message was charged, and comes once a later refund brings it to nothing", async () => {
    // Its card, an earlier try, or the turn of an agent named after this one
    // still holding the message's reserve.
    await render(failure("shared", PROXY_REFRESH_FAILED, { aiAccessMode: "managed", ...credits(1) }));
    expect(line()).toBeNull();
    expect(container.textContent).not.toContain("credits");

    // The controller writes the same failure again once that reserve comes back.
    await render(failure("shared", PROXY_REFRESH_FAILED, { aiAccessMode: "managed", ...credits(0) }));
    expect(line()?.textContent).toBe("This message used no credits.");
  });

  it("is not there on the person's own AI, nor under Instafy AI's usage limit, which already says it", async () => {
    await render(failure("own", PROXY_REFRESH_FAILED, { aiAccessMode: "byoc", ...credits(0) }));
    expect(line()).toBeNull();
    expect(container.textContent).not.toContain("credits");

    await render(failure("limit", INSTAFY_AI_LIMIT, { aiAccessMode: "managed", ...credits(0) }));
    expect(line()).toBeNull();
    expect(container.textContent?.match(/credits/g)).toHaveLength(1);
    expect(container.textContent).toContain("not your credits or your plan");
  });
});
