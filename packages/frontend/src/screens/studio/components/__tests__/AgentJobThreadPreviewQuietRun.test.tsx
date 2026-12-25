// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isUnreadEligibleAssistantMessage } from "../../../../conversations/unreadCount";
import type { ChatMessage } from "../../types";
import { AgentJobThreadPreviewLayout } from "../AgentJobThreadPreviewLayout";
import {
  collapseLifecycleMessages,
  shouldDisplayChatMessage,
  synthesizeAgentJobThreadMessages,
} from "../chatMessagePresentation";
import { useAgentJobThreadPreviewState } from "../useAgentJobThreadPreviewState";

// An automation that notifies only when there is something to report
// (docs/Automations.md) ends a run that had nothing with a line that is no
// message of its own: `details.kind` nothing_to_report (runtime-controller
// `end_quiet_run_with`). Without that line its steps went on as "Thinking…",
// then as "Status unavailable" for good, and a run that took none left its
// prompt alone, with no sign of what became of it (a local test, Dec 24).

const JOB_ID = "4b6f0a1c-2d3e-4f50-8a1b-2c3d4e5f6a7b";
const WORDS = "The lockfile is the same as last week.";

vi.mock("../../../../conversations/ConversationsProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../conversations/ConversationsProvider")>()),
  useConversations: () => ({ activeConversation: null, conversations: [] }),
}));

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({ runs: {} }),
}));

function MessageContent({ content }: { content: string }) {
  return <div data-testid="message-content">{content}</div>;
}

function Row({ message }: { message: ChatMessage }) {
  const state = useAgentJobThreadPreviewState({ message, projectId: "project-1" });
  return state ? (
    <AgentJobThreadPreviewLayout
      {...state}
      branchThreads={[]}
      onOpenBranchThread={() => {}}
      MessageContent={MessageContent}
      ChatFileChangeList={() => null}
    />
  ) : null;
}

/** A message of the run's as it was going on, as the controller stores it. */
function progress(id: string, content: string, type: string, at: number, details: Record<string, unknown>): ChatMessage {
  return {
    id,
    role: "assistant",
    authorId: null,
    content,
    timestamp: at,
    files: null,
    messageType: type,
    metadata: { source: "agent", outcome: "in_progress", kind: "update", jobId: JOB_ID, messageType: type, details },
  };
}

function quietRun(base: number, lineAt: number): ChatMessage[] {
  return [
    {
      id: "prompt",
      role: "user",
      authorId: "user-sam",
      content: "Check whether dependency versions changed and report the changes.",
      timestamp: base,
      files: null,
    },
    progress("step", "npm outdated", "command_execution", base + 1_000, {
      kind: "command_execution", command: "npm outdated", status: "completed", exitCode: 0,
    }),
    progress("words", WORDS, "status", base + 2_000, {
      kind: "agent_message",
      event: { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: WORDS } },
    }),
    {
      id: "line",
      role: "assistant",
      authorId: null,
      content: "Nothing to report.",
      timestamp: lineAt,
      files: null,
      messageType: "status",
      metadata: {
        source: "agent", kind: "result", outcome: "succeeded", jobId: JOB_ID, messageType: "status",
        presentation: { hidden: true }, details: { kind: "nothing_to_report" },
      },
    },
  ];
}

describe("an automation's run with nothing to report", () => {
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

  it.each([
    ["just now", 5_000, 3_000],
    ["an hour ago", 3_600_000, 3_000],
    // A message's time is when the transaction that wrote it began.
    ["with its line stamped before its last words", 5_000, 1_500],
  ])("ends in its row, %s", async (_when, ago, lineAfter) => {
    const base = Date.now() - ago;
    const collapsed = collapseLifecycleMessages(quietRun(base, base + lineAfter));
    const rows = synthesizeAgentJobThreadMessages(collapsed, collapsed.filter(shouldDisplayChatMessage));
    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${JOB_ID}`]);

    await act(async () => {
      root.render(<Row message={rows[1]!} />);
    });
    expect(container.textContent).not.toMatch(/thinking|status unavailable/i);
    const line = container.querySelector<HTMLButtonElement>('[data-testid="turn-activity-line"]');
    expect(line?.textContent).toBe("Ran a command");
    expect([...container.querySelectorAll('[data-testid="message-content"]')].map((node) => node.textContent)).toEqual([
      "Nothing to report.",
    ]);

    await act(async () => line?.click());
    const details = container.querySelector('[data-testid="turn-activity-details"]');
    expect(details?.textContent).toContain(WORDS);
    expect(details?.textContent).not.toContain("Nothing to report.");
  });

  it("says so also when it took no step", async () => {
    const base = Date.now() - 5_000;
    const messages = quietRun(base, base + 3_000).filter(({ id }) => id === "prompt" || id === "line");
    const collapsed = collapseLifecycleMessages(messages);
    const rows = synthesizeAgentJobThreadMessages(collapsed, collapsed.filter(shouldDisplayChatMessage));
    expect(rows.map((row) => row.id)).toEqual(["prompt", `agent-job-thread:${JOB_ID}`]);

    await act(async () => {
      root.render(<Row message={rows[1]!} />);
    });
    expect(container.querySelector('[data-testid="turn-activity-line"]')).toBeNull();
    expect([...container.querySelectorAll('[data-testid="message-content"]')].map((node) => node.textContent)).toEqual([
      "Nothing to report.",
    ]);
  });

  it("is never unread", () => {
    const base = Date.now() - 5_000;
    expect(quietRun(base, base + 3_000).filter(isUnreadEligibleAssistantMessage).map(({ id }) => id)).not.toContain("line");
  });
});
