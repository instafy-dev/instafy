import { describe, expect, it } from "vitest";
import { agentSteps } from "../../../../conversations/agentHandoff";
import { extractAtMentionHandles } from "../../../../conversations/assistantMentions";
import type { ChatMessage } from "../../types";
import { latestHandoff, splitAgentDraft } from "../agentHandoffDraft";

const allowed = ["build", "review"];
const own = new Map([["a", { handle: "build" }]]);
const message: ChatMessage = {
  role: "assistant", id: "m", timestamp: 31,
  content: "Try Bluebird.\n Ask @octo and @review.",
  metadata: { agent: { id: "a", handle: "build" }, runId: "run", details: { internal: "never share" } },
};
const files: ChatMessage = {
  ...message, id: "changes", messageType: "file_change", content: "tool output",
  files: [{ path: "totals.js", workspacePath: "totals.js", label: "totals.js", changeType: "changed", lineRanges: [] }],
  commitRange: { head: "1234abcd1234abcd", base: "abcd1234", source: "git" },
};

describe("editable handoffs", () => {
  it("keeps all three instructions in a split and never includes the linking word", () => {
    const draft = "@build inspect totals.js, then @review verify the file, then @build summarize.";
    expect(splitAgentDraft(draft, agentSteps(draft, allowed))).toEqual({
      first: "@build inspect totals.js, then @review verify the file", second: "@build summarize.",
    });
  });
  it("does not split a shared assignment or text with a preamble", () => {
    for (const draft of ["@build and @review do the work", "Hi @build do it, then @review check it"]) {
      expect(splitAgentDraft(draft, agentSteps(draft, allowed))).toBeNull();
    }
  });
  it("quotes only the visible reply and that turn's saved paths, without adding recipients", () => {
    const result = latestHandoff([files, message], own);
    expect(result?.quoted).toBe("> From build · totals.js at 1234abcd1234 · Try Bluebird. Ask ＠octo and ＠review.");
    expect(extractAtMentionHandles(`@review check this\n${result?.quoted}`)).toEqual(["review"]);
    expect(latestHandoff([{ ...files, metadata: { runId: "other" } }, message], own)?.revision).toBeNull();
  });
  it("labels partial edits and omits unsaved paths", () => {
    const partial = { ...files, files: files.files?.map((row) => ({ ...row, notSaved: { reason: "secret" as const, keptSavedVersion: false } })) };
    const result = latestHandoff([partial, message], own);
    expect(result?.quoted).not.toContain("totals.js");
    expect(result?.quoted).toContain("Some changes were not saved.");
  });
  it("excludes hidden, draft, non-answer, unrelated and other people's agents", () => {
    for (const messageType of ["reasoning", "command_execution", "error", "status"]) {
      expect(latestHandoff([{ ...message, messageType }], own)).toBeNull();
    }
    expect(latestHandoff([{ ...message, metadata: { ...message.metadata, presentation: { hidden: true } } }], own)).toBeNull();
    expect(latestHandoff([{ ...message, metadata: { ...message.metadata, replyDraft: true } }], own)).toBeNull();
    expect(latestHandoff([message, { ...message, role: "user" }], own)).toBeNull();
    expect(latestHandoff([message], new Map())).toBeNull();
  });
});
