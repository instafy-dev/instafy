import { describe, expect, it } from "vitest";
import type { RunRecord, RunStatus } from "../../types";
import { mapControllerMessageToChat } from "../conversationMessageUtils";
import {
  buildGroupParticipationMetadata,
  buildUnavailableGroupParticipationMetadata,
  hasVisibleAssistantMessageForRun,
  isSilentRun,
  isSkillModeAmbientDispatchMetadata,
  markPendingAgentEvaluationRun,
  readGroupParticipationAgentDeclined,
  readGroupParticipationAgentEvaluation,
  readRunLastMessage,
  resolveGroupParticipationReplyTargets,
  shouldResolveAmbientGroupParticipation,
  shouldSuppressAgentEvaluationRunPresence,
  withoutSilentRuns,
  type AmbientGroupParticipationEligibility,
} from "../groupParticipation";

const BASE_ELIGIBILITY: AmbientGroupParticipationEligibility = {
  assistantEnabled: true,
  usesDefaultAssistantOnly: true,
  activeHandles: ["octo"],
  targetHandles: ["octo"],
  explicitMentionedHandles: [],
  defaultAssistantHandle: "octo",
  threadKind: null,
  ownerAgentHandle: null,
  hasTerminalCommand: false,
  hasBrowserTask: false,
  hasExplicitAssistantOverride: false,
  replyToOcto: false,
  isAmbientTurn: true,
};

describe("ambient group participation eligibility", () => {
  it("preflights only implicit default-Octo ambient turns", () => {
    const scenarios: Array<{
      label: string;
      patch: Partial<AmbientGroupParticipationEligibility>;
      expected: boolean;
    }> = [
      { label: "plain ambient turn", patch: {}, expected: true },
      {
        label: "explicit @octo mention",
        patch: { explicitMentionedHandles: ["octo"] },
        expected: false,
      },
      {
        label: "assistant-name override",
        patch: { hasExplicitAssistantOverride: true },
        expected: false,
      },
      {
        label: "reply to Octo",
        patch: { replyToOcto: true },
        expected: false,
      },
      {
        label: "terminal command",
        patch: { hasTerminalCommand: true },
        expected: false,
      },
      {
        label: "browser-routed task",
        patch: { hasBrowserTask: true },
        expected: false,
      },
      {
        label: "agent-owned thread",
        patch: { threadKind: "agent", ownerAgentHandle: "octo" },
        expected: false,
      },
      {
        label: "custom agent is active",
        patch: {
          usesDefaultAssistantOnly: false,
          activeHandles: ["octo", "reviewer"],
          targetHandles: ["octo", "reviewer"],
        },
        expected: false,
      },
      {
        label: "sticky custom-agent target",
        patch: { targetHandles: ["reviewer"] },
        expected: false,
      },
      {
        label: "assistant disabled",
        patch: { assistantEnabled: false, activeHandles: [], targetHandles: [] },
        expected: false,
      },
      {
        label: "special child turn",
        patch: { isAmbientTurn: false },
        expected: false,
      },
    ];

    for (const scenario of scenarios) {
      expect(
        shouldResolveAmbientGroupParticipation({
          ...BASE_ELIGIBILITY,
          ...scenario.patch,
        }),
        scenario.label,
      ).toBe(scenario.expected);
    }
  });

  it("distinguishes a reply to Octo from a reply to a human", () => {
    const messages = [
      {
        id: "human-message",
        role: "user" as const,
        content: "I prefer option A",
        timestamp: 1,
      },
      {
        id: "octo-message",
        role: "assistant" as const,
        content: "Option A has the lower migration risk.",
        timestamp: 2,
      },
    ];

    expect(
      resolveGroupParticipationReplyTargets(
        { replyContext: { messageId: "human-message" } },
        messages,
        "octo",
      ),
    ).toEqual({ replyToOcto: false, replyToHuman: true });
    expect(
      shouldResolveAmbientGroupParticipation({
        ...BASE_ELIGIBILITY,
        replyToOcto: false,
      }),
    ).toBe(true);

    expect(
      resolveGroupParticipationReplyTargets(
        { replyContext: { messageId: "octo-message" } },
        messages,
        "octo",
      ),
    ).toEqual({ replyToOcto: true, replyToHuman: false });
    expect(
      shouldResolveAmbientGroupParticipation({
        ...BASE_ELIGIBILITY,
        replyToOcto: true,
      }),
    ).toBe(false);
  });

  it("does not mistake custom agents or controller notices for Octo", () => {
    const messages = [
      {
        id: "custom-agent-message",
        role: "assistant" as const,
        content: "Review complete.",
        timestamp: 1,
        metadata: { agent: { handle: "reviewer" } },
      },
      {
        id: "runtime-notice",
        role: "assistant" as const,
        content: "Runtime is starting.",
        timestamp: 2,
        messageType: "runtime_alert",
      },
    ];

    expect(
      resolveGroupParticipationReplyTargets(
        { replyContext: { messageId: "custom-agent-message" } },
        messages,
        "octo",
      ),
    ).toEqual({ replyToOcto: false, replyToHuman: false });
    expect(
      resolveGroupParticipationReplyTargets(
        { replyContext: { messageId: "runtime-notice" } },
        messages,
        "octo",
      ),
    ).toEqual({ replyToOcto: false, replyToHuman: false });
  });

  it("preserves the skill decision as dispatch metadata", () => {
    expect(
      buildGroupParticipationMetadata({
        decision: "correct",
        domain: "factual",
        reason: "A recent human answer is objectively incorrect.",
        confidence: 97,
        participantCount: 2,
        targetMessageId: "message-2",
        policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
      }),
    ).toEqual({
      decision: "correct",
      domain: "factual",
      reason: "A recent human answer is objectively incorrect.",
      confidence: 97,
      participantCount: 2,
      targetMessageId: "message-2",
      policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
    });
  });

  it("preserves authoritative arithmetic coverage metadata", () => {
    expect(
      buildGroupParticipationMetadata({
        decision: "silent",
        domain: "arithmetic",
        reason: "correct_arithmetic_follow_up_covered_by_human",
        confidence: 100,
        participantCount: 2,
        targetMessageId: "message-1",
        coveredRunId: "run-1",
        coveredJobId: "job-1",
        coverage: "cancel_active_octo",
        policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
      }),
    ).toMatchObject({
      decision: "silent",
      targetMessageId: "message-1",
      coveredRunId: "run-1",
      coveredJobId: "job-1",
      coverage: "cancel_active_octo",
    });
  });

  it("builds a conservative record-only fallback when the resolver is unavailable", () => {
    expect(buildUnavailableGroupParticipationMetadata()).toEqual({
      decision: "silent",
      domain: "ambiguous",
      reason: "participation_resolver_unavailable",
      confidence: 0,
      policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
    });
  });
});

