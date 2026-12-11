import { describe, expect, it } from "vitest";
import {
  carriedChoiceAnswer,
  choiceAnswerMetadata,
  isChoiceAnswer,
  readChoiceAnswerAgentHandle,
  withoutChoiceAnswer,
} from "../choiceAnswer";

describe("what a press on a question's button says beside its words", () => {
  const press = choiceAnswerMetadata("octo");

  it("names the agent that asked", () => {
    expect(isChoiceAnswer(press)).toBe(true);
    expect(readChoiceAnswerAgentHandle(press)).toBe("octo");
  });

  it("is a press also where no agent is named", () => {
    const unnamed = choiceAnswerMetadata(null);
    expect(isChoiceAnswer(unnamed)).toBe(true);
    expect(readChoiceAnswerAgentHandle(unnamed)).toBeNull();
  });

  it("is read back from the message the controller stored", () => {
    const stored = { runId: "run-1", prompt_metadata: { ...press, client: { userId: "user-1" } } };
    expect(isChoiceAnswer(stored)).toBe(true);
    expect(readChoiceAnswerAgentHandle(stored)).toBe("octo");
  });

  it("is all a resend keeps of the prompt's metadata", () => {
    expect(carriedChoiceAnswer({ ...press, runId: "run-1", input: { device: "d" } })).toEqual(press);
    expect(carriedChoiceAnswer({ prompt_metadata: press })).toEqual(press);
    expect(carriedChoiceAnswer({ runId: "run-1" })).toEqual({});
  });

  it("goes once the person has changed the words, and the rest stays", () => {
    expect(withoutChoiceAnswer({ ...press, runId: "run-1" })).toEqual({ runId: "run-1" });
    expect(withoutChoiceAnswer(null)).toEqual({});
  });

  it("is on no other message", () => {
    for (const metadata of [null, undefined, "octo", {}, { choiceAnswer: "octo" }, { agent: { handle: "octo" } }]) {
      expect(isChoiceAnswer(metadata)).toBe(false);
      expect(readChoiceAnswerAgentHandle(metadata)).toBeNull();
      expect(carriedChoiceAnswer(metadata)).toEqual({});
    }
  });
});
