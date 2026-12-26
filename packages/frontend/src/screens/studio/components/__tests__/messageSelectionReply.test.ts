// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { resolveGroupParticipationReplyTargets } from "../../../../conversations/groupParticipation";
import type { ChatMessage } from "../../types";
import {
  collapseLifecycleMessages,
  shouldDisplayChatMessage,
  synthesizeAgentJobThreadMessages,
} from "../chatMessagePresentation";
import {
  askAboutSelection,
  buildMessageSelectionReplyContext,
  formatSelectionReplyComposerText,
  getCurrentSelectedTextForMessage,
  normalizeSelectedMessageText,
  quotedMessage,
  replyAddress,
  shouldAttachPendingReplyContext,
  shouldStageSelectionReplyDraft,
} from "../messageSelectionReply";

function message(content: string): ChatMessage {
  return {
    id: "assistant-1",
    role: "assistant",
    content,
    timestamp: 1,
  };
}

describe("messageSelectionReply", () => {
  it("records exact offsets when the selected text matches canonical content", () => {
    const context = buildMessageSelectionReplyContext({
      action: "summarize",
      conversationId: "conversation-1",
      message: message("First sentence. Second sentence."),
      selectedText: "Second sentence.",
    });

    expect(context).toMatchObject({
      kind: "message_selection",
      conversationId: "conversation-1",
      messageId: "assistant-1",
      action: "summarize",
      selectedText: "Second sentence.",
      textStart: 16,
      textEnd: 32,
    });
    expect(context?.selectionHash).toMatch(/^[0-9a-f]{8}$/);
    expect(context?.sourceContentHash).toMatch(/^[0-9a-f]{8}$/);
  });

  describe("on an agent's turn, which the chat draws as one row", () => {
    const said = (id: string, content: string, messageType?: string): ChatMessage => ({
      id, role: "assistant", content, timestamp: 1_000, messageType,
      metadata: { jobId: "job-1", agent: { handle: "octo" }, ...(messageType ? { messageType } : {}) },
    });
    const messages = [
      said("step", "Command completed: npm test", "command_execution"),
      said("plan", "I'll look at `README.md` first."),
      said("answer", "Renamed the project in `README.md` and wrote **docs/notes.md**."),
      said("usage", "Codex reported: input 6000", "token_usage"),
    ];
    const all = collapseLifecycleMessages(messages);
    const row = synthesizeAgentJobThreadMessages(all, all.filter((each) => shouldDisplayChatMessage(each)))[0]!;
    const quote = (selectedText: string) =>
      buildMessageSelectionReplyContext({ action: "reply", conversationId: "chat", message: row, selectedText })!;

    it("names the message the words are in, which can be looked up", () => {
      expect(row.id).toBe("agent-job-thread:job-1");
      // As the page gives them: no Markdown, and a line break around each chip.
      expect(quote("Renamed the project in\nREADME.md\nand wrote\ndocs/\nnotes.md").messageId).toBe("answer");
      expect(quote("look at README.md").messageId).toBe("plan");
      expect(quote("Renamed the project in")).toMatchObject({ messageId: "answer", textStart: 0, textEnd: 22 });
    });

    it("names the turn's answer for words that are in none of its messages", () => {
      expect(quote("Used 1 tool, edited 2 files").messageId).toBe("answer");
    });

    it("makes a reply to Octo one, in a chat with teammates", () => {
      expect(resolveGroupParticipationReplyTargets({ replyContext: quote("wrote docs") }, messages, "octo"))
        .toEqual({ replyToOcto: true, replyToHuman: false });
    });

    it("keeps a message of its own as it is", () => {
      const own = message("Hello there.");
      expect(quotedMessage(own, "Hello")).toBe(own);
    });
  });

  it("collapses soft line breaks introduced by inline rendered chips", () => {
    expect(
      normalizeSelectedMessageText(
        "The build shells out to npx json in\npackage.json:28\nand\npackage.json:28\n, but the root tool list in\npackage.json:16\ndoes not declare json.",
      ),
    ).toBe(
      "The build shells out to npx json in package.json:28 and package.json:28, but the root tool list in package.json:16 does not declare json.",
    );
  });

  it("keeps selected text but leaves offsets unknown when exact recovery is not possible", () => {
    const context = buildMessageSelectionReplyContext({
      action: "explain_more",
      conversationId: "conversation-1",
      message: message("Inspect `bigint.ts:15` first."),
      selectedText: "bigint.ts line 15",
    });

    expect(context).toMatchObject({
      selectedText: "bigint.ts line 15",
      textStart: null,
      textEnd: null,
    });
  });

  it("formats selected text as a composer quote with an optional instruction", () => {
    const output = formatSelectionReplyComposerText({
      context: { selectedText: "Line one\nLine two" },
      instruction: "Explain more",
    });

    expect(output).toBe("> Line one\n> Line two\n\nExplain more");
  });

  it("attaches the source only to the original leading quote, including multiline selections", () => {
    const selectedText = "Tire pressure.\nBrake pads.";
    const context = buildMessageSelectionReplyContext({
      action: "reply", conversationId: "chat-a", message: message(selectedText), selectedText,
    })!;
    const quote = formatSelectionReplyComposerText({ context });
    expect(shouldAttachPendingReplyContext(context, quote + "How often?")).toBe(true);
    expect(shouldAttachPendingReplyContext(context, "> Different quote\n\n" + selectedText)).toBe(false);
  });

  describe("Summarize and Explain more", () => {
    const by = (handle: string): ChatMessage => ({
      id: "quoted", role: "assistant", content: "It is live.", timestamp: 1_000, metadata: { agent: { handle } },
    });
    const teammate: ChatMessage = { ...message("Is it live?"), role: "user" };
    const ask = (input: Partial<Parameters<typeof askAboutSelection>[0]>) =>
      askAboutSelection({
        action: "explain_more", quoted: by("octo"), currentAgents: ["octo"],
        nameableAgents: ["octo", "claude"], hasTeammates: false, ...input,
      });

    it("ask the agent a message goes to anyway without naming it", () => {
      expect(ask({})).toBe("Explain more");
      expect(ask({ quoted: teammate, action: "summarize" })).toBe("Summarize");
    });

    it("name the agent whose words these are when another one would get them", () => {
      expect(ask({ quoted: by("claude") })).toBe("@claude Explain more");
      expect(ask({ currentAgents: ["claude"], action: "summarize" })).toBe("@octo Summarize");
      expect(ask({ quoted: by("claude"), currentAgents: ["octo", "claude"] })).toBe("@claude Explain more");
    });

    it("name an agent in a chat with teammates, where a message naming nobody is for them", () => {
      expect(ask({ hasTeammates: true })).toBe("@octo Explain more");
      expect(ask({ quoted: teammate, hasTeammates: true })).toBe("@octo Explain more");
    });

    it("ask the chat's own agent about the words of one the person can't use, or of none", () => {
      const notice: ChatMessage = { id: "notice", role: "assistant", content: "Machine stopped.", timestamp: 1_000 };
      for (const quoted of [by("reviewer"), notice]) {
        expect(ask({ quoted, currentAgents: ["claude"] })).toBe("Explain more");
        expect(ask({ quoted, currentAgents: ["claude"], hasTeammates: true })).toBe("@claude Explain more");
      }
    });

    it("ask one agent about an agent's words, where none is on or several are", () => {
      expect(ask({ quoted: by("reviewer"), currentAgents: [], hasTeammates: true })).toBe("@octo Explain more");
      expect(ask({ quoted: by("reviewer"), currentAgents: ["claude", "octo"] })).toBe("@claude Explain more");
    });

    it("name nobody for a person's words where no agent is on, or several are", () => {
      expect(ask({ quoted: teammate, currentAgents: [], hasTeammates: true })).toBe("Explain more");
      expect(ask({ quoted: teammate, currentAgents: ["octo", "claude"], hasTeammates: true })).toBe("Explain more");
    });
  });

  // A reply to @claude's words went to whom the chat was with, or in a chat
  // with teammates to them, unless the person thought of naming @claude.
  describe("a typed reply", () => {
    const by = (handle: string): ChatMessage => ({
      id: "quoted", role: "assistant", content: "It is live.", timestamp: 1_000, metadata: { agent: { handle } },
    });
    const address = (input: Partial<Parameters<typeof replyAddress>[0]>) =>
      replyAddress({
        quoted: by("claude"), draftNamesAgent: false, currentAgents: ["octo"],
        nameableAgents: ["octo", "claude"], hasTeammates: false, ...input,
      });

    it.each([
      ["another one would get it", {}, "@claude "],
      ["another one would get Octo's", { quoted: by("octo"), currentAgents: ["claude"] }, "@octo "],
      ["others would get it too", { currentAgents: ["octo", "claude"] }, "@claude "],
      ["no agent is on", { quoted: by("octo"), currentAgents: [] }, "@octo "],
      ["it would be for the teammates", { currentAgents: ["claude"], hasTeammates: true }, "@claude "],
    ] as const)("starts with the name of the agent it quotes where %s", (_when, input, expected) => {
      expect(address(input as Partial<Parameters<typeof replyAddress>[0]>)).toBe(expected);
    });

    it.each([
      ["to the agent the chat is with", { currentAgents: ["claude"] }],
      ["to Octo beside teammates, whom the quote tells", { quoted: by("octo"), hasTeammates: true }],
      ["to a person's words", { quoted: { ...message("Is it live?"), role: "user" as const } }],
      ["to a notice of Instafy's", { quoted: message("Machine stopped.") }],
      ["to an agent the person can't use", { quoted: by("reviewer") }],
      ["in a draft that names an agent itself", { draftNamesAgent: true }],
    ])("names nobody %s", (_what, input) => {
      expect(address(input as Partial<Parameters<typeof replyAddress>[0]>)).toBe("");
    });

    it("stays a reply to the message it quotes", () => {
      const context = buildMessageSelectionReplyContext({
        action: "reply", conversationId: "chat-a", message: by("claude"), selectedText: "It is live.",
      })!;
      const draft = formatSelectionReplyComposerText({ context }) + address({});
      expect(draft).toBe("> It is live.\n\n@claude ");
      expect(shouldAttachPendingReplyContext(context, `${draft}Since when?`)).toBe(true);
    });
  });

  it("stages only manual selection replies in the composer", () => {
    expect(shouldStageSelectionReplyDraft("reply")).toBe(true);
    expect(shouldStageSelectionReplyDraft("summarize")).toBe(false);
    expect(shouldStageSelectionReplyDraft("explain_more")).toBe(false);
  });

  it("returns selected text only when the selection belongs to the target message", () => {
    document.body.innerHTML = `
      <div data-chat-message-id="first">First selectable message text.</div>
      <div data-chat-message-id="second">Second message text.</div>
    `;
    const first = document.querySelector('[data-chat-message-id="first"]');
    const second = document.querySelector('[data-chat-message-id="second"]');
    expect(first?.firstChild).toBeTruthy();
    expect(second?.firstChild).toBeTruthy();

    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(first?.firstChild ?? document.body, 6);
    range.setEnd(first?.firstChild ?? document.body, 16);
    selection?.removeAllRanges();
    selection?.addRange(range);

    expect(getCurrentSelectedTextForMessage("first")).toBe("selectable");
    expect(getCurrentSelectedTextForMessage("second")).toBeNull();

    selection?.removeAllRanges();
    document.body.innerHTML = "";
  });
});