const AGENT_EVALUATION_RUN_METADATA = {
  groupParticipation: {
    decision: "agent_evaluation",
    reason: "skill_mode_ambient",
    enforcedBy: "runtime-controller",
  },
};

describe("skill-mode agent evaluation markers", () => {
  it("reads the server-stamped agent_evaluation run marker", () => {
    expect(
      readGroupParticipationAgentEvaluation(AGENT_EVALUATION_RUN_METADATA),
    ).toEqual({ reason: "skill_mode_ambient", enforcedBy: "runtime-controller" });
    expect(
      readGroupParticipationAgentEvaluation({
        groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
      }),
    ).toBeNull();
    expect(readGroupParticipationAgentEvaluation(null)).toBeNull();
    expect(readGroupParticipationAgentEvaluation({})).toBeNull();
  });

  it("recognizes a skill-mode ambient dispatch from the resolver metadata", () => {
    expect(
      isSkillModeAmbientDispatchMetadata({
        groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
      }),
    ).toBe(true);
    expect(isSkillModeAmbientDispatchMetadata(AGENT_EVALUATION_RUN_METADATA)).toBe(
      true,
    );
    expect(
      isSkillModeAmbientDispatchMetadata({
        groupParticipation: { decision: "respond", reason: "direct_mention" },
      }),
    ).toBe(false);
    expect(
      isSkillModeAmbientDispatchMetadata({
        groupParticipation: { decision: "silent", reason: "skill_mode_ambient" },
      }),
    ).toBe(false);
    expect(isSkillModeAmbientDispatchMetadata(null)).toBe(false);
  });
});

