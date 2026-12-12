import { describe, expect, it } from "vitest";
import { agentPromptSegment, agentSteps } from "../agentHandoff";

const allowed = ["build", "review", "octo"];

describe("handoff routing", () => {
  it.each(["then", "and THEN", "after this", "when that's done", "once finished", "afterwards:"])(
    "recognizes an explicit dependency introduced by %s",
    (link) => {
      const draft = ` @build Fix a.js, ${link} @review check a.js`;
      expect(agentSteps(draft, allowed).map((s) => s.dependent)).toEqual([false, true]);
      expect(agentPromptSegment(draft, "build", allowed)).toBe("@build Fix a.js");
      expect(agentPromptSegment(draft, "@review", allowed)).toBe("@review check a.js");
    },
  );

  it("recognizes an opening link, and ignores code spans and word endings", () => {
    expect(agentSteps("@build work @review next check", allowed)[1]?.dependent).toBe(true);
    expect(agentSteps("@build write `@octo` strengthen @review review", allowed).map((s) => s.dependent))
      .toEqual([false, false]);
  });

  it.each([
    "@build and @review do both",
    "Both of you @build make a plan, then @review check",
    "@build fix, then @review test, then @build summarize",
    "@build see `@octo` for context, then @review check",
    "@build then @review translate",
  ])("never infers an isolated retry for %s", (text) => {
    expect(agentPromptSegment(text, "build", allowed)).toBeNull();
  });
});
