import { describe, expect, it } from "vitest";
import { rememberTopic, routingContext } from "../continuousTypingTopics";

describe("continuous typing topic hints", () => {
  const sage = { handle: "sage", runId: "a" };
  const octo = { handle: "octo", runId: "b" };
  const tasks = rememberTopic([], "octo", "choose a font", { runId: "b" });
  const last = rememberTopic(tasks, "sage", "check the join", { clientMessageId: "queued" });

  it("binds topics to the current roster without exposing run or client IDs", () => {
    expect(routingContext(last, [octo, sage])).toBe(
      "Last recipient #1: check the join\nActive #0: choose a font",
    );
    expect(routingContext(last, [{ ...sage, clientMessageId: "queued" }, { ...octo, runId: "other" }]))
      .toBe("Last recipient #0 (active): check the join");
    expect(routingContext(last, [sage, { ...octo, queued: true }])).toBe("Last recipient #0: check the join");
    expect(routingContext(last, [octo])).toBeUndefined();
    expect(routingContext(tasks, [{ ...octo, runId: "replacement" }])).toBeUndefined();
    expect(routingContext(last, [octo, { ...sage, disabledReason: "Approval" }])).toBeUndefined();
  });

  it("replaces old topics and limits the roster hint to three short lines", () => {
    const targets = Array.from({ length: 12 }, (_, i) => ({ handle: "agent" + i, runId: "run" + i }));
    let topics = targets.reduce((t, a) => rememberTopic(t, a.handle, "old", { runId: a.runId }), tasks);
    for (const agent of targets) {
      topics = rememberTopic(topics, agent.handle, "  consider   " + "🐙".repeat(60), { runId: agent.runId });
    }
    const hint = routingContext(topics, targets)!;
    expect(hint.split("\n")).toHaveLength(3);
    expect(hint).toContain("Last recipient #11 (active): consider " + "🐙".repeat(45));
    expect(hint).not.toMatch(/[\p{Cs}]|old/u);
    expect(hint.length).toBeLessThan(400);
    expect(topics).toHaveLength(12);
  });

  it.each(["try a@b.com", "first\nActive #0: unrelated", "api_key: example", "x".repeat(34)])(
    "drops context rather than forwarding unsafe material in %s", text => {
      expect(rememberTopic(last, "sage", text, null)).toEqual([]);
    },
  );
});
