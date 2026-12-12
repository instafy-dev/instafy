import type { ChatMessage } from "../types";
import { agentSteps } from "../../../conversations/agentHandoff";
import { extractAgentIdentityFromMetadata, extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { getMessageType, isHiddenByPresentation } from "./chatMessageMetadata";

export function splitAgentDraft(input: string, steps: ReturnType<typeof agentSteps>) {
  const repeated = steps.findIndex((step) => step.repeated);
  const cut = repeated > 0 ? repeated : 1;
  const last = steps[cut - 1];
  const next = steps[cut];
  if (!last || !next || !next.dependent || steps.some((step) => step.shared || !/\s+\S/.test(step.segment))) return null;
  return { first: input.slice(0, last.index) + last.segment, second: input.slice(next.index) };
}

// These are user-editable quotes in an ordinary draft, never additional model history.
// Neutralize @-routing, including human mentions and email addresses, inside the quote.
const quote = (text: string) => `> ${text.replaceAll("@", "＠").replace(/\s+/g, " ")}`;
const replyKinds = new Set(["", "assistant_message", "message", "text"]);

export function latestHandoff(messages: readonly ChatMessage[], ownIds: ReadonlyMap<string, { handle: string }>) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (isHiddenByPresentation(message)) continue;
    if (message.role === "user") break;
    const type = getMessageType(message) ?? "";
    if (type === "error" || type === "run_cancellation") break;
    if (!replyKinds.has(type) || message.metadata?.replyDraft || !message.content.trim()) continue;
    const source = extractAgentIdentityFromMetadata(message.metadata);
    if (!source?.id || ownIds.get(source.id)?.handle !== source.handle) return null;
    const runId = extractRunIdFromMetadata(message.metadata);
    const changes = runId ? messages.filter((row) =>
      row.role === "assistant" && extractRunIdFromMetadata(row.metadata) === runId && !isHiddenByPresentation(row),
    ) : [message];
    const saved = changes.find((row) => row.commitRange?.source === "git")?.commitRange;
    const files = changes.flatMap((row) => row.files ?? []);
    const partial = changes.some((row) => row.unsavedReason) || files.some((file) => file.notSaved);
    const paths = [...new Set(files.filter((file) => !file.notSaved).map((file) => file.workspacePath || file.path))];
    const revision = saved && /^[a-f\d]{7,64}$/i.test(saved.head) && paths.length ? saved.head : null;
    const context = revision ? `${paths.slice(0, 12).join(", ")} at ${revision.slice(0, 12)}` : "";
    const note = partial ? "Some changes were not saved." : "";
    const text = message.content.trim();
    const excerpt = text.length > 4000 ? text.slice(0, 4000).trimEnd() + "…" : text;
    return {
      handle: source.handle,
      quoted: quote([`From ${source.handle}`, context, note, excerpt].filter(Boolean).join(" · ")),
      revision, partial, shortened: text.length > 4000,
    };
  }
  return null;
}
