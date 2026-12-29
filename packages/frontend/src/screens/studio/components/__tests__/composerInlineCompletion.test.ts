/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";

import {
  COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY,
  buildComposerInlineCompletionPath,
  buildComposerInlineSuggestion,
  normalizeComposerCompletionTail,
  readComposerInlineCompletionPreference,
  shouldRequestComposerInlineCompletion,
  subscribeComposerInlineCompletionPreference,
  writeComposerInlineCompletionPreference,
} from "../composerInlineCompletion";

describe("composerInlineCompletion", () => {
  it("builds a stable synthetic path for the active conversation", () => {
    expect(buildComposerInlineCompletionPath("conv-123")).toBe(".instafy/chat/conv-123.md");
    expect(buildComposerInlineCompletionPath(null)).toBe(".instafy/chat/composer.md");
  });

  it("only requests completions when the composer draft is eligible", () => {
    expect(
      shouldRequestComposerInlineCompletion({
        projectId: "project-1",
        inputValue: "can you exp",
        anyAgentsEnabled: true,
        credentialsReady: true,
        hasImageAttachments: false,
        onboardingInputLocked: false,
        sendingAttachment: false,
        inlineCompletionEnabled: true,
      }),
    ).toBe(true);

    expect(
      shouldRequestComposerInlineCompletion({
        projectId: "project-1",
        inputValue: "/lea",
        anyAgentsEnabled: true,
        credentialsReady: true,
        hasImageAttachments: false,
        onboardingInputLocked: false,
        sendingAttachment: false,
        inlineCompletionEnabled: true,
      }),
    ).toBe(false);
  });

  it("builds the full ghost suggestion text from the completion tail", () => {
    expect(buildComposerInlineSuggestion("can you exp", "lain that?")).toBe("can you explain that?");
    expect(buildComposerInlineSuggestion("can you exp", "")).toBeNull();
  });

  it("completes at a word break without duplicating spacing or accepting unexpected content", () => {
    const input = "why would you use ";
    expect(buildComposerInlineSuggestion(input, " a composite key")).toBe(input + "a composite key");
    for (const tail of ["", "  ", input + "a composite key", "a\nsecond message", "@someone", "a\u202ehidden word"]) {
      expect(buildComposerInlineSuggestion(input, tail)).toBeNull();
    }
  });

  it.each(["/tools", "ask @sage", "second\nline", "api_key=example", "x".repeat(2001)])(
    "keeps ineligible text out of personal inline completions", inputValue => {
      expect(shouldRequestComposerInlineCompletion({
        projectId: "project-1", inputValue, anyAgentsEnabled: true, credentialsReady: true,
        hasImageAttachments: false, onboardingInputLocked: false, sendingAttachment: false,
        inlineCompletionEnabled: true,
      })).toBe(false);
    });

  it("inserts a bridge space after sentence punctuation when the tail starts with a word", () => {
    expect(buildComposerInlineSuggestion("hello how are you?", "I can help")).toBe(
      "hello how are you? I can help",
    );
    expect(normalizeComposerCompletionTail("hello.", "Thanks")).toBe(" Thanks");
  });

  it("does not add an extra space when the tail already begins with spacing or punctuation", () => {
    expect(normalizeComposerCompletionTail("hello?", " thanks")).toBe(" thanks");
    expect(normalizeComposerCompletionTail("hello?", "...and more")).toBe("...and more");
  });

  it("keeps ghost text off unless the user opted in", () => {
    const eligible = {
      projectId: "project-1",
      inputValue: "can you exp",
      anyAgentsEnabled: true,
      credentialsReady: true,
      hasImageAttachments: false,
      onboardingInputLocked: false,
      sendingAttachment: false,
    };
    expect(shouldRequestComposerInlineCompletion({ ...eligible, inlineCompletionEnabled: false })).toBe(false);
    expect(shouldRequestComposerInlineCompletion({ ...eligible, inlineCompletionEnabled: true })).toBe(true);
  });

  it("reads the opt-in from storage and defaults to off", () => {
    expect(readComposerInlineCompletionPreference(null)).toBe(false);
    expect(readComposerInlineCompletionPreference({ getItem: () => null })).toBe(false);
    expect(readComposerInlineCompletionPreference({ getItem: () => "1" })).toBe(true);
    expect(
      readComposerInlineCompletionPreference({
        getItem: () => {
          throw new Error("blocked");
        },
      }),
    ).toBe(false);
  });

  it("applies revocation and storage clears across tabs without replaying stale opt-ins", () => {
    const key = COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY;
    const notify = (key: string | null, newValue: string | null = null) =>
      window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
    const observed: boolean[] = [];
    writeComposerInlineCompletionPreference(true);
    const unsubscribe = subscribeComposerInlineCompletionPreference(enabled => observed.push(enabled));
    try {
      notify("unrelated");
      window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: sessionStorage }));
      writeComposerInlineCompletionPreference(false);
      notify(key, "0");
      notify(key, "1");
      writeComposerInlineCompletionPreference(true);
      notify(key, "1");
      localStorage.clear();
      notify(null);
    } finally {
      unsubscribe();
      localStorage.removeItem(key);
    }
    notify(key);
    expect(observed).toEqual([true, false, false, true, false]);
  });
});
