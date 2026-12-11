import { describe, expect, it } from "vitest";
// Registers the Claude Code turn engine, as the app does.
import "../../../../features/applicationFrontendFeatureComposition";
import {
  messageWaitsForBusyAgents,
  requireExpectedJobForSteer,
  resolveComposerPrimaryActionMode,
  resolveExpectedSteerJobId,
  resolveSteerableComposerRuns,
  resolveSteerTargetRun,
  runTakesSteering,
} from "../composerSendMode";

describe("runTakesSteering", () => {
  it("never steers a Claude Code turn, which takes no words while it runs", () => {
    const claudeCodeRun = {
      metadata: {
        jobId: "55555555-5555-4555-8555-555555555555",
        agent: { handle: "claudy" },
        aiAccessMode: "claude-code",
        claudeCode: { version: 1, loginId: "66666666-6666-4666-8666-666666666666" },
      },
    };
    expect(runTakesSteering(claudeCodeRun)).toBe(false);
  });

  it("steers any other turn, and a run whose stamp a client could have written", () => {
    expect(runTakesSteering({ metadata: { agent: { handle: "codey" }, aiAccessMode: "byoc" } })).toBe(true);
    expect(runTakesSteering({ metadata: null })).toBe(true);
    // Only the controller's whole stamp counts as a Claude Code turn.
    expect(runTakesSteering({ metadata: { aiAccessMode: "claude-code" } })).toBe(true);
  });
});

describe("resolveSteerableComposerRuns", () => {
  const silentEvaluationRun = {
    id: "11111111-1111-4111-8111-111111111111",
    metadata: {
      jobId: "22222222-2222-4222-8222-222222222222",
      groupParticipation: {
        decision: "agent_evaluation",
        reason: "skill_mode_ambient",
      },
    },
  };
  const directRun = {
    id: "33333333-3333-4333-8333-333333333333",
    metadata: {
      jobId: "44444444-4444-4444-8444-444444444444",
      agent: { handle: "octo" },
    },
  };

  it("hides silent agent evaluations without hiding direct cross-device runs", () => {
    expect(resolveSteerableComposerRuns([silentEvaluationRun, directRun], [])).toEqual([
      directRun,
    ]);
  });

  it("allows an agent evaluation to become steerable once it starts speaking", () => {
    const messages = [
      {
        id: "assistant-1",
        role: "assistant" as const,
        content: "I found something relevant.",
        timestamp: Date.now(),
        metadata: { runId: silentEvaluationRun.id },
      },
    ];

    expect(resolveSteerableComposerRuns([silentEvaluationRun], messages)).toEqual([
      silentEvaluationRun,
    ]);
  });
});

describe("resolveComposerPrimaryActionMode", () => {
  it("steers only a matching active agent", () => {
    expect(
      resolveComposerPrimaryActionMode({
        isAssistantActive: true,
        targetAgentHandles: ["reviewer"],
        activeAgentHandles: new Set(["reviewer"]),
      }),
    ).toBe("steer");
    expect(
      resolveComposerPrimaryActionMode({
        isAssistantActive: true,
        targetAgentHandles: ["planner"],
        activeAgentHandles: new Set(["reviewer"]),
      }),
    ).toBe("send");
  });

  it("never steers an untargeted record-only human message", () => {
    expect(
      resolveComposerPrimaryActionMode({
        isAssistantActive: true,
        targetAgentHandles: [],
        activeAgentHandles: new Set(["octo"]),
      }),
    ).toBe("send");
  });

  it("sends a message that also names an idle agent, which then starts at once", () => {
    // "@clara …, @codey …" while @codey works: a steer would hand @clara's
    // part to @codey's turn.
    expect(
      resolveComposerPrimaryActionMode({
        isAssistantActive: true,
        targetAgentHandles: ["clara", "codey"],
        activeAgentHandles: new Set(["codey"]),
      }),
    ).toBe("send");
    expect(
      resolveComposerPrimaryActionMode({
        isAssistantActive: true,
        targetAgentHandles: ["clara", "codey"],
        activeAgentHandles: new Set(["clara", "codey"]),
      }),
    ).toBe("steer");
  });
});

describe("messageWaitsForBusyAgents", () => {
  const waits = (
    targetAgentHandles: string[],
    active: string[],
    queued: string[] = [],
    isAssistantActive = true,
  ) =>
    messageWaitsForBusyAgents({
      isAssistantActive,
      targetAgentHandles,
      activeAgentHandles: new Set(active),
      queuedAgentHandles: new Set(queued),
    });

  it("sends a message that names an idle agent beside a busy one", () => {
    // "@clara …, @claudy …" while @claudy works: @clara starts now, and the
    // controller has @claudy's part wait for @claudy's turn.
    expect(waits(["clara", "claudy"], ["claudy"])).toBe(false);
    expect(waits(["clara"], ["claudy"])).toBe(false);
  });

  it("holds a message whose agents are all at work", () => {
    expect(waits(["claudy"], ["claudy"])).toBe(true);
    expect(waits(["clara", "claudy"], ["clara", "claudy", "codey"])).toBe(true);
  });

  it("holds a message behind one queued before it for one of its agents", () => {
    expect(waits(["clara", "claudy"], ["claudy"], ["claudy"])).toBe(true);
    expect(waits(["clara", "claudy"], ["claudy"], ["clara"])).toBe(true);
    // A queued message to other agents holds none of its own.
    expect(waits(["clara", "claudy"], ["claudy"], ["codey"])).toBe(false);
  });

  it("holds while it cannot tell which agents are at work, and never in an idle chat", () => {
    expect(waits(["clara", "claudy"], [])).toBe(true);
    expect(waits([], ["claudy"])).toBe(true);
    expect(waits(["claudy"], ["claudy"], ["claudy"], false)).toBe(false);
  });
});

