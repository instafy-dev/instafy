import { describe, expect, it } from "vitest";
import { RUN_FAILURE_NO_CREDITS_TEXT, resolveRunFailurePresentation } from "../runFailurePresentation";

// The proxy's 424 for a sign-in it could not renew, as Codex quotes it: a
// request refused before any model answered, which Instafy AI refunds.
const PROXY_REFRESH_FAILED =
  "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
const PROVIDER_400 =
  "unexpected status 400 Bad Request: The upstream provider rejected the request., url: http://proxy:8789/v1/responses";
const NO_FINAL_ANSWER =
  "Codex completed without returning a final assistant message after retry. The run trace contains the raw Codex events for debugging.";
const MACHINE_LOST =
  "This run was interrupted when its runtime stopped and was not resumed within 15 minutes. Send it again if you still need it.";
const INSTAFY_AI_LIMIT = "You’ve hit your usage limit. Try again at 2026-11-14 23:03 UTC.";

function failure(error: string, extra: Record<string, unknown>) {
  return resolveRunFailurePresentation({
    metadata: {
      source: "agent",
      outcome: "failed",
      messageType: "error",
      jobId: "job-1",
      errorMessage: error,
      ...extra,
    },
    content: error,
    assumeFailed: true,
  });
}

/** The controller's sum of what everything the failure's message started cost. */
function credits(used: number) {
  return { messageCredits: { used, promptIds: ["prompt-1"] } };
}

describe("a failure whose message used no credits", () => {
  it("says so for a refused request, a refused sign-in and a turn that left nothing, on Instafy AI", () => {
    for (const [error, kind] of [
      [PROXY_REFRESH_FAILED, "ai_unavailable"],
      [PROVIDER_400, "ai_unavailable"],
      [NO_FINAL_ANSWER, "missing_final_message"],
    ] as const) {
      const presentation = failure(error, { aiAccessMode: "managed", ...credits(0) });
      expect(presentation?.kind, error).toBe(kind);
      expect(presentation?.usedNoCredits, error).toBe(true);
    }
    // A turn the sweep gave up on carries no access mode of its own.
    const expired = failure(MACHINE_LOST, { source: "controller", kind: "interrupted_run_expired", ...credits(0) });
    expect(expired?.kind).toBe("interrupted_run_expired");
    expect(expired?.usedNoCredits).toBe(true);
    expect(RUN_FAILURE_NO_CREDITS_TEXT).toBe("This message used no credits.");
  });

  it("says nothing of credits when the message used any, or when nothing added it up", () => {
    // Its routed card, an earlier try or the turn itself was charged.
    expect(failure(PROXY_REFRESH_FAILED, { aiAccessMode: "managed", ...credits(1) })?.usedNoCredits).toBeUndefined();
    expect(failure(NO_FINAL_ANSWER, { aiAccessMode: "managed", ...credits(3) })?.usedNoCredits).toBeUndefined();
    // A failure written before the sum existed, or one the controller could not add up.
    expect(failure(PROXY_REFRESH_FAILED, { aiAccessMode: "managed" })?.usedNoCredits).toBeUndefined();
    for (const messageCredits of [{ used: "0" }, { used: null }, 0, "0"]) {
      expect(
        failure(PROXY_REFRESH_FAILED, { aiAccessMode: "managed", messageCredits })?.usedNoCredits,
        JSON.stringify(messageCredits),
      ).toBeUndefined();
    }
  });

  it("says nothing of credits on the person's own AI, which never uses them", () => {
    for (const aiAccessMode of ["byoc", "claude-code"]) {
      expect(failure(PROXY_REFRESH_FAILED, { aiAccessMode, ...credits(0) })?.usedNoCredits, aiAccessMode).toBeUndefined();
    }
  });

  it("adds no second credits line to Instafy AI's usage limit, which already says it", () => {
    const presentation = failure(INSTAFY_AI_LIMIT, { aiAccessMode: "managed", ...credits(0) });
    expect(presentation?.kind).toBe("provider_usage_limit");
    expect(presentation?.friendlyText).toContain("not your credits or your plan");
    expect(presentation?.usedNoCredits).toBeUndefined();
  });
});
