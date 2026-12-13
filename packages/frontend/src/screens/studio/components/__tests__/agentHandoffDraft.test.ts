import { describe, expect, it } from "vitest";
import { $getRoot, createEditor } from "lexical";
import { $applyChatInputText } from "../chat-input/chatInputState";
import { AssistantMentionNode } from "../chat-input/AssistantMentionNode";
import { agentSteps } from "../../../../conversations/agentHandoff";
import { extractAtMentionHandles } from "../../../../conversations/assistantMentions";
import type { ChatMessage } from "../../types";
import { latestHandoff, repeatedHandoffQuote, reviewRequest, selectedReplyHandoff, splitAgentDraft } from "../agentHandoffDraft";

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
  it("only folds the exact reply of the adjacent agent, including inside a collapsed turn", () => {
    const reply = { ...message, id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", metadata: { ...message.metadata, jobId: "j" } };
    const handoff = latestHandoff([reply], own)!;
    const feedback: ChatMessage = {
      ...message, role: "user", metadata: { prompt_metadata: { agentReview: { sourceMessageId: reply.id, mode: "feedback" } } },
      content: reviewRequest("review", { ...handoff, feedbackTo: "review" }),
    };
    const turn = { ...message, messageType: "agent_job_thread", metadata: { jobId: "j", threadMessages: [reply] } };
    expect(repeatedHandoffQuote(feedback, reply)).toBe(handoff.reply);
    expect(repeatedHandoffQuote(feedback, turn)).toBe(handoff.reply);
    for (const previous of [
      null, { ...reply, id: "other" }, { ...reply, content: "Changed" },
      { ...turn, metadata: { ...turn.metadata, jobId: "another" } },
      { ...turn, metadata: { ...turn.metadata, threadLocalId: "elsewhere" } },
      { ...turn, metadata: { ...turn.metadata, threadMessages: [reply, { ...reply, id: "newer" }] } },
    ]) expect(repeatedHandoffQuote(feedback, previous)).toBeUndefined();
    expect(repeatedHandoffQuote({ ...feedback, metadata: null }, reply)).toBeUndefined();
    for (const content of [
      feedback.content + "\n> More context", feedback.content + "\nKeep the rest.", feedback.content.replace("Bluebird", "another"),
      feedback.content.replace("From build", "From someone"), feedback.content.replace(">  Ask", "> Ask"),
    ]) expect(repeatedHandoffQuote({ ...feedback, content }, reply)).toBeUndefined();
  });

  it("keeps the quoted reply intact through composer hydration and another recipient change", () => {
    const text = "@review Check this.\n> From build\n> def f():\n>   print('@org/ui')\n>\n> Done.";
    const editor = createEditor({ nodes: [AssistantMentionNode], onError: (error) => { throw error; } });
    const roundTrip = (draft: string) => {
      editor.update(() => $applyChatInputText(draft), { discrete: true });
      return editor.getEditorState().read(() => $getRoot().getTextContent());
    };
    expect(roundTrip(text)).toBe(text);
    expect(roundTrip(roundTrip(text).replace("@review", "@audit"))).toBe(text.replace("@review", "@audit"));
  });

  it("uses the selected collapsed turn’s own reply and never a newer note or another chat", () => {
    const reply = { ...message, metadata: { ...message.metadata, jobId: "j" } };
    const selected = { ...message, id: "agent-job-thread:j", messageType: "agent_job_thread",
      metadata: { jobId: "j", threadMessages: [reply] } };
    const history: ChatMessage[] = [files, reply, { ...message, id: "later", role: "user", content: "One more thing" }];
    expect(selectedReplyHandoff(selected, history, own)).toMatchObject({ id: reply.id, revision: files.commitRange!.head });
    expect(selectedReplyHandoff(selected, [files], own)).toBeNull();
    expect(selectedReplyHandoff({ ...selected, metadata: { ...selected.metadata, threadLocalId: "elsewhere" } }, history, own)).toBeNull();
    expect(selectedReplyHandoff({ ...selected, metadata: { ...selected.metadata, jobId: "other" } }, history, own)).toBeNull();
  });

  it("keeps all three instructions in a split and never includes the linking word", () => {
    const draft = "@build inspect totals.js, then @review verify the file, then @build summarize.";
    expect(splitAgentDraft(draft, agentSteps(draft, allowed))).toEqual({
      first: "@build inspect totals.js, then @review verify the file", second: "@build summarize.",
    });
  });
  it("keeps a group together when the author is asked to return", () => {
    const draft = "@build fix, then @review and @audit verify, then @build respond";
    expect(splitAgentDraft(draft, agentSteps(draft, [...allowed, "audit"]))).toEqual({
      first: "@build fix, then @review and @audit verify", second: "@build respond",
    });
  });
  it("does not split a shared assignment or text with a preamble", () => {
    for (const draft of ["@build and @review do the work", "Hi @build do it, then @review check it"]) {
      expect(splitAgentDraft(draft, agentSteps(draft, allowed))).toBeNull();
    }
  });
  it("quotes only the visible reply and that turn's saved paths, without adding recipients", () => {
    const result = latestHandoff([files, message], own);
    expect(result?.quoted).toBe("> From build · totals.js at 1234abcd1234\n> Try Bluebird.\n>  Ask @octo and @review.");
    expect(extractAtMentionHandles(`@review check this\n${result?.quoted}`)).toEqual(["review"]);
    expect(latestHandoff([{ ...files, metadata: { runId: "other" } }, message], own)?.revision).toBeNull();
  });
  it("uses only the final save's confirmed files and refuses to label a conflict fully saved", () => {
    const first = { ...files, files: files.files?.map((row) => ({ ...row, workspacePath: "bad.js" })) };
    const last = { ...files, commitRange: { ...files.commitRange!, head: "7890abcd7890", savedPaths: ["totals.js", "generated.js"] },
      metadata: { ...files.metadata, artifacts: [{ kind: "origin/apply", metadata: { rejectedPaths: [{ path: "bad.js" }] } }] } };
    expect(latestHandoff([first, last, message], own)).toMatchObject({
      partial: true, revision: "7890abcd7890", paths: ["totals.js"],
    });
    const conflict = { ...files, metadata: { ...files.metadata,
      artifacts: [{ kind: "apply/files", metadata: { fileConflict: true } }] } };
    expect(latestHandoff([conflict, message], own)?.partial).toBe(true);
    expect(latestHandoff([first, { ...last, savedAfterRetry: true }, message], own)?.savedLater).toBe(true);
  });

  it("preserves indentation, literal packages and code without adding a recipient", () => {
    const handoff = latestHandoff([{ ...message, content: "Try @org/ui\n```python\n  test()\n```\n@build" }], own)!;
    expect(handoff.quoted).toContain("> Try @org/ui\n> ```python\n>   test()\n> ```\n> @build");
    expect(extractAtMentionHandles("@sky review\n" + handoff.quoted)).toEqual(["sky"]);
  });

  it("links feedback only through the matching personal prompt and a visible source", () => {
    const source = { ...message, id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
    const prompt = { ...message, id: "q", role: "user" as const, promptId: "p", authorId: "me",
      metadata: { prompt_metadata: { agentReview: { sourceMessageId: source.id, mode: "review" } } } };
    const review = { ...message, id: "r", promptId: "p", content: "Check @org/ui",
      metadata: { agent: { id: "b", handle: "sky" }, runId: "other" } };
    const profiles = new Map(own).set("b", { handle: "sky" });
    const history = [source, prompt, review];
    const handoff = latestHandoff(history, profiles, "me")!;
    expect(handoff.feedbackTo).toBe("build");
    expect(reviewRequest("build", handoff)).toContain("> Check @org/ui");
    expect(latestHandoff(history, profiles, "other")?.feedbackTo).toBeNull();
    expect(latestHandoff([prompt, review], profiles, "me")?.feedbackTo).toBeNull();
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
