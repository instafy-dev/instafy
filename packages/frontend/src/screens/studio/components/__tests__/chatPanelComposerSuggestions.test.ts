import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What the composer offers. A reply's offered replies were never shown in
 * Studio, yet Enter in an empty composer sent the last reply's first one, in
 * the person's name, and they were the ghost text once the person typed their
 * first letters. Now the composer offers only its own completion, and an
 * empty composer sends nothing. ChatPanel is wired to a dozen providers, so
 * mounting it in jsdom is not practical (see chatPanelSharedBrowserLateAttach.test.ts):
 * these assertions read the source, and useChatSubmitFlowQueuedComposerDraft.test.tsx
 * covers what an empty composer sends.
 */
const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  expect(source.indexOf(start, from + 1)).toBe(-1);
  const to = source.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe("ChatPanel's composer", () => {
  it("reads no reply's offered replies, and an empty composer falls back to none", () => {
    for (const gone of ["resolveComposerUiSuggestedReplies", "suggestedReplies", "softPrefillSuggestion", "fallbackSuggestion"]) {
      expect(chatPanel).not.toContain(gone);
    }
  });

  it("takes its ghost text from its own completion only", () => {
    const ghost = section(chatPanel, "const composerGhostSuggestion = useMemo(", "\n  );");
    expect(ghost).toContain("composerInlineSuggestion ? [composerInlineSuggestion] : []");
    expect(ghost).not.toContain("messages");
  });

  it("uses only the combined decision for Auto and reserves editor completions for manual typing", () => {
    const composer = section(chatPanel, "const completionEligible =", "onGithubImportSuccessRef.current = dismissGettingStarted");
    expect(composer).toContain("inlineCompletionEnabled: tabAutocomplete && !workerQuestionReply.active && !projectWriteDisabled");
    expect(composer).toContain("predict: completionEligible && !continuousDisabledReason");
    expect(composer).toContain("prediction?.value === inputValue");
    expect(composer).toContain("continuous.control.enabled ? autoCompletion : manualCompletion");
    const guard = composer.indexOf("if (continuous.control.enabled || !completionEligible");
    expect(guard).toBeGreaterThan(-1);
    expect(composer.indexOf("await requestProjectEditorInlineCompletion(")).toBeGreaterThan(guard);
    expect(composer).toContain("!continuousRef.current?.control.enabled");
    expect(chatPanel).not.toContain("continuous.completionDraft");
  });

  it("accepts exactly the visible hint and treats it as typing without dismissing the prediction", () => {
    const keyboard = section(chatPanel, "const handleInputKeyDown =", "const enterAction = resolveComposerEnterAction(");
    expect(keyboard).toContain("continuousRef.current?.dismissPrediction()");
    const tab = keyboard.slice(keyboard.indexOf("const remainder = visibleCompletion"));
    expect(tab).toContain("input?.canAcceptGhostSuggestion?.()");
    expect(tab).toContain("event.currentTarget.textContent === inputValue && input.canSendPrefix(inputValue)");
    expect(tab).toContain("continuousRef.current?.onTyping()");
    expect(tab).toContain("input.acceptGhostSuggestion(remainder)");
    expect(tab).not.toContain("dismissPrediction");
    const mobile = section(chatPanel, "const handleAcceptGhostSuggestion =", "}, [visibleCompletion");
    expect(mobile).toContain("acceptGhostSuggestion(visibleCompletion)");
    expect(mobile).not.toContain("dismissPrediction");
    expect(chatPanel).toContain("ghostSuggestionRemainder: visibleCompletion");
    expect(chatPanel).toContain("if (!enabled) continuousRef.current?.dismissPrediction()");
    expect(chatPanel).toContain("subscribeComposerInlineCompletionPreference(applyTabAutocomplete)");
  });
});
