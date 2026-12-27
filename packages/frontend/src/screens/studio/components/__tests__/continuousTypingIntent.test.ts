import { describe, expect, it } from "vitest";
import { blocksContinuousSplit, continuousTypingIntent, shouldSteerContinuousTyping } from "../continuousTypingIntent";

const first = "Make the title red.";

describe("continuous typing delivery to a busy agent", () => {
  it.each([
    "make it two words", "  @Sage   then make it two words", "Can you keep that shorter?",
    "No, I meant Tokyo", "actually use a blue title", "please change its color to red",
    "instead use five pages", "it should fit in one line", "rewrite it without the header",
    "use five pages instead", "keep it under ten words", "then make that one sentnce",
  ])("steers revisions like '%s' into the current answer", value => {
    expect(shouldSteerContinuousTyping(value)).toBe(true);
  });

  it.each([
    "give me a headline for Rome", "then give me teh hex value for black hex only",
    "@octo what is the hex code for black", "do the same with 5 pages",
    "then do the same wiht 5 pagse digits only", "also show me another option",
    "explain how that woudl keep teh composer compact in one sentnce",
    "make a table of colors and explain it", "what did I actually say?",
    "give me a headline for Rome no I meant Paris", "actually wait", "scratch that", "",
  ])("keeps '%s' from superseding an earlier request", value => {
    expect(shouldSteerContinuousTyping(value)).toBe(false);
  });
});

describe("continuous typing intent", () => {
  it.each([
    "actually wait", "Actually, WAIT!", "wait stop", "wait, stop.", "scratch that", "cancel that",
    "never mind", "Nevermind!", "actually stop", "actually wait I need to check something",
  ])("holds '%s' before and after the previous request leaves the editor", command => {
    for (const before of ["", "change it ", first, first + " Also check the footer — "]) {
      const value = before + command;
      expect(continuousTypingIntent(value)).toBe("cancel");
      expect(blocksContinuousSplit(value, before)).toBe(true);
      expect(blocksContinuousSplit(value, value)).toBe(true);
    }
  });

  it.each([
    "add a wait button", "what does never mind mean", "explain the phrase scratch that",
    "should we actually wait for the build", "we should actually wait for an answer",
    "what did I actually say", "wait for the server to respond", "stop the timer at zero",
    "set the title to “actually wait”", 'show a "never mind" button', "please stop the spinner",
  ])("does not pause halfway through typing '%s'", value => {
    for (let i = 1; i <= value.length; i++) {
      expect(continuousTypingIntent(value.slice(0, i))).toBeNull();
    }
    expect(blocksContinuousSplit(first + " " + value, first)).toBe(false);
  });

  it.each(["actually make it blue", "no i meant a blue title", "No, I meant the icon", "I meant blue"])(
    "keeps '%s' attached to the request it replaces",
    correction => {
      const combined = first + " " + correction;
      expect(continuousTypingIntent(correction)).toBe("correction");
      expect(continuousTypingIntent(combined)).toBe("correction");
      expect(blocksContinuousSplit(combined, first)).toBe(true);
      expect(blocksContinuousSplit(combined, combined)).toBe(false);
      expect(blocksContinuousSplit(combined + " then show me the diff", combined)).toBe(false);
    },
  );

  it("does not split within a correction or stop watching for a later cancellation", () => {
    const replacement = first + " no i meant blue";
    for (const ending of [" no", " no i", " no i meant"]) {
      expect(blocksContinuousSplit(replacement, first + ending)).toBe(true);
    }
    expect(continuousTypingIntent(replacement + " actually wait")).toBe("cancel");
  });

  it.each(["actua", "wai", "exc", "unle", "witho", "don’", "do n", "no i m", "scratch th", "never m"])(
    "rechecks the proposed cut while '%s' may be a qualifier",
    fragment => {
      const value = first + " " + fragment;
      expect(continuousTypingIntent(value)).toBeNull();
      expect(blocksContinuousSplit(value, first)).toBe(true);
    },
  );

  it("blocks a later partial change of mind without restarting for ordinary extra words", () => {
    expect(blocksContinuousSplit(first + " Also check the footer actua", first)).toBe(true);
    expect(blocksContinuousSplit(first + " Also check the footer never mi", first)).toBe(true);
    const next = " Also check the footer";
    for (let i = 0; i <= next.length; i++) {
      expect(blocksContinuousSplit(first + next.slice(0, i), first)).toBe(false);
    }
  });
});
