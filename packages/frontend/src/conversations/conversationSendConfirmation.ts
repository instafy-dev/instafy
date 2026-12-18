import { controllerClient } from "../sdk/instafy";
import type { ControllerConversationMessage as Message } from "../services/runtimeController/conversations";
import { createControllerRequestBudget } from "../services/runtimeController/readBudget";
import { resolveClientMessageIdFromMetadata } from "./conversationMessageUtils";

const observers = new Set<(message: Message) => void>();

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
  let confirmed: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkedReply = false;
  let checking: Promise<string | null> | undefined;

  const inChat = (row: Message) => row.conversationId === conversationId && row.projectId === projectId;
  const matches = (row: Message) => inChat(row) && row.role === "user" && row.createdBy === userId &&
    row.content === prompt && row.runId && resolveClientMessageIdFromMetadata(row.metadata) === clientId;

  // A reply alone can't identify the send. Check the original user row using
  // the controller's idempotency rules, also when the connection drops.
  function check() {
    if (confirmed) return Promise.resolve(confirmed);
    return checking ??= readHistory().finally(() => { checking = undefined; });
  }

  async function readHistory() {
    const budget = createControllerRequestBudget(2_000, "Delivery check timed out.");
    try {
      const page = await budget.wait(() => controllerClient.conversations.listMessages({
        conversationId, limit: 20, signal: budget.signal,
      })).catch(() => null);
      if (page && typeof page !== "string") confirmed ??= page.messages.find(matches)?.runId ?? null;
      return confirmed;
    } finally {
      budget.dispose();
    }
  }

  const observe = (row: Message) => {
    if (!inChat(row) || !row.runId) return;
    if (matches(row)) confirmed = row.runId;
    else if (row.role !== "assistant" || checkedReply) return;
    if (timer !== undefined) return;
    // Prefer the normal response, which can include additional runs and jobs.
    timer = setTimeout(async () => {
      timer = undefined;
      checkedReply = true;
      if (await check() && observers.has(observe)) stopWaiting();
    }, 400);
  };
  observers.add(observe);
  return {
    check,
    dispose() {
      observers.delete(observe);
      clearTimeout(timer);
    },
  };
}
