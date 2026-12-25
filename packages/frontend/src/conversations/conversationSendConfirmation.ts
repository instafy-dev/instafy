import { controllerClient } from "../sdk/instafy";
import type { ControllerConversationMessage as Message } from "../services/runtimeController/conversations";
import { createControllerRequestBudget } from "../services/runtimeController/readBudget";
import { isRecord } from "../utils/isRecord";
import { resolveClientMessageIdFromMetadata } from "./conversationMessageUtils";

const observers = new Set<(message: Message) => void>();

/** A sent message as the chat holds it, with the run it started, if any. */
type Delivered = { runId: string | null };

/** Feed only controller events here, before optimistic rows and display text are merged. */
export function observeConversationDelivery(message: Message) {
  for (const observe of observers) observe(message);
}

export function watchConversationDelivery(
  projectId: string,
  conversationId: string,
  userId: string | null,
  clientId: string | null,
  prompt: string,
  stopWaiting: () => void,
) {
  if (!userId || !clientId) return null;
  let confirmed: Delivered | null = null;
  let checkedReply = false;
  let checking: Promise<Delivered | null> | undefined;

  const inChat = (row: Message) => row.conversationId === conversationId && row.projectId === projectId;
  // A message that starts no agent, as one for teammates can, is kept without a
  // run. So is one Studio records before it asks an agent, which says nothing of
  // the send: only the send's own row nests what it was sent with.
  const matches = (row: Message) => inChat(row) && row.role === "user" && row.createdBy === userId &&
    row.content === prompt && resolveClientMessageIdFromMetadata(row.metadata) === clientId &&
    Boolean(row.runId || isRecord(row.metadata) && isRecord(row.metadata.prompt_metadata));
  const confirm = (row: Message) => {
    if (!confirmed?.runId) confirmed = { runId: row.runId ?? null };
  };

  // A reply alone can't identify the send. Check the original user row using
  // the controller's idempotency rules, also when the connection drops.
  function check(): Promise<Delivered | null> {
    if (confirmed?.runId) return Promise.resolve(confirmed);
    return checking ??= readHistory().finally(() => { checking = undefined; });
  }

  async function readHistory(): Promise<Delivered | null> {
    const budget = createControllerRequestBudget(2_000, "Delivery check timed out.");
    try {
      const page = await budget.wait(() => controllerClient.conversations.listMessages({
        conversationId, limit: 20, signal: budget.signal,
      })).catch(() => null);
      const row = page && typeof page !== "string" ? page.messages.find(matches) : undefined;
      if (row) confirm(row);
      return confirmed;
    } finally {
      budget.dispose();
    }
  }

  const observe = (row: Message) => {
    if (matches(row)) {
      // The controller can publish the prompt while it is still starting
      // jobs. Keep waiting for the full receipt until a matching reply.
      confirm(row);
      return;
    }
    if (!inChat(row) || !row.runId || row.role !== "assistant" || !row.content.trim() ||
        (!confirmed?.runId && checkedReply)) return;
    checkedReply = true;
    void check().then(sent => {
      if (sent?.runId === row.runId && observers.has(observe)) stopWaiting();
    });
  };
  observers.add(observe);
  return { check, dispose: () => observers.delete(observe) };
}
