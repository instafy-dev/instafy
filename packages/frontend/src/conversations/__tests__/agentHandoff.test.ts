import { describe, expect, it } from "vitest";
import { agentPromptSegment, agentSteps } from "../agentHandoff";

const allowed = ["build", "review", "octo"];

describe("handoff routing", () => {
  it.each([
    "@build fix, then @review and @octo test",
    "@build fix, @review + @octo next test",
    "@build log `@review`, then @review, @octo check",
    "@build log\n> `@octo logs\nthen @review & @octo verify",
  ])("shares the prerequisite across the assignment group in %s", (text) => {
    const steps = agentSteps(text, allowed);
    expect(steps.map((s) => [s.handle, s.dependent, s.startsGroup])).toEqual([
      ["build", false, true], ["review", true, true], ["octo", true, false],
    ]);
  });

  it("distinguishes references from a repeated instruction", () => {
    expect(agentSteps("@build fix, then @review ask @build", allowed).at(-1)?.repeatedTask).toBe(false);
    expect(agentSteps("@build fix, then @review verify, then @build revise", allowed).at(-1)?.repeatedTask).toBe(true);
    expect(agentSteps("Please @build fix, then @review test", allowed).some((s) => s.dependent)).toBe(false);
    expect(agentSteps("@build email dev@review.com and post: @octo", allowed)).toHaveLength(1);
  });

  it("keeps all instructions together for a single recipient", () => {
    const draft = "@build fix, then @Build test `@review`\n> ask @octo";
    expect(agentSteps(draft, allowed)).toMatchObject([
      { handle: "build", segment: draft, dependent: false, repeated: false, repeatedTask: false },
    ]);
    expect(agentSteps("@build fix, then @other review, then @build revise", allowed).at(-1)?.repeatedTask).toBe(true);
  });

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
