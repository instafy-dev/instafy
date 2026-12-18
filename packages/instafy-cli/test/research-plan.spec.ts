import { describe, expect, it } from "vitest";
import { expandBranch, parsePlan, planPrompt, readBrief, taskPrompt, withVerification, type Task } from "../src/research-plan.js";

const sources = { rules: "Apply all limits", bids: "A", inspection: "Pass" };
const names = Object.keys(sources);
const node: Task = { id: "cost", owner: "root", sources: ["rules", "bids"], needs: [], task: "Price", helper: false };
const other = { ...node, id: "audit", sources: ["inspection"] };
const child = { ...node, id: "price", owner: "cost", sources: ["bids"] };
const parse = (nodes: unknown[]) => parsePlan(JSON.stringify({ nodes }), names, true);

describe("research evidence graph", () => {
  it("adds implicit child dependencies and preserves a shared input only once", () => {
    const plan = parse([child, { ...node, needs: ["price"] }, { ...other, needs: ["price"] }]);
    expect(plan.map(n => n.needs)).toEqual([[], ["price"], ["price"]]);
    expect(parse([])).toEqual([]);
  });

  it("verifies once when the only top-level task is itself a coordinator", () => {
    const plan = parse([node, child, { ...other, owner: node.id, needs: ["price"] }]);
    const reduced = withVerification(plan, names);
    expect(reduced.map(t => [t.id, t.owner, t.needs])).toEqual([
      ["price", "root", []], ["audit", "root", ["price"]], ["root", "", ["price", "audit"]],
    ]);
    expect(reduced[2].task).toBe(node.task);
    expect(reduced[2].sources).toEqual(names);
  });

  it.each([
    [node, node], [{ ...node, id: "plan" }], [{ ...node, id: "root" }],
    [{ ...node, sources: ["missing"] }], [{ ...node, sources: [] }],
    [{ ...node, needs: ["missing"] }], [{ ...node, owner: "absent" }],
    [node, { ...child, needs: ["cost"] }], [{ ...node, owner: "price" }, child],
    [node, child, { ...other, needs: ["cost"], helper: true }],
    [{ ...node, helper: true }, child],
    Array.from({ length: 11 }, (_, i) => ({ ...node, id: "n" + i })),
    Array.from({ length: 5 }, (_, i) => ({ ...node, id: "n" + i, owner: i ? "n" + (i - 1) : "root" })),
  ].map(nodes => ({ nodes })))("rejects malformed, cyclic or unbounded work %#", ({ nodes }) => {
    expect(() => parse(nodes)).toThrow(/Invalid research plan/);
  });

  it("restricts recursive splits to scoped evidence and namespaced IDs", () => {
    const pieces = [{ ...child, owner: "root" }, { ...other, sources: ["rules"] }];
    const split = (subprojects: Task[], depth = 1) => expandBranch(JSON.stringify({ subprojects }), node, depth);
    expect(split(pieces)?.map(t => [t.id, t.owner])).toEqual([["cost.price", "cost"], ["cost.audit", "cost"]]);
    expect(() => split(pieces, 4)).toThrow();
    expect(() => split([pieces[0], other])).toThrow();
    expect(() => split([pieces[0], node])).toThrow();
    expect(() => split([pieces[0], { ...pieces[1], helper: true }])).toThrow();
    expect(() => split([pieces[0], { ...pieces[1], needs: ["cost"] }])).toThrow();
  });

  it("keeps the plan independent of table rows and the helper independent of model text", () => {
    const brief = readBrief(JSON.stringify({ question: "Compare", sources }));
    const input = planPrompt({ ...brief, sources: { ...sources, "rows.csv": "id,cost\na,42" } }, true);
    expect(input).toContain("Apply all limits");
    expect(input).toContain("id,cost");
    expect(input).not.toContain("a,42");
    const text = taskPrompt(brief, { ...child, helper: true, task: "rogue" }, { other: "generated" });
    expect(text).toContain('"bids":"A"');
    expect(text).not.toMatch(/rogue|generated|inspection|Apply all limits/);
    expect(() => parsePlan(JSON.stringify({ nodes: [{ ...node, helper: true }] }), names, false)).toThrow();
  });
});
