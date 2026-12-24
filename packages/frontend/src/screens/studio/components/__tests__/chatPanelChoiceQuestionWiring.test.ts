import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What ChatPanel wires for a question with buttons (docs/Chat-Activity.md).
 * ChatPanel is wired to a dozen providers, so mounting it in jsdom is not
 * practical (see chatPanelRunTraceAutoRetry.test.ts). These assertions read the
 * source; ChoiceQuestionCard.test.tsx and replyChoiceQuestion.test.tsx cover
 * what each piece does.
 */
const chatPanel = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ChatPanel.tsx"),
  "utf8",
);

describe("ChatPanel's wiring for a question with buttons", () => {
  it("answers through the composer's own submit, and follows the chat as for a typed message", () => {
    const start = chatPanel.indexOf("const { host: choiceQuestionHost, answerNeedsAi } = useChoiceQuestionHost({");
    expect(start).toBeGreaterThan(-1);
    const host = chatPanel.slice(start, chatPanel.indexOf("\n  });", start));
    expect(host).toContain("submitMessage: invokeSubmitMessage,");
    expect(host).toContain("queuedSends: combinedChatSendQueue,");
    expect(host).toContain(
      "canAnswer: !projectWriteDisabled && !(messageTargetActive && messageContext.hasNewer),",
    );
    expect(host).toContain("keepComposerTabOpen();");
    expect(host).toContain("scrollToBottom();");
  });

  it("goes to the chat's newest messages when an answer is pressed in a chat opened at a found message", () => {
    // That view shows a fixed stretch of the chat, where the sent answer never comes.
    expect(chatPanel).toContain("if (messageTargetActive) returnToLatestMessages();\n      shouldAutoScrollRef.current = true;");
  });

  it('shows "Connect AI" for a press that found none, whatever is in the message box', () => {
    expect(chatPanel).toContain("inputRequiresAi: inputNeedsAiAccess || answerNeedsAi || pressNeedsAi,");
    // Also over a draft for teammates, which has no gate of its own.
    expect(chatPanel).toContain("pressNeedsAi: answerNeedsAi || pressNeedsAi,");
    expect(chatPanel).toContain("const draftShowsAiGate = inputNeedsAiAccess && !deferAiGatesForAmbientParticipation;");
    expect(chatPanel).toContain(
      'credentialGateFor={answerNeedsAi ? "answer" : pressNeedsAi && !draftShowsAiGate ? "press" : "message"}',
    );
    // Every button that sends for the person goes through this one submit.
    const submit = chatPanel.slice(chatPanel.indexOf("const invokeSubmitMessage = useCallback<SubmitMessageFn>("));
    expect(submit.slice(0, submit.indexOf("submitMessageRef.current("))).toContain(
      "const options = watchSend(sendOptions, Boolean(override));",
    );
  });

  it("offers the buttons in the chat, and leaves a run's trace its words", () => {
    const provider = "<ChoiceQuestionHostContext.Provider value={choiceQuestionHost}>";
    const trace = chatPanel.indexOf("if (normalizedJobThread) {\n    const isLoadingConversation");
    expect(trace).toBeGreaterThan(-1);
    expect(chatPanel.indexOf(provider)).toBeGreaterThan(trace);
    expect(chatPanel.split(provider)).toHaveLength(2);
    const offered = chatPanel.slice(chatPanel.indexOf(provider), chatPanel.indexOf("</ChoiceQuestionHostContext.Provider>"));
    expect(offered).toContain("chat={chatSurface}");
  });
});