describe("agent evaluation presence suppression", () => {
  const runId = "run-eval-1";

  it("suppresses typing for an agent_evaluation run with no visible output", () => {
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: AGENT_EVALUATION_RUN_METADATA,
        messages: [],
      }),
    ).toBe(true);
  });

  it("keeps typing for direct runs that never carry the marker", () => {
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: {
          agentSelection: { active: ["octo"], mentions: ["octo"] },
        },
        messages: [],
      }),
    ).toBe(false);
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: null,
        pendingAgentEvaluationRunIds: new Set(["some-other-run"]),
        messages: [],
      }),
    ).toBe(false);
  });

  it("shows an automation at work, or waiting, in its own thread also when it may end with nothing to report", () => {
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: {
          groupParticipation: {
            decision: "agent_evaluation",
            reason: "automation_nothing_to_report",
            enforcedBy: "runtime-controller",
          },
          automation: { id: "automation-1", name: "Dependency check" },
        },
        messages: [],
      }),
    ).toBe(false);
  });

  it("restores presence once the run streams a visible assistant message", () => {
    const messages = [
      {
        id: "assistant-1",
        role: "assistant" as const,
        content: "Here is the answer.",
        timestamp: 3,
        metadata: { runId },
      },
    ];
    expect(hasVisibleAssistantMessageForRun(messages, runId)).toBe(true);
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: AGENT_EVALUATION_RUN_METADATA,
        messages,
      }),
    ).toBe(false);
  });

  it("does not treat timeline notices or other runs' bubbles as visible output", () => {
    const messages = [
      {
        id: "notice-1",
        role: "assistant" as const,
        content: "Runtime is starting.",
        timestamp: 1,
        messageType: "runtime_alert",
        metadata: { runId },
      },
      {
        id: "assistant-other-run",
        role: "assistant" as const,
        content: "Unrelated reply.",
        timestamp: 2,
        metadata: { runId: "run-other" },
      },
    ];
    expect(hasVisibleAssistantMessageForRun(messages, runId)).toBe(false);
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: AGENT_EVALUATION_RUN_METADATA,
        messages,
      }),
    ).toBe(true);
  });

  it("suppresses the submitter's awaiting-lease window via local marks", () => {
    const marks = new Set<string>();
    markPendingAgentEvaluationRun(marks, runId);
    // No run record yet (awaiting lease): only the local mark exists.
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId,
        pendingAgentEvaluationRunIds: marks,
        messages: [],
      }),
    ).toBe(true);
    // A direct dispatch in the same session is never marked.
    expect(
      shouldSuppressAgentEvaluationRunPresence({
        runId: "run-direct",
        pendingAgentEvaluationRunIds: marks,
        messages: [],
      }),
    ).toBe(false);
  });

  it.each(["runtime_alert", "run_cancellation"])(
    "keeps a controller %s wire notice from activating ambient presence",
    (kind) => {
      const notice = mapControllerMessageToChat({
        id: "controller-notice",
        conversationId: "conversation-1",
        projectId: "project-1",
        sessionId: null,
        createdBy: null,
        promptId: "prompt-1",
        runId,
        role: "assistant",
        content: "Workspace startup failed. Open Machines to reconnect Instafy Cloud.",
        metadata: {
          source: "controller",
          kind,
          agent: { handle: "octo", displayName: "Octo" },
        },
        createdAt: "2026-01-01T00:00:00Z",
      });

      expect(hasVisibleAssistantMessageForRun([notice], runId)).toBe(false);
      expect(shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: AGENT_EVALUATION_RUN_METADATA,
        messages: [notice],
      })).toBe(true);
      expect(shouldSuppressAgentEvaluationRunPresence({
        runId,
        pendingAgentEvaluationRunIds: new Set([runId]),
        messages: [notice],
      })).toBe(true);
      expect(shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: { agentSelection: { mentions: ["octo"] } },
        messages: [notice],
      })).toBe(false);
      expect(resolveGroupParticipationReplyTargets(
        { replyContext: { messageId: notice.id } },
        [notice],
        "octo",
      )).toEqual({ replyToOcto: false, replyToHuman: false });

      const answer = {
        id: "actual-answer",
        role: "assistant" as const,
        content: "Here is the answer.",
        timestamp: 2,
        metadata: { runId, source: "agent" },
      };
      expect(shouldSuppressAgentEvaluationRunPresence({
        runId,
        runMetadata: AGENT_EVALUATION_RUN_METADATA,
        messages: [notice, answer],
      })).toBe(false);
    },
  );

  it("caps the local mark set by evicting the oldest run id", () => {
    const marks = new Set<string>();
    for (let index = 0; index < 201; index += 1) {
      markPendingAgentEvaluationRun(marks, `run-${index}`);
    }
    expect(marks.size).toBe(200);
    expect(marks.has("run-0")).toBe(false);
    expect(marks.has("run-200")).toBe(true);
  });
});

