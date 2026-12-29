// @vitest-environment jsdom

import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { choiceAnswerMetadata } from "../../../../conversations/choiceAnswer";
import {
  forgetPromptsSentFromThisPageForTests,
  recordRunsStartedByPromptSentFromThisPage,
  recordSendFailedForPromptSentFromThisPage,
  rememberPromptSentFromThisPage,
} from "../../../../conversations/sentPromptRegistry";
import type { ChatMessage } from "../../types";
import type { ChatSubmitOverride } from "../chatSubmitPlanning";
import type { RunFailureRetryContextValue } from "../RunFailureNotice";
import { readChatSendQueue, writeChatSendQueue } from "../chatSendQueueStorage";
import {
  buildServerSendQueuePromptBody,
  mapServerSendQueueEntryToQueuedItem,
} from "../useChatServerSendQueue";
import {
  BROWSER_HUMAN_INPUT_CONTINUE_PROMPT,
  LET_OCTO_CONTINUE,
  isLetOctoContinuePrompt,
} from "../useBrowserHumanInput";
import {
  useRunFailureRetryActions,
  type RunFailureResendOptions,
} from "../useRunFailureRetryActions";

const MISSING_FINAL_MESSAGE =
  "Codex completed without returning a final assistant message after retry.";
// A short rate limit: the proxy's streamed form names its wait.
const PROVIDER_RATE_LIMITED =
  "stream disconnected before completion: The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in 20s.";
const CURRENT_USER_ID = "user-1";
const CHAT_CLIENT_SESSION_ID = "session-1";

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

// Sent by the signed-in person from this page, which started job PROMPT_JOB_ID
// for it (both recorded in beforeEach), so this page owns its retry.
const PROMPT_JOB_ID = "job-1";
const PROMPT = createMessage({
  id: "user-1",
  role: "user",
  authorId: CURRENT_USER_ID,
  content: "Build me a landing page",
  timestamp: 1,
  metadata: { client: { sessionId: CHAT_CLIENT_SESSION_ID, userId: CURRENT_USER_ID } },
});

/**
 * A failed run `offset` milliseconds after a minute ago (recent enough to
 * retry), of PROMPT's job unless `jobId` names another.
 */
function failure(
  id: string,
  content: string,
  offset: number,
  { jobId = PROMPT_JOB_ID, runId }: { jobId?: string; runId?: string } = {},
): ChatMessage {
  return createMessage({
    id,
    content,
    timestamp: Date.now() - 60_000 + offset,
    messageType: "error",
    metadata: {
      source: "agent",
      outcome: "failed",
      messageType: "error",
      jobId,
      ...(runId ? { runId } : {}),
    },
  });
}

type Submit = (override: ChatSubmitOverride, options?: RunFailureResendOptions) => Promise<boolean>;

type HarnessProps = {
  messages: ChatMessage[];
  includedSkillPacks?: readonly { name: string }[];
  mentionableAgentHandles?: string[];
  resolvePromptAgentTargets?: Parameters<typeof useRunFailureRetryActions>[0]["resolvePromptAgentTargets"];
  queuedSends?: Array<{ metadata?: Record<string, unknown> | null }>;
  submit: Submit;
  showStatus?: (message: string) => void;
  isAssistantTyping?: boolean;
  autoRetryEnabled?: boolean;
  resendBrowserRequest?: (promptMessage: ChatMessage, retryMetadata: Record<string, unknown>) => Promise<boolean>;
  goal?: Parameters<typeof useRunFailureRetryActions>[0]["goal"];
};

let latest: RunFailureRetryContextValue | null = null;

function Harness({
  messages,
  includedSkillPacks,
  mentionableAgentHandles,
  resolvePromptAgentTargets,
  queuedSends,
  submit,
  showStatus = vi.fn(),
  isAssistantTyping = false,
  autoRetryEnabled,
  resendBrowserRequest,
  goal,
}: HarnessProps) {
  latest = useRunFailureRetryActions({
    messages,
    includedSkillPacks,
    mentionableAgentHandles,
    resolvePromptAgentTargets,
    queuedSends,
    conversationKey: "conv-1",
    currentUserId: CURRENT_USER_ID,
    chatClientSessionId: CHAT_CLIENT_SESSION_ID,
    isAssistantTyping,
    autoRetryEnabled,
    submit,
    resendBrowserRequest,
    goal,
    showStatus,
  });
  return null;
}

/** A submit that finds the agent busy and puts the message in the send queue. */
function queueingSubmit() {
  return vi.fn<Submit>(async (_override, options) => {
    options?.onQueued?.();
    return false;
  });
}

/**
 * A submit that sends the message the way the submit path does: it records
 * the prompt as sent from this page, and the job the controller started for
 * it. With `startsRun: false` the prompt starts no job, as when group
 * participation only records it. With `dispatchFails` the controller does not
 * take it: the submit path records the failure and still resolves `true`.
 * `onSend` gets the local copy the submit path appends.
 */
function sendingSubmit({
  startsRun = true,
  dispatchFails = false,
  onSend,
}: { startsRun?: boolean; dispatchFails?: boolean; onSend?: (localCopy: ChatMessage) => void } = {}) {
  let sends = 0;
  return vi.fn<Submit>(async (override) => {
    sends += 1;
    const metadata = { ...(override.metadata ?? {}), clientMessageId: `client-resend-${sends}` };
    const localCopy = createMessage({
      id: `resend-${sends}`,
      role: "user",
      authorId: CURRENT_USER_ID,
      content: override.message,
      timestamp: Date.now(),
      metadata,
    });
    rememberPromptSentFromThisPage(localCopy);
    onSend?.(localCopy);
    if (dispatchFails) {
      recordSendFailedForPromptSentFromThisPage({ metadata });
    } else if (startsRun) {
      recordRunsStartedByPromptSentFromThisPage({ metadata }, [`job-resend-${sends}`]);
    }
    return true;
  });
}

// The row sendPromptToController appends when the controller did not take a prompt.
function dispatchErrorRow(): ChatMessage {
  return createMessage({
    id: "dispatch-error",
    content: "Controller unavailable. Try again shortly.",
    timestamp: Date.now(),
    messageType: "error",
    metadata: { messageType: "error" },
  });
}

