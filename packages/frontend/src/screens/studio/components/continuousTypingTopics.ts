import { canStoreText } from "../../../conversations/chatDraft";

export type Topic = {
  handle: string;
  excerpt: string;
  expires: number;
  runId?: string;
  clientMessageId?: string;
};

type Target = {
  handle: string;
  runId: string | null;
  queued?: boolean;
  disabledReason?: string | null;
  clientMessageId?: string | null;
};

// Bound both the lifetime and the size of context. No transcript, agent
// responses, or draft text that hasn't been accepted by the controller.
export const topicLifetimeMs = 5 * 60_000;

export function rememberTopic(
  topics: readonly Topic[], handle: string, body: string,
  receipt: { runId: string } | { clientMessageId: string } | null,
): Topic[] {
  if (!canStoreText(body) || /[@＠﹫`\p{Cc}]/u.test(body)) return [];
  const excerpt = body.trim().replace(/\s+/g, " ").slice(0, 100).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  const now = Date.now();
  const prior = topics.filter(t => t.expires > now && t.handle !== handle);
  return [{ handle, excerpt, expires: now + topicLifetimeMs, ...receipt }, ...prior.slice(0, 11)];
}

// Only an exact, currently running receipt can describe active work. A queue
// acknowledgment does not describe the job that is still ahead of it.
export function activeTopicRun(topic: Topic, target: Target): string | undefined {
  if (!target.runId || target.queued || target.handle !== topic.handle) return undefined;
  return target.runId === topic.runId || topic.clientMessageId && topic.clientMessageId === target.clientMessageId
    ? target.runId : undefined;
}

export function routingContext(topics: readonly Topic[], targets: readonly Target[]): string | undefined {
  const lines: string[] = [];
  const now = Date.now();
  for (const topic of topics) {
    const index = targets.findIndex(target => target.handle === topic.handle);
    const target = targets[index];
    if (!target || target.disabledReason || topic.expires <= now ||
        (target.runId && topic.runId && target.runId !== topic.runId)) {
      if (topic === topics[0]) return undefined;
      continue;
    }
    const active = activeTopicRun(topic, target);
    if (topic === topics[0]) {
      lines.push(`Last recipient #${index}${active ? " (active)" : ""}: ${topic.excerpt}`);
    } else if (active) {
      lines.push(`Active #${index}: ${topic.excerpt}`);
    }
    if (lines.length === 3) break;
  }
  return lines.length ? lines.join("\n") : undefined;
}
