// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../screens/studio/types";
import type { ControllerEventPayload } from "../../services/runtimeController/runs";
import {
  applyReplyDraft,
  clearReplyDrafts,
  endReplyDraftRun,
  applyReplyDraftEvent,
  conversationReplyDrafts,
  parseReplyDraftEvent,
  REPLY_DRAFT_RUN_ENDED_GRACE_MS,
  replyDraftChatMessage,
  selectVisibleReplyDrafts,
  useReplyDraftMessages,
  type ReplyDraft,
} from "../replyDrafts";

function draftEvent(
  data: Record<string, unknown>,
  overrides: Partial<ControllerEventPayload> = {},
): ControllerEventPayload {
  return {
    kind: "run.reply_draft",
    project_id: "project-1",
    conversation_id: "conversation-1",
    run_id: "run-1",
    job_id: "job-1",
    data: { jobId: "job-1", runId: "run-1", conversationId: "conversation-1", attempt: 1, segment: 1, seq: 1, text: "Hel", ...data },
    ...overrides,
  };
}

function draft(overrides: Partial<ReplyDraft> = {}): ReplyDraft {
  return {
    conversationId: "conversation-1",
    jobId: "job-1",
    runId: "run-1",
    attempt: 1,
    segment: 1,
    seq: 1,
    text: "Hello there",
    startedAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return { id: "m", role: "assistant", content: "", timestamp: 0, messageType: null, metadata: null, ...overrides };
}

const reply = message({
  id: "reply",
  content: "Hello there",
  timestamp: 1_000,
  metadata: { source: "agent", jobId: "job-1", runId: "run-1" },
});

describe("reply drafts", () => {
  afterEach(clearReplyDrafts);

  it("reads a draft event and refuses a malformed one", () => {
    expect(parseReplyDraftEvent(draftEvent({}), 5)).toEqual({
      conversationId: "conversation-1",
      jobId: "job-1",
      runId: "run-1",
      attempt: 1,
      segment: 1,
      seq: 1,
      text: "Hel",
      startedAt: 5,
      updatedAt: 5,
    });
    expect(parseReplyDraftEvent(draftEvent({ seq: "2" }))).toBeNull();
    expect(parseReplyDraftEvent(draftEvent({ text: null }))).toBeNull();
    expect(parseReplyDraftEvent(draftEvent({ jobId: null }, { job_id: null }))).toBeNull();
    expect(parseReplyDraftEvent({ ...draftEvent({}), kind: "run.progress" })).toBeNull();
  });

  it("keeps the newest draft of a job, in its place until the text starts over", () => {
    const latest = () => conversationReplyDrafts("conversation-1")[0];
    applyReplyDraft(draft({ seq: 2, text: "Hello", startedAt: 100, updatedAt: 100 }));
    // A draft sent before the latest arrives late and changes nothing.
    applyReplyDraft(draft({ seq: 1, text: "Hel", startedAt: 90, updatedAt: 90 }));
    expect(latest()).toMatchObject({ seq: 2, text: "Hello", startedAt: 100 });

    applyReplyDraft(draft({ seq: 3, text: "Hello there", startedAt: 300, updatedAt: 300 }));
    expect(latest()).toMatchObject({ seq: 3, text: "Hello there", startedAt: 100, updatedAt: 300 });

    // Another segment's text replaces it, placed where that segment began.
    applyReplyDraft(draft({ seq: 4, segment: 2, text: "Sorry,", startedAt: 500, updatedAt: 500 }));
    expect(latest()).toMatchObject({ segment: 2, text: "Sorry,", startedAt: 500 });

    expect(conversationReplyDrafts("conversation-2")).toHaveLength(0);
  });

  it("gives way to the message that replaces it, and to nothing else", () => {
    const active = new Set(["run-1"]);
    const visible = (messages: ChatMessage[]) => selectVisibleReplyDrafts([draft()], messages, active, 2_000);

    expect(visible([])).toHaveLength(1);
    // The run's progress and usage rows are not its reply, nor is the draft's own row.
    expect(
      visible([
        message({ id: "status", messageType: "status", metadata: { messageType: "status", jobId: "job-1" } }),
        message({ id: "usage", messageType: "token_usage", metadata: { messageType: "token_usage", jobId: "job-1" } }),
        replyDraftChatMessage(draft()),
      ]),
    ).toHaveLength(1);
    // Another job's reply is not this one's either.
    expect(visible([message({ id: "other", metadata: { jobId: "job-2", runId: "run-2" } })])).toHaveLength(1);

    expect(visible([reply])).toHaveLength(0);
    // A failed run's error replaces it; an activity thread alone must not hide it.
    expect(
      visible([message({ id: "error", messageType: "error", metadata: { messageType: "error", jobId: "job-1" } })]),
    ).toHaveLength(0);
    expect(
      visible([
        message({
          id: "agent-job-thread:job-1",
          messageType: "agent_job_thread",
          metadata: { messageType: "agent_job_thread", jobId: "job-1" },
        }),
      ]),
    ).toHaveLength(1);
  });

  it("shows no empty draft, and lets go of one whose run ended without a reply", () => {
    expect(selectVisibleReplyDrafts([draft({ text: "  " })], [], new Set(["run-1"]), 2_000)).toHaveLength(0);
    const ended = new Set<string>();
    expect(selectVisibleReplyDrafts([draft()], [], ended, 1_000 + REPLY_DRAFT_RUN_ENDED_GRACE_MS - 1)).toHaveLength(1);
    expect(selectVisibleReplyDrafts([draft()], [], ended, 1_000 + REPLY_DRAFT_RUN_ENDED_GRACE_MS)).toHaveLength(0);
  });

  it("accepts a resumed lease's reset sequence and rejects the old lease", () => {
    applyReplyDraft(draft({ seq: 90 }));
    applyReplyDraft(draft({ attempt: 2, seq: 1, text: "Resumed" }));
    applyReplyDraft(draft({ attempt: 1, seq: 91, text: "Late old answer" }));
    expect(conversationReplyDrafts("conversation-1")[0].text).toBe("Resumed");
  });

  it("does not resurrect a terminal run and clears account/project state", () => {
    applyReplyDraft(draft());
    endReplyDraftRun("run-1");
    applyReplyDraft(draft({ seq: 2 }));
    expect(conversationReplyDrafts("conversation-1")).toHaveLength(0);
    clearReplyDrafts();
    applyReplyDraft(draft());
    expect(conversationReplyDrafts("conversation-1")).toHaveLength(1);
  });

  it("stands in the transcript as an assistant message of its job and run", () => {
    expect(replyDraftChatMessage(draft())).toEqual({
      id: "reply-draft:job-1",
      role: "assistant",
      content: "Hello there",
      timestamp: 1_000,
      messageType: null,
      metadata: { source: "agent", replyDraft: true, jobId: "job-1", runId: "run-1" },
    });
  });
});

describe("useReplyDraftMessages", () => {
  let container: HTMLDivElement;
  let root: Root;
  let rendered: Array<ReturnType<typeof useReplyDraftMessages>>;
  const activeRuns = new Set(["run-1"]);

  function Transcript({ messages, activeRunIds, waitingForHistory }: {
    messages: ChatMessage[];
    activeRunIds: ReadonlySet<string>;
    waitingForHistory?: boolean;
  }) {
    rendered.push(useReplyDraftMessages("conversation-1", messages, activeRunIds, waitingForHistory));
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    rendered = [];
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    clearReplyDrafts();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps progress out of the reply and clears it on a draft, cancellation or saved answer", async () => {
    const note = "I’ll compare both joins.";
    const render = async (runs: Set<string>, messages: ChatMessage[] = []) => {
      await act(async () => root.render(<Transcript messages={messages} activeRunIds={runs} />));
    };
    const progress = () => rendered.at(-1)?.progressByRun?.get("run-1");
    applyReplyDraftEvent(draftEvent({ text: "", progressNote: note }));
    await render(activeRuns);
    expect(progress()).toBe(note);
    expect(rendered.at(-1)).toMatchObject({ messages: [], draftingRunActive: false });
    await render(new Set(["another-run"]));
    expect(progress()).toBeUndefined();
    await render(activeRuns, [reply]);
    expect(progress()).toBeUndefined();
    await render(activeRuns);
    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, segment: 2, text: "Hello" })));
    expect(progress()).toBeUndefined();
    await act(async () => endReplyDraftRun("run-1", "canceled"));
    expect(rendered.at(-1)?.stoppedReplies).toBeUndefined();
    expect(parseReplyDraftEvent(draftEvent({ text: "", progressNote: "a".repeat(161) }))?.progressNote).toBeUndefined();
    expect(parseReplyDraftEvent(draftEvent({ text: "real", progressNote: note }))?.progressNote).toBeUndefined();
  });

  it("reveals the entire live snapshot with the first saved page, without replaying it", async () => {
    await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} waitingForHistory />));
    const text = "An answer already several screens long. ".repeat(80);
    await act(async () => applyReplyDraftEvent(draftEvent({ text })));
    expect(rendered.every(frame => frame.messages.length === 0)).toBe(true);
    const question = message({ role: "user", content: "Question" });
    rendered = [];
    await act(async () => root.render(<Transcript messages={[question]} activeRunIds={activeRuns} />));
    expect(rendered[0].messages[0].content).toBe(text);
  });

  it.each(["#", "\n## ", "-", "\n- **", "* ", "```text\n\n  "])("keeps the typing row until the first block has text (%j)", async marker => {
    await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 1, text: marker })));
    expect(rendered.at(-1)).toEqual({ messages: [], draftingRunActive: false });
    const text = marker.endsWith("**") ? marker + "Cycling" : marker + " Cycling";
    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, text })));
    expect(rendered.at(-1)?.messages[0]?.content).toBe(text);
  });

  it("grows the draft and swaps it for the reply in the render that adds the reply", async () => {
    const user = message({ id: "ask", role: "user", content: "Say hello", timestamp: 500 });
    await act(async () => root.render(<Transcript messages={[user]} activeRunIds={activeRuns} />));
    expect(rendered.at(-1)).toEqual({ messages: [], draftingRunActive: false });

    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 1, text: "Hel" })));
    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, text: "Hello there" })));
    const growing = rendered.at(-1)!;
    expect(growing.messages.map((entry) => entry.content)).toEqual(["Hello there"]);
    expect(growing.draftingRunActive).toBe(true);

    rendered = [];
    await act(async () => root.render(<Transcript messages={[user, reply]} activeRunIds={activeRuns} />));
    // No render shows both the draft and the reply, or neither.
    expect(rendered.length).toBeGreaterThan(0);
    for (const frame of rendered) expect(frame.messages).toEqual([]);
    // The run is still finishing: its typing row stays away under the reply.
    expect(rendered.at(-1)!.draftingRunActive).toBe(true);

    // A late draft of the same job does not bring the text back.
    await act(async () => applyReplyDraftEvent(draftEvent({ seq: 3, text: "Hello there!" })));
    expect(rendered.at(-1)!.messages).toEqual([]);

    await act(async () => root.render(<Transcript messages={[user, reply]} activeRunIds={new Set()} />));
    expect(rendered.at(-1)).toEqual({ messages: [], draftingRunActive: false });
  });

  it("fills a typical snapshot in words and catches up before the next update", async () => {
    vi.useFakeTimers();
    try {
      const current = () => rendered.at(-1)!.messages[0].content;
      const text = "Pack a sandwich and wrap it in a clean lunch cloth.";
      await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
      await act(async () => applyReplyDraftEvent(draftEvent({ text: "Pack" })));
      expect(current()).toBe("Pack");
      await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, text })));
      const start = current();
      expect(start).toMatch(/^Pack .* $/);
      expect(text.startsWith(start)).toBe(true);
      await act(async () => vi.advanceTimersByTime(32));
      expect(current().length).toBeGreaterThan(start.length);
      expect(current().length).toBeLessThan(text.length);
      await act(async () => vi.advanceTimersByTime(128));
      expect(current()).toBe(text);
    } finally {
      vi.useRealTimers();
    }
  });

  it("paces short list items across several screens even below the character limit", async () => {
    vi.useFakeTimers();
    try {
      const current = () => rendered.at(-1)!.messages[0].content;
      const text = "Trail stops\n" + "- A short walk to the lake\n".repeat(30);
      await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
      await act(async () => applyReplyDraftEvent(draftEvent({ text })));
      expect(current().split("\n").length).toBeLessThanOrEqual(4);
      await act(async () => vi.advanceTimersByTime(160));
      expect(current().length).toBeLessThan(text.length);
      await act(async () => vi.advanceTimersByTime(224));
      expect(current()).toBe(text);
    } finally {
      vi.useRealTimers();
    }
  });

  it("paces large snapshots on word boundaries and catches up even when more arrive", async () => {
    vi.useFakeTimers();
    try {
      const current = () => rendered.at(-1)!.messages[0].content;
      const link = `[${"Useful tips ".repeat(36)}](https://example.com/${"guide/".repeat(12)})`;
      const text = `${link} ${"Visit https://example.com/this/path for more tips. ".repeat(30)}`;
      await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
      await act(async () => applyReplyDraftEvent(draftEvent({ text })));
      expect(current().trim()).toBe(link);
      expect(conversationReplyDrafts("conversation-1")[0].text).toBe(text);

      await act(async () => vi.advanceTimersByTime(32));
      expect(current().length).toBeGreaterThan(link.length + 1);
      expect(current().length).toBeLessThan(text.length);
      expect(text.startsWith(current())).toBe(true);
      // A late second burst shouldn't get flushed on the first one's deadline.
      await act(async () => vi.advanceTimersByTime(64));
      const next = text + "More advice. ".repeat(150);
      await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, text: next })));
      await act(async () => vi.advanceTimersByTime(64));
      expect(current().length).toBeLessThan(text.length);
      await act(async () => vi.advanceTimersByTime(224));
      expect(current().startsWith(text)).toBe(true);
      expect(current().length).toBeLessThan(next.length);
      await act(async () => vi.advanceTimersByTime(384));
      expect(current()).toBe(next);

      await act(async () => applyReplyDraftEvent(draftEvent({ seq: 3, text: next + text })));
      expect(current().startsWith(next)).toBe(true);
      expect(current().length).toBeLessThan(next.length + text.length);
      await act(async () => root.render(<Transcript messages={[reply]} activeRunIds={activeRuns} />));
      expect(rendered.at(-1)!.messages).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("paces a multi-page snapshot without holding the full text back from Stop", async () => {
    vi.useFakeTimers();
    try {
      const current = () => rendered.at(-1)!.messages[0].content;
      const text = "Visit the lighthouse and watch for puffins. ".repeat(120);
      await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
      await act(async () => applyReplyDraftEvent(draftEvent({ text })));
      expect(current().length).toBeLessThan(180);
      expect(conversationReplyDrafts("conversation-1")[0].text).toBe(text);
      await act(async () => vi.advanceTimersByTime(384));
      expect(current().length).toBeLessThan(text.length / 2);
      await act(async () => vi.advanceTimersByTime(1_152));
      expect(current()).toBe(text);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a cached draft and reduced-motion updates immediately", async () => {
    const text = "Keep the reading position. ".repeat(50);
    applyReplyDraftEvent(draftEvent({ text }));
    await act(async () => root.render(<Transcript messages={[]} activeRunIds={activeRuns} />));
    expect(rendered.at(-1)!.messages[0].content).toBe(text);
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      await act(async () => applyReplyDraftEvent(draftEvent({ seq: 2, text: text + text })));
      expect(rendered.at(-1)!.messages[0].content).toBe(text + text);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a stopped preview only for its own human Stop, in either event order", async () => {
    const stop = (job = "job-1", requested = true, runId = "run-1") => message({ id: "stop", metadata: {
      source: "controller", kind: "run_cancellation", runId,
      details: { stopRequested: requested, runIds: [runId], jobIds: [job] },
    } });
    const show = async (...messages: ChatMessage[]) => {
      await act(async () => root.render(<Transcript messages={messages} activeRunIds={activeRuns} />));
      return rendered.at(-1)!;
    };
    applyReplyDraftEvent(draftEvent({ text: "First idea" }));
    const first = await show(stop());
    expect(first.messages).toEqual([]);
    expect(first.stoppedReplies?.get("stop")?.[0]?.text).toBe("First idea");
    await act(async () => endReplyDraftRun("run-1", "canceled"));
    expect((await show(stop("job-2"))).stoppedReplies).toBeUndefined();
    expect((await show(stop("job-1", true, "run-2"))).stoppedReplies).toBeUndefined();
    expect((await show(stop("job-1", false))).stoppedReplies).toBeUndefined();
    expect((await show(stop(), reply)).stoppedReplies).toBeUndefined();
    expect((await show(stop())).stoppedReplies?.get("stop")?.[0]?.text).toBe("First idea");
  });

  it("keeps expiry current as the transcript changes and newer snapshots arrive", async () => {
    const user = message({ id: "ask", role: "user", content: "Say hello", timestamp: 500 });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      await act(async () => root.render(<Transcript messages={[user]} activeRunIds={activeRuns} />));
      vi.setSystemTime(20_000);
      await act(async () => applyReplyDraftEvent(draftEvent({ seq: 1, text: "Hello there" })));
      await act(async () => root.render(<Transcript messages={[user, reply]} activeRunIds={new Set()} />));
      expect(rendered.at(-1)!.messages).toEqual([]);

      // A minute on, a jump to older history leaves the reply out of the transcript.
      vi.setSystemTime(80_000);
      await act(async () => root.render(<Transcript messages={[user]} activeRunIds={new Set()} />));
      expect(rendered.at(-1)).toEqual({ messages: [], draftingRunActive: false });

      // A later job's run snapshot is missing. Its grace timer must move with
      // each draft, and remove it on time without another transcript update.
      const later = (seq: number) => draftEvent({ jobId: "job-2", runId: "run-2", seq, text: "A later reply" });
      await act(async () => applyReplyDraftEvent(later(1)));
      await act(async () => vi.advanceTimersByTime(15_000));
      await act(async () => applyReplyDraftEvent(later(2)));
      await act(async () => vi.advanceTimersByTime(REPLY_DRAFT_RUN_ENDED_GRACE_MS - 1));
      expect(rendered.at(-1)!.messages.map((entry) => entry.content)).toEqual(["A later reply"]);
      await act(async () => vi.advanceTimersByTime(1));
      expect(rendered.at(-1)).toEqual({ messages: [], draftingRunActive: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
