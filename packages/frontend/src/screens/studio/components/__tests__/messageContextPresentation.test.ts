import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../types";
import {
  collapseLifecycleMessages,
  shouldDisplayChatMessage,
  synthesizeAgentJobThreadMessages,
} from "../chatMessagePresentation";
import { openedMessageRowId, revealCanonicalMessageTarget } from "../messageContextPresentation";
const message = (id: string, timestamp: number, content = id): ChatMessage => ({ id, timestamp, content, role: "assistant" });

describe("canonical message targets", () => {
  it("reveals a hidden match in its chronological position without changing surrounding rows", () => {
    const before = message("before", 1), target = message("matched-status", 2, "Stored runtime output"), after = message("after", 3);
    const result = revealCanonicalMessageTarget([before, after], [before, target, after], target.id);
    expect(result).toEqual([before, target, after]);
    expect(result[0]).toBe(before); expect(result[2]).toBe(after);
  });
  it("replaces a synthesized row with the actual matching source without duplicating its ID", () => {
    const target = message("run-start", 2, "Exact command output");
    const synthetic = { ...target, content: "Run summary", messageType: "agent_job_thread" };
    expect(revealCanonicalMessageTarget([synthetic], [target], target.id)).toEqual([target]);
  });
  it("does not invent a row for an unavailable target or change ordinary transcripts", () => {
    const rows = [message("a", 1)];
    expect(revealCanonicalMessageTarget(rows, rows, "missing")).toBe(rows);
    expect(revealCanonicalMessageTarget(rows, rows, null)).toBe(rows);
    expect(openedMessageRowId(rows, null)).toBeNull();
  });

  describe("inside an agent's turn, which the chat draws as one row", () => {
    const ofTurn = (id: string, timestamp: number, content: string, metadata: Record<string, unknown>, messageType?: string): ChatMessage => ({
      ...message(id, timestamp, content), messageType: messageType ?? null,
      metadata: { source: "agent", jobId: "job-1", runId: "run-1", ...(messageType ? { messageType } : {}), ...metadata },
    });
    const ask: ChatMessage = { ...message("ask", 1, "Do the tests pass?"), role: "user" };
    const step = ofTurn("step", 2, "Command completed: npm test", {
      kind: "update", outcome: "in_progress", details: { kind: "codex_command_execution", status: "completed", itemId: "exec-1" },
    }, "command_execution");
    const answer = ofTurn("answer", 3, "All of them pass.", { outcome: "succeeded" });
    const rowsOf = (messages: ChatMessage[]) => {
      const collapsed = collapseLifecycleMessages(messages);
      return synthesizeAgentJobThreadMessages(collapsed, collapsed.filter(shouldDisplayChatMessage));
    };
    const open = (messages: ChatMessage[], targetId: string) => {
      const opened = revealCanonicalMessageTarget(rowsOf(messages), messages, targetId);
      return { rows: opened.map((row) => row.id), at: openedMessageRowId(opened, targetId) };
    };

    it("opens a finished turn's answer in the turn's own row, which shows it", () => {
      expect(open([ask, step, answer], "answer")).toEqual({
        rows: ["ask", "agent-job-thread:job-1"], at: "agent-job-thread:job-1",
      });
    });

    it("gives what the row keeps in Details, or doesn't show yet, a row of its own", () => {
      expect(open([ask, step, answer], "step").at).toBe("step");
      const note = ofTurn("note", 2.5, "I'll run them first.", { kind: "update", outcome: "in_progress" }, "agent_message");
      expect(open([ask, step, note, answer], "note").at).toBe("note");
      const failed = ofTurn("failed", 3, "The machine stopped.", { outcome: "failed" }, "error");
      expect(open([ask, step, failed], "failed").at).toBe("failed");
    });
  });
});