describe("useRunFailureRetryActions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    forgetPromptsSentFromThisPageForTests();
    rememberPromptSentFromThisPage(PROMPT);
    recordRunsStartedByPromptSentFromThisPage(PROMPT, [PROMPT_JOB_ID]);
    latest = null;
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

  async function render(props: HarnessProps) {
    await act(async () => {
      root.render(<Harness {...props} />);
    });
  }

  it("resends the prompt with a link to the failure and retires the card once sent", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    let resolveSubmit: ((sent: boolean) => void) | null = null;
    const submit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    // Loaded with the failure already there, so nothing is retried automatically.
    await render({ messages: [PROMPT, failed], submit });
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);

    await act(async () => {
      void latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      {
        message: "Build me a landing page",
        editorState: null,
        metadata: { retryOfMessageId: "failure-1" },
      },
      expect.objectContaining({ automatic: false }),
    );
    expect(latest?.pendingRetryKey).toBe("failure-1");

    // A second press before the pending state lands must not send again.
    await act(async () => {
      void latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit?.(true);
    });
    expect(latest?.pendingRetryKey).toBeNull();
    // Accepted, though the resent message is not listed yet: no second Try again.
    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
  });

  it("rechecks the original setup IDs on Retry, leaving commands and unknown IDs behind", async () => {
    const prompt = { ...PROMPT, content: "Hey please connect with my Notion", metadata: {
      ...PROMPT.metadata, prompt_metadata: {
        agentSelection: { active: ["octo"] },
        pluginSetupCatalog: ["notion", "freefinance", "unknown", "notion", "/skills import ./other"],
      },
    } };
    const failed = failure("failure-1", "AI busy", 2);
    const submit = sendingSubmit();
    await render({ messages: [prompt, failed], submit, includedSkillPacks: [{ name: "freefinance" }] });
    await act(async () => latest?.requestRetry(failed));
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: prompt.content, targetAgentHandles: ["octo"], editorState: null,
      metadata: { retryOfMessageId: failed.id },
    }, expect.objectContaining({ pluginSetupCatalog: ["notion"] }));
  });

  describe("an import followed by setup", () => {
    const skill = { name: "team-notes", path: ".agents/skills/team-notes/SKILL.md" };
    const command = "/skills import ./notes --name team-notes --start";
    const prompt = { ...PROMPT, content: command };
    const receipt = createMessage({
      id: "added",
      metadata: {
        source: "agent", kind: "update", jobId: PROMPT_JOB_ID,
        details: { kind: "skills/import", source: "./notes", setupRequested: true, skills: [skill] },
      },
    });

    it("resumes only the installed skill on the failed agent, by hand", async () => {
      const failed = failure("setup", MISSING_FINAL_MESSAGE, 2);
      failed.metadata = { ...failed.metadata, agentHandle: "helper" };
      const submit = sendingSubmit();
      await render({ messages: [prompt, receipt], submit });
      await render({ messages: [prompt, receipt, failed], submit });
      expect(submit).not.toHaveBeenCalled();
      await act(async () => latest?.requestRetry(failed));
      expect(submit).toHaveBeenCalledExactlyOnceWith({
        message: "/skills start team-notes", targetAgentHandles: ["helper"], editorState: null,
        metadata: { retryOfMessageId: "setup" },
      }, expect.objectContaining({ automatic: false }));
    });

    it("still retries the import when only another job or a user reported success", async () => {
      const failed = failure("import", "Download failed", 2);
      const submit = sendingSubmit();
      const messages = [
        prompt,
        { ...receipt, metadata: { ...receipt.metadata, jobId: "another" } },
        { ...receipt, id: "copy", authorId: "teammate" },
        failed,
      ];
      await render({ messages, submit });
      await act(async () => latest?.requestRetry(failed));
      expect(submit.mock.calls[0]?.[0].message).toBe(command);
    });

    it("uses the installed name from the final artifacts when progress is missing", async () => {
      const failed = failure("setup", "AI busy", 2);
      failed.metadata = { ...failed.metadata, artifacts: [{ kind: "skills/import", ...skill }] };
      const submit = sendingSubmit();
      await render({ messages: [{ ...prompt, content: "/skills import ./notes --overwrite --start" }, failed], submit });
      await act(async () => latest?.requestRetry(failed));
      expect(submit.mock.calls[0]?.[0].message).toBe("/skills start team-notes");
    });

    it("keeps Connect and send on its original request recovery path", async () => {
      const failed = failure("setup", "AI busy", 2);
      const content = "Find my notes";
      const dispatchContent = `${command} --request\n${content}`;
      const request = { ...prompt, content, metadata: { ...prompt.metadata, prompt_metadata: { dispatchContent } } };
      const submit = sendingSubmit();
      await render({ messages: [request, receipt, failed], submit });
      expect(latest?.retryInputOf?.(failed)?.guidance).toContain("original action");
      await act(async () => latest?.requestRetry(failed));
      expect(submit).not.toHaveBeenCalled();
    });

    it.each([
      { reason: "a pack", skills: [skill, { name: "second" }] },
      { reason: "an invalid name", skills: [{ name: "../elsewhere" }] },
      { reason: "another destination", skills: [{ name: "other", path: ".agents/skills/other/SKILL.md" }] },
    ])("never guesses a target or repeats an overwrite for $reason", async ({ skills }) => {
      const failed = failure("setup", "AI busy", 2);
      failed.metadata = { ...failed.metadata, artifacts: skills.map(item => ({ kind: "skills/import", ...item })) };
      const submit = sendingSubmit();
      await render({ messages: [{ ...prompt, content: command + " --overwrite" }, failed], submit });
      expect(latest?.canRetryPrompt?.(failed)).toBe(false);
      expect(latest?.retryInputOf?.(failed)?.guidance).toContain("Skills");
      await act(async () => latest?.requestRetry(failed));
      expect(submit).not.toHaveBeenCalled();
    });

    it("cancels a pending automatic import when its receipt arrives late", async () => {
      const failed = failure("setup", PROVIDER_RATE_LIMITED, 2);
      const submit = sendingSubmit();
      await render({ messages: [prompt], submit });
      await render({ messages: [prompt, failed], submit });
      expect(latest?.scheduledAutoRetry?.key).toBe(failed.id);
      const artifacts = [{ kind: "skills/import", ...skill }];
      await render({ messages: [prompt, { ...failed, metadata: { ...failed.metadata, artifacts } }], submit });
      expect(latest?.scheduledAutoRetry).toBeNull();
      expect(submit).not.toHaveBeenCalled();
    });
  });

  it("still answers the agent that asked when the prompt was a press on a question's button", async () => {
    const press = createMessage({
      ...PROMPT,
      content: "Every hour",
      metadata: { ...PROMPT.metadata, ...choiceAnswerMetadata("octo") },
    });
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const submit = vi.fn<Submit>(async () => true);
    await render({ messages: [press, failed], submit });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledWith(
      {
        message: "Every hour",
        editorState: null,
        metadata: { retryOfMessageId: "failure-1", ...choiceAnswerMetadata("octo") },
      },
      expect.anything(),
    );
  });

  describe("a failed run of a browser card's continuation", () => {
    // Shown as a one-line notice; what it dispatched was the card's task.
    const NOTICE = createMessage({
      id: "notice-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: "Octo opened Instafy's browser for app.example.test",
      timestamp: 1,
      metadata: {
        clientMessageId: "client-notice-1",
        client: { sessionId: CHAT_CLIENT_SESSION_ID, userId: CURRENT_USER_ID },
        browserRequestOf: "job:card-job",
        browserTransport: "shared",
        displayContent: "Octo opened Instafy's browser for app.example.test",
        dispatchContent: "Continue this browser task using the browser attached to this turn.\n\nOpen https://app.example.test",
      },
    });
    beforeEach(() => {
      rememberPromptSentFromThisPage(NOTICE);
      recordRunsStartedByPromptSentFromThisPage(NOTICE, ["job-browser"]);
    });

    it("sends the card's task again through the browser, never the notice as a prompt", async () => {
      const failed = failure("failure-b", MISSING_FINAL_MESSAGE, 2, { jobId: "job-browser" });
      const submit = vi.fn<Submit>(async () => true);
      const resendBrowserRequest = vi.fn(async (_prompt: ChatMessage, metadata: Record<string, unknown>) => {
        // The handoff records the resend, with the retry's metadata, and the
        // browser turn it started.
        const sent = { id: "resend-b", metadata: { ...metadata, clientMessageId: "client-resend-b" } };
        rememberPromptSentFromThisPage(sent);
        recordRunsStartedByPromptSentFromThisPage(sent, ["job-resend-b"]);
        return true;
      });
      await render({ messages: [NOTICE, failed], submit, resendBrowserRequest });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(resendBrowserRequest).toHaveBeenCalledExactlyOnceWith(NOTICE, { retryOfMessageId: "failure-b" });
      expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
    });

    it("keeps Try again when the browser resend did not go out", async () => {
      const failed = failure("failure-b", MISSING_FINAL_MESSAGE, 2, { jobId: "job-browser" });
      const submit = vi.fn<Submit>(async () => true);
      await render({ messages: [NOTICE, failed], submit, resendBrowserRequest: vi.fn(async () => false) });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
    });

    it("never resends the notice where no browser handoff is available", async () => {
      const failed = failure("failure-b", MISSING_FINAL_MESSAGE, 2, { jobId: "job-browser" });
      const submit = vi.fn<Submit>(async () => true);
      const showStatus = vi.fn();
      await render({ messages: [NOTICE, failed], submit, showStatus });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(showStatus).toHaveBeenCalledWith("Open the browser from Octo's message to try again.", "warning", 4000);
    });
  });

  // Octo's own hand-back shows a one-line notice in the person's place
  // ("Octo continued in the chat"); what it sent was Studio's words with its
  // claim on the browser turn. Sent again as an ordinary message, the notice
  // reached Octo as the person's request, with nothing the browser turn found
  // and no skill chosen from what they asked.
  describe("a failed run of a hand-back", () => {
    const HAND_BACK = createMessage({
      id: "hand-back-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: "Octo continued in the chat",
      timestamp: 1,
      metadata: {
        runId: "run-hand-back",
        prompt_metadata: {
          clientMessageId: "browser-build-request:job-browser-turn",
          displayContent: "Octo continued in the chat",
          agentSelection: { active: ["octo"], mentions: ["octo"] },
          browserHandBack: { version: 1, browserJobId: "job-browser-turn", cardJobId: "job-routed", findingCount: 0 },
        },
      },
    });
    const SAVE_REFUSED =
      'Workspace sync failed: workspace lease acquire failed (403 Forbidden): {"message":"legacy job token is not allowed to mutate this workspace scope"}';

    it("sends the hand-back again, never the notice as the person's message", async () => {
      const failed = failure("failure-h", SAVE_REFUSED, 2, { jobId: "job-hand-back", runId: "run-hand-back" });
      const submit = vi.fn<Submit>(async () => true);
      const resendBrowserRequest = vi.fn(async (_prompt: ChatMessage, metadata: Record<string, unknown>) => {
        const sent = { id: "resend-h", metadata: { ...metadata, clientMessageId: "client-resend-h" } };
        rememberPromptSentFromThisPage(sent);
        recordRunsStartedByPromptSentFromThisPage(sent, ["job-resend-h"]);
        return true;
      });
      await render({ messages: [HAND_BACK, failed], submit, resendBrowserRequest });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(resendBrowserRequest).toHaveBeenCalledExactlyOnceWith(HAND_BACK, { retryOfMessageId: "failure-h" });
      expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
    });

    // The controller refuses a hand-back once someone wrote after its browser
    // turn, once that turn is over half an hour old, or to anyone but the
    // person who ran it, and nothing Try again sends changes that. One plain
    // line says what to do instead, and Try again goes; it never reads
    // Retried, since nothing was sent.
    it("says plainly what to do instead, and withdraws Try again, when the hand-back did not go out", async () => {
      const failed = failure("failure-h", SAVE_REFUSED, 2, { jobId: "job-hand-back", runId: "run-hand-back" });
      const submit = vi.fn<Submit>(async () => true);
      const showStatus = vi.fn();
      await render({ messages: [HAND_BACK, failed], submit, showStatus, resendBrowserRequest: vi.fn(async () => false) });
      expect(latest?.isRetryWithdrawn?.(failed)).toBe(false);
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(showStatus).toHaveBeenCalledExactlyOnceWith(
        "Octo can't try this again from here. Ask Octo to continue instead.",
        "warning",
        6000,
      );
      expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
      expect(latest?.isRetryWithdrawn?.(failed)).toBe(true);
    });

    // A browser card's task or a press of Let Octo continue that did not go
    // out keeps its Try again, as before: the card shows its own reason.
    it("keeps Try again for a card's task that did not go out", async () => {
      const failed = failure("failure-c", SAVE_REFUSED, 2, { jobId: "job-card-turn", runId: "run-card-turn" });
      const card = createMessage({
        id: "card-1",
        role: "user",
        authorId: CURRENT_USER_ID,
        content: "Octo opened Instafy's browser",
        timestamp: 1,
        metadata: { runId: "run-card-turn", prompt_metadata: { browserRequestOf: "job:job-1" } },
      });
      const showStatus = vi.fn();
      await render({ messages: [card, failed], submit: vi.fn<Submit>(async () => true), showStatus,
        resendBrowserRequest: vi.fn(async () => false) });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(showStatus).not.toHaveBeenCalled();
      expect(latest?.isRetryWithdrawn?.(failed)).toBe(false);
    });

    it("never resends the notice where the panel cannot send a hand-back", async () => {
      const failed = failure("failure-h", SAVE_REFUSED, 2, { jobId: "job-hand-back", runId: "run-hand-back" });
      const submit = vi.fn<Submit>(async () => true);
      const showStatus = vi.fn();
      await render({ messages: [HAND_BACK, failed], submit, showStatus });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(showStatus).toHaveBeenCalledWith(
        "Octo can't try this again from here. Ask Octo to continue instead.",
        "warning",
        6000,
      );
    });
  });

  // The chat shows a press of Let Octo continue as the button's words; the
  // turn got the whole continuation prompt, aimed at the chat's page. Sent
  // again as an ordinary message, those words reached Octo alone, as a chat
  // turn with no page and without the prompt's "do not … repeat any values I
  // may have entered".
  describe("a failed run of Let Octo continue", () => {
    const PRESSED = createMessage({
      id: "continue-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: LET_OCTO_CONTINUE,
      timestamp: 1,
      metadata: {
        clientMessageId: "client-continue-1",
        client: { sessionId: CHAT_CLIENT_SESSION_ID, userId: CURRENT_USER_ID },
        browserTransport: "shared",
        browserRuntimeId: "shared-runtime-1",
        browserPageId: "page-1",
        displayContent: LET_OCTO_CONTINUE,
        dispatchContent: BROWSER_HUMAN_INPUT_CONTINUE_PROMPT,
      },
    });
    beforeEach(() => {
      rememberPromptSentFromThisPage(PRESSED);
      recordRunsStartedByPromptSentFromThisPage(PRESSED, ["job-continue"]);
    });

    it("presses it again through the browser, never sending the button's words as a prompt", async () => {
      const failed = failure("failure-c", MISSING_FINAL_MESSAGE, 2, { jobId: "job-continue" });
      const submit = vi.fn<Submit>(async () => true);
      const resendBrowserRequest = vi.fn(async (_prompt: ChatMessage, metadata: Record<string, unknown>) => {
        const sent = { id: "resend-c", metadata: { ...metadata, clientMessageId: "client-resend-c" } };
        rememberPromptSentFromThisPage(sent);
        recordRunsStartedByPromptSentFromThisPage(sent, ["job-resend-c"]);
        return true;
      });
      await render({ messages: [PRESSED, failed], submit, resendBrowserRequest });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(resendBrowserRequest).toHaveBeenCalledExactlyOnceWith(PRESSED, { retryOfMessageId: "failure-c" });
      expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
    });

    it("says to open the browser where no browser handoff is available", async () => {
      const failed = failure("failure-c", MISSING_FINAL_MESSAGE, 2, { jobId: "job-continue" });
      const submit = vi.fn<Submit>(async () => true);
      const showStatus = vi.fn();
      await render({ messages: [PRESSED, failed], submit, showStatus });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
      expect(showStatus).toHaveBeenCalledWith("Open the browser to try again.", "warning", 4000);
    });

    it("reads a press stored before a reload, whose prompt metadata is nested", () => {
      expect(isLetOctoContinuePrompt(PRESSED)).toBe(true);
      expect(isLetOctoContinuePrompt(createMessage({
        role: "user",
        content: LET_OCTO_CONTINUE,
        metadata: { promptMetadata: { displayContent: LET_OCTO_CONTINUE, dispatchContent: BROWSER_HUMAN_INPUT_CONTINUE_PROMPT } },
      }))).toBe(true);
      // Typed by the person, or Octo's own words: not a press.
      expect(isLetOctoContinuePrompt(createMessage({ role: "user", content: LET_OCTO_CONTINUE }))).toBe(false);
      expect(isLetOctoContinuePrompt({ ...PRESSED, role: "assistant" })).toBe(false);
    });
  });

  // The controller starts a goal's next step in its owner's name, in words of
  // Instafy's own. Try again sent those as the person's message, in a chat
  // whose goal the failure had already stopped.
  describe("a failed step of a goal", () => {
    const STEP = createMessage({
      id: "step-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: "Continuing the goal: Tidy up the site header",
      timestamp: 1,
      metadata: {
        runId: "run-step",
        prompt_metadata: { goalContinuation: { goalId: "goal-1", turn: 2, source: "controller" } },
      },
    });
    const failed = failure("failure-g", MISSING_FINAL_MESSAGE, 2, { jobId: "job-step", runId: "run-step" });

    it.each(["blocked", "paused", "active"] as const)("goes on with a goal that is %s, never sending the step's words", async (status) => {
      const submit = vi.fn<Submit>(async () => true);
      await render({ messages: [STEP, failed], submit, goal: { id: "goal-1", status } });
      expect(latest?.canRetryPrompt?.(failed)).toBe(true);

      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        { message: "/goal resume", editorState: null, metadata: { retryOfMessageId: "failure-g" } },
        expect.objectContaining({ automatic: false }),
      );
      expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
    });

    it.each([
      ["is done", { id: "goal-1", status: "completed" }],
      ["was canceled", { id: "goal-1", status: "canceled" }],
      ["was cleared", null],
      ["made way for another", { id: "goal-2", status: "active" }],
    ] as const)("offers no Try again once the goal %s", async (_state, goal) => {
      const submit = vi.fn<Submit>(async () => true);
      await render({ messages: [STEP, failed], submit, goal });
      expect(latest?.canRetryPrompt?.(failed)).toBe(false);

      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
    });
  });

  it("retires the card when the resend was queued behind a busy agent", async () => {
    // The agent is still running another turn, so the submit path queues the
    // resend instead of sending it. It goes out later; a second press must not
    // queue a second copy.
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const submit = queueingSubmit();
    await render({ messages: [PROMPT, failed], submit, isAssistantTyping: true });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(latest?.pendingRetryKey).toBeNull();
    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps Try again when the resend was refused", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const submit = vi.fn().mockResolvedValue(false);
    await render({ messages: [PROMPT, failed], submit });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(latest?.pendingRetryKey).toBeNull();
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
  });

  it("keeps Try again when the resend's dispatch failed", async () => {
    // The submit path appended the resend (with its link to the failure) and
    // an error row, and resolved: the prompt never went out.
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const sent: ChatMessage[] = [];
    const submit = sendingSubmit({ dispatchFails: true, onSend: (localCopy) => sent.push(localCopy) });
    await render({ messages: [PROMPT, failed], submit });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);

    await render({ messages: [PROMPT, failed, ...sent, dispatchErrorRow()], submit });
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]).toMatchObject({
      message: "Build me a landing page",
      metadata: { retryOfMessageId: "failure-1" },
    });
  });

  it("does not read a resend whose dispatch failed as a retry after a remount", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const sent: ChatMessage[] = [];
    const submit = sendingSubmit({ dispatchFails: true, onSend: (localCopy) => sent.push(localCopy) });
    await render({ messages: [PROMPT, failed], submit });
    await act(async () => {
      await latest?.requestRetry(failed);
    });

    // Switching tabs remounts the panel; the local copy is still listed.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await render({ messages: [PROMPT, failed, ...sent, dispatchErrorRow()], submit });
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
  });

  it("makes the cards ask again once a resend's dispatch failed", async () => {
    // The cards memoize isRetrySuperseded's answer. The local copy shows up
    // while the dispatch is in flight; when it fails, the same error was
    // shown moments ago, so no new error row changes the message list.
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    let finishSubmit: (() => void) | null = null;
    const metadata = { retryOfMessageId: "failure-1", clientMessageId: "client-resend-1" };
    const localCopy = createMessage({
      id: "resend-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: PROMPT.content,
      timestamp: Date.now(),
      metadata,
    });
    const submit = vi.fn<Submit>(
      () =>
        new Promise<boolean>((resolve) => {
          rememberPromptSentFromThisPage(localCopy);
          finishSubmit = () => {
            recordSendFailedForPromptSentFromThisPage({ metadata });
            resolve(true);
          };
        }),
    );
    await render({ messages: [PROMPT, failed], submit });
    await act(async () => {
      void latest?.requestRetry(failed);
    });
    await render({ messages: [PROMPT, failed, localCopy], submit });
    const whileInFlight = latest?.isRetrySuperseded;
    expect(whileInFlight?.(failed)).toBe(true);

    await act(async () => {
      finishSubmit?.();
    });
    expect(latest?.pendingRetryKey).toBeNull();
    expect(latest?.isRetrySuperseded).not.toBe(whileInFlight);
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
  });

  it("does not also resend automatically a card retried by hand while the panel read busy", async () => {
    // The failure lands before the run update clears the typing state, so
    // the person's Try again goes into the busy agent's send queue and is not
    // in the message list. Then the panel reads idle.
    const queued = queueingSubmit();
    await render({ messages: [PROMPT], submit: queued, isAssistantTyping: true });
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    await render({ messages: [PROMPT, failed], submit: queued, isAssistantTyping: true });
    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(queued).toHaveBeenCalledTimes(1);

    const submit = sendingSubmit();
    await render({ messages: [PROMPT, failed], submit, isAssistantTyping: false });
    expect(submit).not.toHaveBeenCalled();
    expect(latest?.autoRetryingKey).toBeNull();
    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
  });

  it("does not resend automatically after a remount a card retried by hand whose queued copy has not loaded", async () => {
    const queued = queueingSubmit();
    await render({ messages: [PROMPT], submit: queued, isAssistantTyping: true });
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    await render({ messages: [PROMPT, failed], submit: queued, isAssistantTyping: true });
    await act(async () => {
      await latest?.requestRetry(failed);
    });

    // Switching tabs remounts the panel: its history loads after mount and
    // the send queue has not loaded yet.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    const submit = sendingSubmit();
    await render({ messages: [], submit, queuedSends: [] });
    await render({ messages: [PROMPT, failed], submit, queuedSends: [] });
    expect(submit).not.toHaveBeenCalled();
    expect(latest?.autoRetryingKey).toBeNull();
  });

  it("resends the prompt that started a steered run, not the steer", async () => {
    // The controller stores a steer with the steered run's id, after the
    // prompt that started the run.
    const client = { sessionId: CHAT_CLIENT_SESSION_ID, userId: CURRENT_USER_ID };
    const prompt = createMessage({
      id: "prompt-stored",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: "Build the pricing page",
      timestamp: Date.now() - 60_000,
      metadata: { runId: "run-1", prompt_metadata: { clientMessageId: "cm-a", client } },
    });
    const steer = createMessage({
      id: "steer-1",
      role: "user",
      authorId: CURRENT_USER_ID,
      content: "Also make the header blue",
      timestamp: Date.now() - 30_000,
      metadata: {
        runId: "run-1",
        clientMessageId: "cm-steer",
        sendIntent: { mode: "steer", jobId: "job-1", state: "applied" },
      },
    });
    const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 59_000, { runId: "run-1" });
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    await render({ messages: [prompt, steer, failed], submit });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0].message).toBe("Build the pricing page");
  });

  it.each([
    ["build", "@build Fix totals.js"],
    ["review", "@review check the result."],
  ])("retries only %s, even when a teammate wrote between the prompt and the failure", async (handle, expected) => {
    const prompt = {
      ...PROMPT, promptId: "prompt-1", content: "@build Fix totals.js, then @review check the result.",
      metadata: { runId: "run-build", agentSelection: { active: ["octo"], mentions: ["build", "review"] } },
    };
    const note = { ...PROMPT, id: "note", promptId: "prompt-2", authorId: "someone-else", content: "Another message" };
    const failed = failure("failure-1", "AI busy", 2);
    failed.promptId = "prompt-1";
    failed.metadata = { ...failed.metadata, runId: `run-${handle}`, agent: { handle } };
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    await render({ messages: [prompt, note, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(true);
    await act(async () => {
      await Promise.all([latest?.requestRetry(failed), latest?.requestRetry(failed)]);
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: expected, targetAgentHandles: [handle], editorState: null, metadata: { retryOfMessageId: failed.id },
    }, expect.anything());
  });

  it.each([
    ["@build and @review fix this.", "AI busy", CURRENT_USER_ID],
    ["@build try A then @review try B then @build report.", "AI busy", CURRENT_USER_ID],
    ["@build fix it.", "persistent_request_limit", CURRENT_USER_ID],
    ["@build fix it.", "AI busy", "teammate"],
  ])("doesn't replay an ambiguous, spent or other person's task %s", async (content, error, authorId) => {
    const prompt = { ...PROMPT, authorId, content, metadata: { agentSelection: {
      mentions: content.includes("@review") ? ["build", "review"] : ["build"],
    } } };
    const failed = failure("failure-1", error, 2);
    failed.metadata = { ...failed.metadata, agent: { handle: "build" } };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  it("pins a follow-up to the original agent as the sticky recipient changes, or declines if it left", async () => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.metadata = { ...failed.metadata, agent: { handle: "build" } };
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    const resolvePromptAgentTargets = vi.fn(() => ({ targetHandles: ["review"] }));
    const props = { messages: [PROMPT, failed], submit, resolvePromptAgentTargets };
    await render({ ...props, mentionableAgentHandles: ["review"] });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    await render({ ...props, mentionableAgentHandles: ["review", "build"] });
    await act(async () => latest?.requestRetry(failed));
    expect(resolvePromptAgentTargets).toHaveBeenCalledWith(PROMPT.content, { updateSticky: false });
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: `@build ${PROMPT.content}`, targetAgentHandles: ["build"],
    }), expect.anything());
  });

  it("never treats an intervening local note as the owner or retry source of an unmatched failure", async () => {
    const failed = failure("failure-1", "AI busy", 2, { jobId: "job-other", runId: "run-other" });
    const submit = vi.fn<Submit>();
    const note = { ...PROMPT, metadata: { jobId: "job-other" } };
    await render({ messages: [note, failed], submit });
    expect(latest?.turnEngineOwnerOf?.(failed)).toBeNull();
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  it("finds the locally dispatched prompt before its stored copy arrives even if someone else wrote meanwhile", async () => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.promptId = "pending";
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    const note = { ...PROMPT, id: "note", authorId: "user-2", content: "Unrelated note", metadata: null };
    await render({ messages: [PROMPT, note, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(true);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: PROMPT.content }), expect.anything());
  });

  it("recovers the owner's research question as editable text without sending or inviting again", async () => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.promptId = "linked";
    failed.metadata = { ...failed.metadata, evidenceCheck: "answer", agent: { handle: "build" } };
    const prompt = { ...PROMPT, promptId: "linked", content: "@build Which offer is worth testing?",
      metadata: { agentSelection: { mentions: ["build"] } } };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    expect(latest?.retryInputOf?.(failed)?.draft).toBe(prompt.content);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
    await render({ messages: [{ ...prompt, authorId: "teammate" }, failed], submit });
    expect(latest?.retryInputOf?.(failed)).toBeNull();
  });

  it("blocks one-tap resend and draft restoration when the original send required runtime placement", async () => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.promptId = "linked";
    const prompt = { ...PROMPT, promptId: "linked", metadata: { runtimePlacementRequired: true } };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    const recovery = latest?.retryInputOf?.(failed);
    expect(recovery?.guidance).toBe("Ask your agent to retry with the same machine requirements.");
    expect(recovery?.draft).toBeUndefined();
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    [{ attachments: [{ path: "picture.png" }] }, "Reattach", true],
    [{ replyContext: { messageId: "reply", selectedText: "here" } }, "Select", true],
    [{ undoTargetMessageId: "other" }, "original message", false],
    [{ agentReview: { sourceMessageId: "a", mode: "review", requireDifferentAi: true } }, "review again", false],
    [{ agentReview: { sourceMessageId: "b", mode: "feedback" } }, "review again", false],
    [{ browserPageId: "page" }, "browser page", false],
    [{ dispatchContent: "Extra instructions" }, "original action", false],
  ] as const)("never drops the prompt inputs %j from a manual retry", async (input, guidance, restore) => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.promptId = "linked";
    const prompt = { ...PROMPT, promptId: "linked", metadata: { prompt_metadata: input } };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    const recovery = latest?.retryInputOf?.(failed);
    expect(recovery?.guidance).toContain(guidance);
    expect(recovery?.draft).toBe(restore ? prompt.content : undefined);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  const review = {
    sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    targetAgentId: "11111111-2222-4333-8444-555555555555",
    mode: "review", requireDifferentAi: true,
  } as const;
  const feedback = { sourceMessageId: review.sourceMessageId, targetAgentId: review.targetAgentId, mode: "feedback" };
  const independent = { ...review, mode: "request" } as const;

  it("keeps a placed review on the machine-specific recovery path", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    failed.metadata = { ...failed.metadata, agent: { id: review.targetAgentId, handle: "checker" } };
    const prompt = { ...PROMPT, content: "@checker Review the patch.", metadata: {
      runtimePlacementRequired: true, prompt_metadata: { agentReview: review },
    } };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    expect(latest?.retryInputOf?.(failed)).toEqual({
      guidance: "Ask your agent to retry with the same machine requirements.", draft: undefined,
    });
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves the original resource on an editable retry (stored %s)", async stored => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    failed.metadata = { ...failed.metadata, agent: { id: review.targetAgentId, handle: "checker" } };
    const artifactContext = { kind: "model", path: "house.glb", yaw: 90, scalePercent: 120, blobOid: "a".repeat(40) };
    const artifactAwareness = { mode: "auto", open: [{ kind: "file", path: "plan.md" }] };
    const input = { reviewOfMessageId: review.sourceMessageId, artifactContext, artifactAwareness };
    const prompt = { ...PROMPT, content: "@checker Review this model.", metadata: stored ? { prompt_metadata: input } : input };
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    await render({ messages: [prompt, failed], submit });
    await act(async () => latest?.requestRetry(failed));
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: prompt.content, targetAgentHandles: ["checker"], editorState: null,
      metadata: { retryOfMessageId: failed.id, ...input },
    }, expect.objectContaining({ automatic: false }));
  });

  it("retries ordinary editable review text with only its source link", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    failed.metadata = { ...failed.metadata, agent: { id: review.targetAgentId, handle: "checker" } };
    const prompt = { ...PROMPT, content: "@checker Review and fix.", metadata: {
      prompt_metadata: { reviewOfMessageId: review.sourceMessageId },
    } };
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    await render({ messages: [prompt, failed], submit });
    await act(async () => latest?.requestRetry(failed));
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: prompt.content, targetAgentHandles: ["checker"], editorState: null,
      metadata: { retryOfMessageId: failed.id, reviewOfMessageId: review.sourceMessageId },
    }, expect.objectContaining({ automatic: false }));
  });

  it.each([
    [{ agentReview: review }, review],
    [{ agentReview: independent }, independent],
    [{ prompt_metadata: { agentReview: review, execution_mode: "plan_only", other: "private" } }, review],
    [{ promptMetadata: { agentReview: feedback } }, feedback],
  ] as const)("retries an intact, targeted review or feedback only when requested, preserving its requirements %j", async (metadata, expected) => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    failed.metadata = { ...failed.metadata, agent: { id: review.targetAgentId, handle: "checker" } };
    const prompt = { ...PROMPT, content: "@checker Check the accounting fix.", metadata };
    const submit = vi.fn<Submit>().mockResolvedValue(true);
    await render({ messages: [prompt], submit });
    await render({ messages: [prompt, failed], submit });
    expect(submit).not.toHaveBeenCalled();
    expect(latest?.canRetryPrompt?.(failed)).toBe(true);
    await act(async () => latest?.requestRetry(failed));
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: prompt.content, targetAgentHandles: ["checker"], editorState: null,
      metadata: { retryOfMessageId: failed.id, agentReview: expected },
    }, expect.objectContaining({ automatic: false }));
  });

  it.each([
    { agentReview: { ...review, targetAgentId: undefined } },
    { agentReview: { ...independent, requireDifferentAi: false } },
    { agentReview: { ...review, targetAgentId: "broken" } },
    { agentReview: { ...review, requireDifferentAi: "true" } },
    { agentReview: { ...review, targetAgentId: review.sourceMessageId } },
    { agentReview: review, prompt_metadata: { agentReview: feedback } },
    { agentReview: review, prompt_metadata: { attachments: [{ path: "private.png" }] } },
    { promptMetadata: { agentReview: feedback }, replyContext: { selectedText: "private" } },
    { agentReview: review, browserPageId: "browser" },
  ])("blocks invalid, retargeted or mixed review retries instead of dropping requirements %j", async (metadata) => {
    const failed = failure("failure-1", "AI busy", 2);
    failed.metadata = { ...failed.metadata, agent: { id: review.targetAgentId, handle: "checker" } };
    const prompt = { ...PROMPT, content: "@checker Check the accounting fix.", metadata };
    const submit = vi.fn<Submit>();
    await render({ messages: [prompt, failed], submit });
    expect(latest?.canRetryPrompt?.(failed)).toBe(false);
    expect(latest?.retryInputOf?.(failed)?.draft).toBeUndefined();
    await act(async () => latest?.requestRetry(failed));
    expect(submit).not.toHaveBeenCalled();
  });

  it("says so instead of sending when the original prompt is gone", async () => {
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    const submit = vi.fn().mockResolvedValue(true);
    const showStatus = vi.fn();
    await render({ messages: [failed], submit, showStatus });

    await act(async () => {
      await latest?.requestRetry(failed);
    });
    expect(submit).not.toHaveBeenCalled();
    expect(showStatus).toHaveBeenCalledWith(
      "Couldn't find the original message to send again.",
      "warning",
      4000,
    );
  });

  it("reads a retry stored before a reload", async () => {
    const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 2);
    const resend = createMessage({
      id: "user-2",
      role: "user",
      content: "Build me a landing page",
      timestamp: 3,
      metadata: { retryOfMessageId: "failure-1" },
    });
    await render({ messages: [PROMPT, failed, resend], submit: vi.fn().mockResolvedValue(true) });

    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
  });

  it("reads a resend still waiting in a send queue after a reload", async () => {
    // The resend was queued behind a busy agent, then the page reloaded: the
    // message list does not have it yet, but both queues keep the metadata it
    // was queued with.
    const queuedMetadata = {
      retryOfMessageId: "failure-1",
      agentSelection: { active: ["octo"], mentions: [] },
    };
    const serverItem = mapServerSendQueueEntryToQueuedItem({
      id: "entry-1",
      conversationId: "controller-conversation-1",
      status: "queued",
      queuePosition: 1,
      targetAgentHandles: ["octo"],
      message: buildServerSendQueuePromptBody({
        message: "Build me a landing page",
        targetAgentHandles: ["octo"],
        metadata: queuedMetadata,
      }),
      errorMessage: null,
      createdAt: "2026-10-01T12:00:00.000Z",
      dispatchedAt: null,
    });
    writeChatSendQueue("retry-queue-test", [
      {
        id: "local-1",
        message: "Build me a landing page",
        editorState: null,
        createdAt: Date.now(),
        targetAgentHandles: ["octo"],
        browserPageTarget: null,
        browserLaunchMode: null,
        metadata: queuedMetadata,
      },
    ]);
    const localItems = readChatSendQueue("retry-queue-test");
    window.localStorage.removeItem("retry-queue-test");

    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    for (const queuedSends of [[serverItem!], localItems]) {
      const submit = vi.fn().mockResolvedValue(true);
      await render({ messages: [PROMPT, failed], queuedSends, submit });

      expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).not.toHaveBeenCalled();
    }
    // A queued send for something else does not count.
    await render({
      messages: [PROMPT, failed],
      queuedSends: [{ metadata: { agentSelection: { active: ["octo"], mentions: [] } } }],
      submit: vi.fn().mockResolvedValue(true),
    });
    expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
  });

  it("carries only the original open views for an automatic resend without a primary view", async () => {
    const submit = sendingSubmit();
    const artifactAwareness = { mode: "auto", open: [{ kind: "file", path: "instructions.md" }] };
    const prompt = { ...PROMPT, metadata: { ...PROMPT.metadata, prompt_metadata: { artifactAwareness, unrelated: "private" } } };
    await render({ messages: [prompt], submit });
    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    await render({ messages: [prompt, failed], submit });
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      message: prompt.content, editorState: null,
      metadata: { retryOfMessageId: failed.id, retryAutomatic: true, artifactAwareness },
    }, expect.objectContaining({ automatic: true }));
  });

  it("links an automatic resend to its failure too", async () => {
    const submit = sendingSubmit();
    await render({ messages: [PROMPT], submit });

    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    await render({ messages: [PROMPT, failed], submit });

    // Sent as an automatic send, which leaves the composer and browser alone.
    expect(submit).toHaveBeenCalledWith(
      {
        message: "Build me a landing page",
        editorState: null,
        // Marked as Instafy's own resend, so the chat folds it into one turn.
        metadata: { retryOfMessageId: "failure-1", retryAutomatic: true },
      },
      expect.objectContaining({ automatic: true }),
    );
    expect(latest?.autoRetryingKey).toBe("failure-1");
    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
  });

  it("keeps the automatic indicator when the automatic resend was queued", async () => {
    const submit = queueingSubmit();
    await render({ messages: [PROMPT], submit });

    const failed = failure("failure-1", MISSING_FINAL_MESSAGE, 2);
    await render({ messages: [PROMPT, failed], submit });

    expect(submit).toHaveBeenCalledTimes(1);
    // A copy waits in the queue: no manual Try again next to it.
    expect(latest?.autoRetryingKey).toBe("failure-1");
    expect(latest?.isRetrySuperseded?.(failed)).toBe(true);
  });

  it("exposes the rate limit countdown and its Cancel", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    await render({ messages: [PROMPT], submit });

    const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 2);
    await render({ messages: [PROMPT, failed], submit });
    expect(latest?.scheduledAutoRetry?.key).toBe("failure-1");

    await act(async () => {
      latest?.cancelAutoRetry?.("failure-1");
    });
    expect(latest?.scheduledAutoRetry).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  describe("with a countdown", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    it("sends once under StrictMode, through re-renders and the resend's echo", async () => {
      let resolveSubmit: ((sent: boolean) => void) | null = null;
      const submit = vi.fn<Submit>(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSubmit = resolve;
          }),
      );
      const renderStrict = async (messages: ChatMessage[]) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <Harness messages={messages} submit={submit} />
            </StrictMode>,
          );
        });
      };
      await renderStrict([PROMPT]);
      const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 2);
      await renderStrict([PROMPT, failed]);
      await renderStrict([PROMPT, failed]);
      await advance(20_000);
      expect(submit).toHaveBeenCalledTimes(1);

      await renderStrict([PROMPT, failed]);
      await act(async () => {
        resolveSubmit?.(true);
      });
      const echoed = createMessage({
        id: "user-echo",
        role: "user",
        authorId: CURRENT_USER_ID,
        content: "Build me a landing page",
        timestamp: Date.now(),
        metadata: { prompt_metadata: { retryOfMessageId: "failure-1" } },
      });
      // The resend fails the same way: no second automatic send.
      await renderStrict([PROMPT, failed, echoed, failure("failure-2", PROVIDER_RATE_LIMITED, 30_000)]);
      await advance(60_000);
      expect(submit).toHaveBeenCalledTimes(1);
    });

    for (const [kind, text] of [
      ["a rate limit", PROVIDER_RATE_LIMITED],
      ["a missing reply", MISSING_FINAL_MESSAGE],
    ] as const) {
      describe(`when ${kind} fails a run while a note was sent`, () => {
        // "Build the pricing page" started a run. While it ran, the person
        // wrote to a teammate in the shared chat; group participation kept
        // the agents silent, so the note was only recorded and started no
        // run. Then the pricing page's run failed.
        const PRICING_JOB_ID = "job-pricing";
        const PRICING_RUN_ID = "run-pricing";
        const client = { sessionId: CHAT_CLIENT_SESSION_ID, userId: CURRENT_USER_ID };
        const agentSelection = { active: ["octo"], mentions: [] };

        function sentHere(message: ChatMessage, runIds: string[]) {
          rememberPromptSentFromThisPage(message);
          recordRunsStartedByPromptSentFromThisPage(message, runIds);
          return message;
        }

        async function failWhileNoteWasSent(submit: Submit, { stored }: { stored: boolean }) {
          const localPricing = sentHere(
            createMessage({
              id: "p1",
              role: "user",
              authorId: CURRENT_USER_ID,
              content: "Build the pricing page",
              timestamp: Date.now() - 60_000,
              metadata: { client, clientMessageId: "cm-p1", agentSelection },
            }),
            [PRICING_RUN_ID, PRICING_JOB_ID],
          );
          // The controller's copy names the run the prompt started.
          const pricing = stored
            ? createMessage({
                ...localPricing,
                id: "p1-stored",
                metadata: {
                  runId: PRICING_RUN_ID,
                  prompt_metadata: { client, clientMessageId: "cm-p1", agentSelection },
                },
              })
            : localPricing;
          const note = sentHere(
            createMessage({
              id: "p2",
              role: "user",
              authorId: CURRENT_USER_ID,
              content: "Sam, the staging link is in the doc",
              timestamp: Date.now() - 30_000,
              metadata: {
                client,
                clientMessageId: "cm-p2",
                agentSelection,
                groupParticipation: { decision: "silent" },
                groupParticipationPreflight: { status: "resolved" },
              },
            }),
            [],
          );
          await render({ messages: [pricing], submit });
          await render({ messages: [pricing], submit, isAssistantTyping: true });
          await render({ messages: [pricing, note], submit, isAssistantTyping: true });
          const failed = failure("f1", text, 59_000, {
            jobId: PRICING_JOB_ID,
            runId: PRICING_RUN_ID,
          });
          await render({ messages: [pricing, note, failed], submit });
          await advance(25_000);
          return failed;
        }

        it("never resends the note in place of the prompt", async () => {
          const submit = sendingSubmit();
          // The pricing page's stored copy has not arrived, so the nearest
          // user message before the failure is the note, which started no run.
          const failed = await failWhileNoteWasSent(submit, { stored: false });

          expect(submit).not.toHaveBeenCalled();
          expect(latest?.scheduledAutoRetry).toBeNull();
          expect(latest?.autoRetryingKey).toBeNull();
          // Nothing was resent, so the card keeps its Try again.
          expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
        });

        it("resends the prompt whose run failed", async () => {
          const submit = sendingSubmit();
          await failWhileNoteWasSent(submit, { stored: true });

          expect(submit).toHaveBeenCalledTimes(1);
          expect(submit).toHaveBeenCalledWith(
            {
              message: "Build the pricing page",
              editorState: null,
              metadata: { retryOfMessageId: "f1", retryAutomatic: true },
            },
            expect.objectContaining({ automatic: true }),
          );
        });
      });

      it(`clears the automatic state when the resend of ${kind} started no run`, async () => {
        // Group participation only recorded the resend: no run will finish to
        // settle "Trying again automatically".
        const submit = sendingSubmit({ startsRun: false });
        await render({ messages: [PROMPT], submit });
        const failed = failure("failure-1", text, 2);
        await render({ messages: [PROMPT, failed], submit });
        await advance(25_000);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(latest?.autoRetryingKey).toBeNull();
        // The prompt was sent again, so the card reads Retried.
        expect(latest?.isRetrySuperseded?.(failed)).toBe(true);

        const resent = createMessage({
          id: "resend-1",
          role: "user",
          authorId: CURRENT_USER_ID,
          content: PROMPT.content,
          timestamp: Date.now(),
          metadata: { retryOfMessageId: "failure-1", groupParticipation: { decision: "silent" } },
        });
        await render({ messages: [PROMPT, failed, resent], submit });
        await advance(30 * 60_000);
        expect(latest?.autoRetryingKey).toBeNull();
        expect(submit).toHaveBeenCalledTimes(1);
      });

      it(`keeps Try again when the automatic resend of ${kind} failed to dispatch`, async () => {
        const submit = sendingSubmit({ dispatchFails: true });
        await render({ messages: [PROMPT], submit });
        const failed = failure("failure-1", text, 2);
        await render({ messages: [PROMPT, failed], submit });
        await advance(25_000);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(latest?.autoRetryingKey).toBeNull();
        // The prompt never went out, so the card offers Try again, not Retried.
        expect(latest?.isRetrySuperseded?.(failed)).toBe(false);
      });

      it(`never resends ${kind} where the cards cannot show it, such as the read-only run trace`, async () => {
        const submit = sendingSubmit();
        await render({ messages: [PROMPT], submit, autoRetryEnabled: false });
        const failed = failure("failure-1", text, 2);
        await render({ messages: [PROMPT, failed], submit, autoRetryEnabled: false });
        expect(latest?.scheduledAutoRetry).toBeNull();
        await advance(60_000);
        expect(submit).not.toHaveBeenCalled();
        expect(latest?.autoRetryingKey).toBeNull();
      });
    }

    it("drops a running countdown when the panel switches to the run trace", async () => {
      const submit = sendingSubmit();
      await render({ messages: [PROMPT], submit });
      const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 2);
      await render({ messages: [PROMPT, failed], submit });
      expect(latest?.scheduledAutoRetry?.key).toBe("failure-1");

      // The same panel now shows the run trace, which has no countdown or Cancel.
      await render({ messages: [PROMPT, failed], submit, autoRetryEnabled: false });
      expect(latest?.scheduledAutoRetry).toBeNull();
      await advance(60_000);
      expect(submit).not.toHaveBeenCalled();

      // Back in the chat, the countdown does not start again; Try again stays.
      await render({ messages: [PROMPT, failed], submit });
      expect(latest?.scheduledAutoRetry).toBeNull();
      await advance(60_000);
      expect(submit).not.toHaveBeenCalled();
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[1]).toMatchObject({ automatic: false });
    });

    it("after Cancel, the manual Try again sends exactly once", async () => {
      const submit = vi.fn<Submit>().mockResolvedValue(true);
      await render({ messages: [PROMPT], submit });
      const failed = failure("failure-1", PROVIDER_RATE_LIMITED, 2);
      await render({ messages: [PROMPT, failed], submit });
      expect(latest?.scheduledAutoRetry?.key).toBe("failure-1");

      await act(async () => {
        latest?.cancelAutoRetry?.("failure-1");
      });
      await advance(60_000);
      expect(submit).not.toHaveBeenCalled();

      await act(async () => {
        await latest?.requestRetry(failed);
      });
      await act(async () => {
        await latest?.requestRetry(failed);
      });
      await advance(60_000);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[1]).toMatchObject({ automatic: false });
    });
  });
});
