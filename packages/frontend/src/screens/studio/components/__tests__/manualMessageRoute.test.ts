import { afterEach, describe, expect, it, vi } from "vitest";
import type { requestComposerDecision } from "../../../../services/runtimeController/composerDecision";
import { chooseManualRecipient } from "../manualMessageRoute";

const agents = [
  { handle: "sage", description: "Database engineer. Private connection instructions." },
  { handle: "octo", isDefault: true },
];
const text = "how do joins work";
const choose = (decide: typeof requestComposerDecision) =>
  chooseManualRecipient(text, agents, "project", "connection", decide);

describe("manual recipient selection", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("uses the same public role labels as Auto, with the entire sent message and no split", async () => {
    const decide = vi.fn<typeof requestComposerDecision>().mockResolvedValue({
      decision: "send", recipient: 0, prefix: text,
    });
    expect(await choose(decide)).toBe("sage");
    expect(decide).toHaveBeenCalledOnce();
    const [request] = decide.mock.calls[0];
    expect(request).toMatchObject({
      prefix: text, suffix: "", wholeRequest: true, defaultCandidate: 1,
      projectId: "project", credentialId: "connection",
    });
    expect(request.candidates?.[0]).toContain("Databases");
    expect(request.candidates?.[0]).not.toContain("Private");
  });

  it("never applies a partial, unavailable or out-of-range choice to the whole message", async () => {
    for (const decision of [
      { decision: "send", recipient: 0, prefix: "how do" },
      { decision: "send", recipient: 2, prefix: text },
      { decision: "wait" }, { decision: "clarify" }, { decision: "unavailable" },
    ] as const) {
      expect(await choose(async () => decision)).toBe("octo");
    }
    expect(await choose(async () => { throw new Error("offline"); })).toBe("octo");
  });

  it("does not consult the model for protected text or invent a default specialist", async () => {
    const decide = vi.fn<typeof requestComposerDecision>();
    expect(await chooseManualRecipient("password: example", agents, "p", "c", decide)).toBe("octo");
    expect(await chooseManualRecipient(text, [agents[0], { handle: "echo" }], "p", null, decide)).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });

  it("aborts a slow decision and ignores a late specialist choice", async () => {
    vi.useFakeTimers();
    const result = choose(({ signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({ decision: "send", recipient: 0, prefix: text }));
    }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBe("octo");
  });
});
