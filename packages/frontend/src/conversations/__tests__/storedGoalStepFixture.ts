import type { ControllerConversationMessage } from "../../sdk/instafy";

/** What the controller tells the agent when a goal goes on by itself (runtime-controller `conversation_goals/policy.rs`). */
export const GOAL_STEP_PROMPT = [
  "Continue the active goal: Tidy up the site header",
  "This is automatic goal continuation turn 1 of 100.",
  "",
  "Recent run evidence (historical observations):",
  "- recent run 1: tool/file activity observed; assistant result: The header lines up now. I read docs.example.test for the sizes.",
  "",
  "Review the checkpoint and evidence, then do meaningful remaining work without repeating completed work.",
  "If the goal is satisfied, emit a goal_update with status completed and the supporting evidence.",
].join("\n");

export const GOAL_STEP_OWNER = "69a68cbe-1e7a-4fbe-8dee-1036fa2bf12c";

/**
 * A goal's next step as the controller stores it: a message in the name of the
 * person whose goal it is, in Instafy's words. `promptMetadata` goes over the
 * step's own, so a test can name another goal or give it the words to show.
 */
export function storedGoalStep({
  id = "335842bd-9555-4162-82dd-b2a1a97e2e5b",
  createdAt = "2026-12-24T04:21:58.000Z",
  runId = "8811dfc5-1dfa-49d6-a943-892e1326f5bc",
  promptMetadata = {},
}: {
  id?: string;
  createdAt?: string;
  runId?: string;
  promptMetadata?: Record<string, unknown>;
} = {}): ControllerConversationMessage {
  return {
    id,
    conversationId: "44444444-4444-4444-4444-444444444444",
    projectId: "55555555-5555-5555-5555-555555555555",
    sessionId: null,
    createdBy: GOAL_STEP_OWNER,
    promptId: null,
    runId,
    role: "user",
    content: GOAL_STEP_PROMPT,
    metadata: {
      intent: "feature",
      executionMode: "shared_write",
      prompt_metadata: {
        userId: GOAL_STEP_OWNER,
        goal: { id: "goal-1", status: "active", objective: "Tidy up the site header" },
        goalContinuation: { goalId: "goal-1", turn: 1, source: "controller", triggerRunId: "run-0" },
        clientMessageId: `goal-continuation:goal-1:${id}`,
        ...promptMetadata,
      },
    },
    createdAt,
  };
}
