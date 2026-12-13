import type { ChatMessage } from "../types";
import { extractUnsavedPathsFromMetadata } from "../../../conversations/conversationMessageUtils";
import { readPromptAgentReview } from "../../../conversations/agentReview";
import { agentSteps } from "../../../conversations/agentHandoff";
import { extractAgentIdentityFromMetadata, extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { getMessageType, isHiddenByPresentation } from "./chatMessageMetadata";
import { extractAgentJobId } from "./chatMessagePresentation";
import { threadMessagesOf } from "./chatLaterChanges";

export function splitAgentDraft(input: string, steps: ReturnType<typeof agentSteps>) {
  const groups = steps.filter((step) => step.startsGroup);
  const repeated = steps.find((step) => step.repeatedTask);
  const cut = repeated ? groups.findIndex((step) => step.index === repeated.index) : 1;
  const last = groups[cut - 1];
  const next = groups[cut];
  if (!last || !next?.dependent || groups.some((step) => !/\s+\S/.test(step.segment))) return null;
  return { first: input.slice(0, last.index) + last.segment, second: input.slice(next.index) };
}

// Quoted lines never select recipients. Keep indentation, code and package
// names intact even when pasted into another agent's editable message.
const quote = (text: string) => `> ${text.replace(/\r\n?|\n|\u2028|\u2029/g, "\n> ")}`;
const replyKinds = new Set(["", "assistant_message", "message", "text"]);
type Profiles = ReadonlyMap<string, { handle: string }>;

function ownReply(message: ChatMessage, profiles: Profiles) {
  if (message.role !== "assistant" || isHiddenByPresentation(message) || message.metadata?.replyDraft ||
      !replyKinds.has(getMessageType(message) ?? "") || !message.content.trim()) return null;
  const source = extractAgentIdentityFromMetadata(message.metadata);
  return source?.id && profiles.get(source.id)?.handle === source.handle ? source : null;
}

function savedFiles(changes: ChatMessage[]) {
  // A file event shows work in progress. Only the final publish can say
  // which of those files made it to the shared version.
  const retry = changes.findLast((row) => row.savedAfterRetry);
  const receipt = retry ?? changes.findLast((row) => row.commitRange?.source === "git");
  const saved = receipt?.commitRange;
  const excluded = new Set<string>();
  const visible = new Set<string>();
  let partial = false;
  for (const row of changes) {
    for (const file of row.files ?? []) {
      const path = file.workspacePath || file.path;
      if (file.notSaved || (row.unsavedReason && !retry)) excluded.add(path);
      visible.add(path);
    }
    for (const { path } of extractUnsavedPathsFromMetadata(row.metadata)) excluded.add(path);
    const artifacts = row.metadata?.artifacts;
    if ((row.unsavedReason && !retry) || row.metadata?.kind === "claude_code_save_not_saved" ||
        (Array.isArray(artifacts) && artifacts.some((item) => item?.metadata?.fileConflict === true))) partial = true;
  }
  const confirmed = saved?.savedPaths ?? receipt?.files?.map((file) => file.workspacePath || file.path) ?? [];
  const paths = [...new Set(confirmed)].filter((path) => visible.has(path) && !excluded.has(path) &&
    path.length <= 256 && !/[\p{C}\p{Zl}\p{Zp}`]/u.test(path));
  partial ||= excluded.size > 0 || paths.length < visible.size;
  const revision = saved?.source === "git" && /^[a-f\d]{7,64}$/i.test(saved.head) && paths.length ? saved.head : null;
  return { paths, revision, partial, savedLater: !!retry };
}

function feedbackRecipient(messages: readonly ChatMessage[], reply: ChatMessage, profiles: Profiles, viewer?: string | null) {
  const run = extractRunIdFromMetadata(reply.metadata);
  const prompt = messages.find((row) => row.role === "user" && (!viewer || row.authorId === viewer) &&
    (reply.promptId ? row.promptId === reply.promptId : run && extractRunIdFromMetadata(row.metadata) === run));
  const review = readPromptAgentReview(prompt?.metadata);
  if (review?.mode !== "review") return null;
  const original = messages.find((row) => row.id === review.sourceMessageId);
  return original ? ownReply(original, profiles)?.handle ?? null : null;
}

export function latestHandoff(messages: readonly ChatMessage[], ownIds: Profiles, viewer?: string | null, sourceId?: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (sourceId && message.id !== sourceId) continue;
    if (isHiddenByPresentation(message)) continue;
    if (message.role === "user") break;
    const type = getMessageType(message) ?? "";
    if (type === "error" || type === "run_cancellation") break;
    if (!replyKinds.has(type) || message.metadata?.replyDraft || !message.content.trim()) continue;
    const source = ownReply(message, ownIds);
    if (!source) return null;
    const runId = extractRunIdFromMetadata(message.metadata);
    const changes = runId ? messages.filter((row) =>
      row.role === "assistant" && extractRunIdFromMetadata(row.metadata) === runId && !isHiddenByPresentation(row),
    ) : [message];
    const saved = savedFiles(changes);
    const context = saved.revision ? `${saved.paths.slice(0, 12).join(", ")}${saved.paths.length > 12 ? " and more" : ""} at ${saved.revision.slice(0, 12)}` : "";
    const note = saved.partial ? "Some changes were not saved." : saved.savedLater ? "Saved later, possibly with newer edits." : "";
    const text = message.content.trimEnd();
    const excerpt = text.length > 4000 ? text.slice(0, 4000).trimEnd() + "…" : text;
    return {
      ...saved, id: message.id, handle: source.handle, shortened: text.length > 4000,
      feedbackTo: feedbackRecipient(messages, message, ownIds, viewer),
      reply: quote(`From ${source.handle}\n${excerpt}`),
      quoted: quote([`From ${source.handle}`, context, note].filter(Boolean).join(" · ") + "\n" + excerpt),
    };
  }
  return null;
}

export type AgentHandoff = NonNullable<ReturnType<typeof latestHandoff>>;

// The message menu is often attached to a synthetic row representing the
// entire job. Resolve only its newest job's visible reply, and only if the
// underlying message belongs to this conversation's own history.
export function selectedReplyHandoff(
  selected: ChatMessage, messages: readonly ChatMessage[], profiles: Profiles, viewer?: string | null,
) {
  if (getMessageType(selected) !== "agent_job_thread") return latestHandoff(messages, profiles, viewer, selected.id);
  const jobId = extractAgentJobId(selected);
  if (!jobId || selected.metadata?.threadLocalId || selected.metadata?.linkedThreadId) return null;
  const turn = threadMessagesOf(selected).filter((row) => extractAgentJobId(row) === jobId);
  const reply = latestHandoff(turn, profiles, viewer);
  return reply && messages.some((row) => row.id === reply.id && extractAgentJobId(row) === jobId)
    ? latestHandoff(messages, profiles, viewer, reply.id) : null;
}

export function reviewRequest(handle: string, handoff: AgentHandoff) {
  if (handoff.feedbackTo) {
    return `@${handle} Check this feedback, address any issues you confirm and run the relevant tests.\n${handoff.quoted}`;
  }
  const files = handoff.paths.length > 12 ? `all ${handoff.paths.length} changed files`
    : handoff.paths.map((path) => "`" + path + "`").join(", ");
  return `@${handle} Review ${files} at ${handoff.revision?.slice(0, 12)}. Report bugs and missing tests. Don’t edit files.`;
}
