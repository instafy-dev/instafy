// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunRecord } from "../../../../types";
import type { ChatMessage, ChatMessageFileChange } from "../../types";
import { AgentJobThreadPreviewLayout, type ChatFileChangeListProps } from "../AgentJobThreadPreviewLayout";
import { useAgentJobThreadPreviewState } from "../useAgentJobThreadPreviewState";

// The words about a turn's own state are true. A message sent while another
// chat's turn was at work read "Thinking…" for the 6 min 23 s it waited in the
// queue; and a Stop at the save read "Stopped" at once, with no change line
// until the save that ran on landed 45.8 s later.

const JOB_ID = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const CONTROLLER_ID = "0c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5";
const OTHER_CHAT = "1d2e3f40-5a6b-4c7d-8e9f-b0c1d2e3f4a5";
const OTHER_RUN = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SENT_AT = Date.parse("2026-11-25T10:02:43.500Z");

const live = vi.hoisted(() => ({
  runStatus: "queued" as RunRecord["status"],
  otherRuns: {} as Record<string, RunRecord>,
}));

function runOf(id: string, conversationId: string, status: RunRecord["status"], at: number): RunRecord {
  return {
    id,
    projectId: "project-1",
    sessionId: null,
    conversationId,
    promptId: null,
    runType: "prompt",
    status,
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata: { jobId: id, aiAccessMode: "managed" },
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  };
}

vi.mock("../../../../conversations/ConversationsProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../conversations/ConversationsProvider")>()),
  useConversations: () => ({
    activeConversation: {
      localId: "conversation-local",
      controllerId: CONTROLLER_ID,
      pendingRunIds: [JOB_ID],
      awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {},
      messages: [],
    },
    conversations: [],
  }),
}));

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    runs: { ...live.otherRuns, [JOB_ID]: runOf(JOB_ID, CONTROLLER_ID, live.runStatus, SENT_AT) },
  }),
}));

function MessageContent({ content }: { content: string }) {
  return <div data-testid="message-content">{content}</div>;
}

function ChangeLine({ files }: ChatFileChangeListProps) {
  return <div data-testid="change-line">{files.map((file) => file.path).join(", ")}</div>;
}

function Row({ threadMessages }: { threadMessages: ChatMessage[] }) {
  const message: ChatMessage = {
    id: `agent-job-thread:${JOB_ID}`,
    role: "assistant",
    content: "",
    timestamp: threadMessages[0]?.timestamp ?? SENT_AT,
    messageType: "agent_job_thread",
    metadata: { messageType: "agent_job_thread", jobId: JOB_ID, threadMessages },
  };
  const state = useAgentJobThreadPreviewState({ message, projectId: "project-1" });
  return state ? (
    <AgentJobThreadPreviewLayout
      {...state}
      branchThreads={[]}
      onOpenBranchThread={() => {}}
      MessageContent={MessageContent}
      ChatFileChangeList={ChangeLine}
    />
  ) : null;
}

function update(
  id: string,
  messageType: string,
  content: string,
  at: number,
  details: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): ChatMessage {
  return {
    id,
    role: "assistant",
    authorId: null,
    content,
    timestamp: at,
    files: null,
    messageType,
    metadata: { source: "agent", outcome: "in_progress", kind: "update", jobId: JOB_ID, messageType, details, ...extra },
  };
}

const SAVING = { v: 1, key: "runtime/save", role: "quiet", live: "Saving your changes", count: 1, also: [] };

describe("a turn row's words about its own state", () => {
  let container: HTMLDivElement;
  let root: Root;

  async function render(threadMessages: ChatMessage[]) {
    await act(async () => {
      root.render(<Row threadMessages={threadMessages} />);
    });
  }

  const activityLine = () => container.querySelector<HTMLElement>('[data-testid="turn-activity-line"]')?.textContent;
  const savingLine = () => container.querySelector<HTMLElement>('[data-testid="turn-change-saving"]')?.textContent ?? null;
  const changeLine = () => container.querySelector<HTMLElement>('[data-testid="change-line"]')?.textContent ?? null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(SENT_AT + 1_000);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    live.runStatus = "queued";
    live.otherRuns = {};
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const queuedTurn = () => [update("status-1", "status", "Connecting", SENT_AT)];

  it("reads Thinking… for its first seconds in the queue, then waits for another chat's reply", async () => {
    live.otherRuns = { [OTHER_RUN]: runOf(OTHER_RUN, OTHER_CHAT, "in_progress", SENT_AT - 60_000) };
    await render(queuedTurn());
    expect(activityLine()).toBe("Thinking…");

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(activityLine()).toBe("Thinking…");

    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(activityLine()).toBe("Waiting for another chat's reply to finish…");
  });

  it("keeps Thinking… in the queue while no other chat's turn is at work", async () => {
    live.otherRuns = { [OTHER_RUN]: runOf(OTHER_RUN, OTHER_CHAT, "success", SENT_AT - 60_000) };
    await render(queuedTurn());
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await render(queuedTurn());
    expect(activityLine()).toBe("Thinking…");
  });

  it("reads Saving… on its change line after a Stop at the save, then the change", async () => {
    live.runStatus = "canceled";
    const edit = update("edit-1", "file_change", "file_change", SENT_AT + 100, {
      itemId: "item-1",
      status: "completed",
      paths: ["sites/tip/index.html"],
    });
    const saving = update(
      "save-1",
      "status",
      "Syncing workspace changes…",
      SENT_AT + 200,
      { kind: "workspace_commit", status: "started" },
      { activity: SAVING },
    );
    const applying = update("save-2", "status", "Applying changes to workspace…", SENT_AT + 250, {
      kind: "workspace_commit",
      status: "applying",
    });
    await render([edit, saving, applying]);
    expect(activityLine()).toBe("Stopped · edited a file");
    expect(savingLine()).toBe("Saving…");
    expect(changeLine()).toBeNull();

    // The save landed: the stopped turn's report brings its change.
    const file: ChatMessageFileChange = {
      path: "sites/tip/index.html",
      workspacePath: "sites/tip/index.html",
      label: "index.html",
      changeType: "changed",
      lineRanges: [],
    };
    const report: ChatMessage = {
      ...update("report-1", "file_change", "file_change", SENT_AT + 46_800, {
        itemId: "stopped-turn-files",
        status: "completed",
        paths: ["sites/tip/index.html"],
      }),
      files: [file],
    };
    await render([edit, saving, applying, report]);
    expect(savingLine()).toBeNull();
    expect(changeLine()).toBe("sites/tip/index.html");
    expect(activityLine()).toBe("Stopped · edited a file");
  });

  it("drops Saving… once a save could no longer be running", async () => {
    live.runStatus = "canceled";
    const saving = update(
      "save-1",
      "status",
      "Syncing workspace changes…",
      SENT_AT + 200,
      { kind: "workspace_commit", status: "started" },
      { activity: SAVING },
    );
    await render([saving]);
    expect(savingLine()).toBe("Saving…");
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000);
    });
    expect(savingLine()).toBeNull();
  });
});
