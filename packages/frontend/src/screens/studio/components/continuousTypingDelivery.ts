import { ControllerApiError } from "../../../services/runtimeController/core";
import { sendConversationIntent, type ConversationSendIntentMode } from "../../../services/runtimeController/sendIntents";
import { buildServerSendQueuePromptBody } from "./useChatServerSendQueue";

export interface ContinuousFollowUp {
  mode: ConversationSendIntentMode;
  conversationId: string;
  expectedRunId: string | null;
  clientMessageId: string;
  content: string;
  targetAgentHandle: string;
  signal: AbortSignal;
}

interface Destination {
  userId: string;
  jobId: string | null;
  refreshQueue: () => void;
  refreshMessages: () => void;
}

export type FollowUpStatus = "accepted" | "pending" | "unavailable" | "unknown";

// Use the same durable queue and exact-job steering as the manual composer.
// Reconciliation always uses the same client ID, target, job and wording.
export async function sendContinuousFollowUp(
  input: ContinuousFollowUp,
  { userId, jobId, refreshQueue, refreshMessages }: Destination,
): Promise<FollowUpStatus> {
  const { mode, content, conversationId, clientMessageId, targetAgentHandle, expectedRunId } = input;
  if (input.signal.aborted || !userId || !targetAgentHandle || !conversationId ||
      (mode === "steer" && (!expectedRunId || !jobId))) return "unavailable";
  const handles = [targetAgentHandle];
  const request = buildServerSendQueuePromptBody({
    message: content,
    targetAgentHandles: handles,
    metadata: {
      ...(mode === "queue" ? { clientMessageId } : {}),
      agentSelection: { active: handles, mentions: handles },
    },
  });
  try {
    const result = await sendConversationIntent({
      expectedUserId: userId, signal: input.signal, conversationId, mode, request, clientSendId: clientMessageId,
      expectedActiveJobId: mode === "steer" ? jobId : null, targetAgentHandles: handles,
    });
    if (!result || input.signal.aborted) return "unknown";
    if (mode === "queue") {
      refreshQueue();
      if (result.state === "failed" || result.state === "canceled") return "unavailable";
      return result.queueEntry?.id ? "accepted" : "unknown";
    }
    if (result.jobId !== jobId || result.runId !== expectedRunId) return "unknown";
    if (result.state === "rejected") return "unavailable";
    if (result.state !== "applied") return "pending";
    if (!result.messageId) return "unknown";
    // The applied receipt can beat the transcript event for the same bubble.
    // Reconcile in the background without delaying the next draft check.
    refreshMessages();
    return "accepted";
  } catch (error) {
    if (error instanceof ControllerApiError) {
      if (error.status < 500 && error.status !== 408) return "unavailable";
    }
    return "unknown";
  }
}