describe("readGroupParticipationAgentDeclined", () => {
  it("detects the controller-stamped swallowed decline marker", () => {
    expect(
      readGroupParticipationAgentDeclined({
        groupParticipation: {
          decision: "silent",
          reason: "agent_declined",
          enforcedBy: "runtime-controller",
        },
      }),
    ).toBe(true);
  });

  it("ignores other silent reasons, other decisions, and missing metadata", () => {
    expect(
      readGroupParticipationAgentDeclined({
        groupParticipation: {
          decision: "silent",
          reason: "participation_resolver_unavailable",
        },
      }),
    ).toBe(false);
    expect(
      readGroupParticipationAgentDeclined({
        groupParticipation: {
          decision: "agent_evaluation",
          reason: "skill_mode_ambient",
        },
      }),
    ).toBe(false);
    expect(
      readGroupParticipationAgentDeclined({
        groupParticipation: { decision: "respond", reason: "agent_declined" },
      }),
    ).toBe(false);
    expect(readGroupParticipationAgentDeclined({ groupParticipation: null })).toBe(false);
    expect(readGroupParticipationAgentDeclined({})).toBe(false);
    expect(readGroupParticipationAgentDeclined(null)).toBe(false);
    expect(readGroupParticipationAgentDeclined(undefined)).toBe(false);
  });
});

describe("isSilentRun", () => {
  const evaluation = (reason: string) => ({
    groupParticipation: { decision: "agent_evaluation", reason, enforcedBy: "runtime-controller" },
  });
  const unasked = evaluation("skill_mode_ambient");
  const declined = (evaluationReason: string) => ({
    groupParticipation: { decision: "silent", reason: "agent_declined", evaluationReason },
  });
  const awayFromComputer = { ...unasked, claudeCodeSkipped: { reason: "computer_away" } };
  const words = {
    id: "words", role: "assistant" as const, content: "I'll check the versions first.", timestamp: 1,
    metadata: { runId: "run-1" },
  };
  const step = { ...words, id: "step", messageType: "command_execution" };

  it.each<[RunStatus, Record<string, unknown> | null, boolean]>([
    ["queued", unasked, true],
    ["in_progress", unasked, true],
    ["success", declined("skill_mode_ambient"), true],
    // It can't work, which its chat was told before.
    ["failed", { groupParticipation: { decision: "silent", reason: "agent_failed", evaluationReason: "skill_mode_ambient" } }, true],
    // Stopped before it said anything, or never started.
    ["canceled", unasked, true],
    ["canceled", awayFromComputer, true],
    // It answered, or said why it could not, also in a chat whose messages the page has not read.
    ["success", unasked, false],
    ["failed", unasked, false],
    ["in_progress", null, false],
    ["success", null, false],
    // An automation's run has a thread of its own.
    ["in_progress", evaluation("automation_nothing_to_report"), false],
    ["success", declined("automation_nothing_to_report"), false],
  ])("a %s run with %j: %s, until it speaks", (status, metadata, silent) => {
    const run = { id: "run-1", status, metadata };
    expect(isSilentRun(run, [])).toBe(silent);
    expect(isSilentRun(run, [step])).toBe(silent);
    expect(isSilentRun(run, [step, words])).toBe(false);
  });

  it("leaves such runs out of what a chat counts as running or waiting", () => {
    const run = (id: string, metadata: Record<string, unknown> | null): RunRecord => ({
      id, projectId: null, sessionId: null, conversationId: "chat", promptId: null, runType: "prompt",
      status: "in_progress", progress: 0, progressStage: null, previewUrl: null, lastMessage: null,
      metadata, createdAt: null, updatedAt: null,
    });
    const runs = { asked: run("asked", null), unasked: run("unasked", unasked) };
    const chat = { messages: [], pendingRunIds: ["unasked", "asked"], awaitingLeaseRunIds: ["unasked", "unknown"] };
    const other = { messages: [], pendingRunIds: ["asked"], awaitingLeaseRunIds: [] };
    const shown = withoutSilentRuns([chat, other], runs);
    expect(shown[0]).toEqual({ ...chat, pendingRunIds: ["asked"], awaitingLeaseRunIds: ["unknown"] });
    expect(shown[1]).toBe(other);

    const spoken = [{ ...chat, messages: [{ ...words, metadata: { runId: "unasked" } }] }];
    expect(withoutSilentRuns(spoken, runs)).toBe(spoken);
    expect(withoutSilentRuns(spoken, undefined)).toBe(spoken);
  });

  it("never quotes the word an agent declined with, and does quote the line a seen turn ended with", () => {
    const metadata = declined("skill_mode_ambient");
    expect(readRunLastMessage({ lastMessage: "NO_RESPONSE", metadata })).toBe("");
    expect(readRunLastMessage({ lastMessage: "Nothing to add.", metadata })).toBe("Nothing to add.");
  });
});