describe("resolveSteerTargetRun", () => {
  const RUNNING = "11111111-1111-4111-8111-111111111111";
  const WAITING = "22222222-2222-4222-8222-222222222222";
  const OTHER = "33333333-3333-4333-8333-333333333333";
  const running = { id: RUNNING, status: "in_progress" as const, metadata: { agent: { handle: "codey" } } };
  // @codey's part of a later message, which waits for @codey's running turn
  // (D61), and another agent's running turn.
  const waiting = {
    id: WAITING,
    status: "queued" as const,
    metadata: {
      agent: { handle: "codey" },
      takesTurns: { version: 1, after: [{ runId: RUNNING, agent: "codey" }] },
    },
  };
  const other = { id: OTHER, status: "in_progress" as const, metadata: { agent: { handle: "clara" } } };
  const pageRuns = { [RUNNING]: running, [WAITING]: waiting, [OTHER]: other };
  const target = (targetAgentHandles: string[], steeringRuns = [running, waiting, other]) =>
    resolveSteerTargetRun({
      steeringRuns,
      targetAgentHandles,
      steerableAgentHandles: new Set(["codey", "clara"]),
      runs: pageRuns,
    });

  it("steers a busy agent's running turn, not its part that waits behind it", () => {
    expect(target(["codey"])).toBe(running);
  });

  it("steers none when several turns could be meant, or none", () => {
    expect(target(["codey", "clara"])).toBeNull();
    expect(target(["octo"])).toBeNull();
  });

  it("steers the waiting turn once the turn it waited for has ended", () => {
    const ended = { ...pageRuns, [RUNNING]: { ...running, status: "success" as const } };
    expect(
      resolveSteerTargetRun({
        steeringRuns: [waiting],
        targetAgentHandles: ["codey"],
        steerableAgentHandles: new Set(["codey"]),
        runs: ended,
      }),
    ).toBe(waiting);
  });
});

describe("resolveExpectedSteerJobId", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const jobId = "22222222-2222-4222-8222-222222222222";

  it("uses an explicit agent-job id", () => {
    expect(
      resolveExpectedSteerJobId({
        id: runId,
        metadata: { jobId },
      }),
    ).toBe(jobId);
  });

  it("does not mistake the RunRecord id for an agent-job id", () => {
    expect(
      resolveExpectedSteerJobId({
        id: runId,
        metadata: { runId },
      }),
    ).toBeNull();
    expect(resolveExpectedSteerJobId({ id: runId, metadata: null })).toBeNull();
  });

  it("uses one exact job id from message upserts for the active run", () => {
    expect(
      resolveExpectedSteerJobId(
        { id: runId, metadata: { runId } },
        [
          {
            role: "assistant",
            metadata: {
              runId: "33333333-3333-4333-8333-333333333333",
              jobId: "44444444-4444-4444-8444-444444444444",
            },
          },
          { role: "assistant", metadata: { runId, jobId } },
          { role: "assistant", metadata: { run_id: runId, job_id: jobId } },
        ],
      ),
    ).toBe(jobId);
  });

  it("falls back safely when one run reports multiple job ids", () => {
    expect(
      resolveExpectedSteerJobId(
        { id: runId, metadata: null },
        [
          { role: "assistant", metadata: { runId, jobId } },
          {
            role: "assistant",
            metadata: {
              runId,
              jobId: "55555555-5555-4555-8555-555555555555",
            },
          },
        ],
      ),
    ).toBeNull();
  });

  it("ignores human, nested, and malformed routing hints", () => {
    expect(
      resolveExpectedSteerJobId(
        { id: runId, metadata: { jobId: "not-a-uuid" } },
        [
          { role: "user", metadata: { runId, jobId } },
          {
            role: "assistant",
            metadata: { details: { runId, jobId } },
          },
        ],
      ),
    ).toBeNull();
  });

  it("fails closed when run metadata and its assistant messages disagree", () => {
    expect(
      resolveExpectedSteerJobId(
        { id: runId, metadata: { jobId } },
        [
          {
            role: "assistant",
            metadata: {
              runId,
              jobId: "55555555-5555-4555-8555-555555555555",
            },
          },
        ],
      ),
    ).toBeNull();
  });
});

describe("requireExpectedJobForSteer", () => {
  it("falls back to send when the active job cannot be fenced exactly", () => {
    expect(requireExpectedJobForSteer("steer", null)).toBe("send");
    expect(requireExpectedJobForSteer("steer", "job-1")).toBe("steer");
    expect(requireExpectedJobForSteer("send", "job-1")).toBe("send");
  });
});
