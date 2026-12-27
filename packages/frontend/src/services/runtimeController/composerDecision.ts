import { hasDraftPrefix } from "../../conversations/chatDraft";
import { controllerJsonRequest } from "./client";

const reasons = [
  "credential_required", "credential_rejected", "insufficient_credits", "rate_limited", "proxy_unavailable",
] as const;

export type ComposerDecision =
  | { decision: "send"; prefix: string }
  | { decision: "wait" }
  | { decision: "unavailable"; reason?: typeof reasons[number] };

// A draft check is advisory. Only the exact original prefix is eligible for
// preview, never a rewrite, a continuation or a copy of the previous message.
export async function requestComposerDecision({
  projectId, prefix, suffix, recent, credentialId, signal, wholeRequest,
}: {
  projectId: string;
  prefix: string;
  suffix: string;
  recent?: string;
  credentialId: string;
  signal: AbortSignal;
  wholeRequest?: boolean;
}): Promise<ComposerDecision> {
  if (signal.aborted || !projectId.trim() || !credentialId.trim()) return { decision: "unavailable" };
  const result = await controllerJsonRequest<Record<string, unknown>>({
    path: `/projects/${encodeURIComponent(projectId)}/composer/decision`,
    body: { prefix, suffix, recent, credentialId, wholeRequest },
    signal,
    fallbackError: "Unable to check draft",
  });
  if (!result.success || signal.aborted) return { decision: "unavailable" };
  const reply = result.value;
  if (reply?.decision === "send" && typeof reply.prefix === "string" &&
      (!wholeRequest || reply.prefix === prefix) && hasDraftPrefix(prefix, reply.prefix) && hasDraftPrefix(prefix + suffix, reply.prefix)) {
    return { decision: "send", prefix: reply.prefix };
  }
  if (reply?.decision === "wait") return { decision: "wait" };
  const reason = reply?.decision === "unavailable" && reasons.find(item => item === reply.reason);
  return reason ? { decision: "unavailable", reason } : { decision: "unavailable" };
}
