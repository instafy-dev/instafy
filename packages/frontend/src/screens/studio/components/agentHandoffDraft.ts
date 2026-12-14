import type { ChatMessage } from "../types";
import { extractUnsavedPathsFromMetadata, isChatSaveRevision } from "../../../conversations/conversationMessageUtils";
import { readPromptAgentReview, readReviewSourceId } from "../../../conversations/agentReview";
import { agentSteps } from "../../../conversations/agentHandoff";
import { extractAgentIdentityFromMetadata, extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { extractMessageDetails, getMessageType, isHiddenByPresentation } from "./chatMessageMetadata";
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
const QUOTED_REPLY_LIMIT = 4000;
const replyQuote = (handle: string, text: string) => quote(`From ${handle}\n${text}`);
type Profiles = ReadonlyMap<string, { handle: string }>;

// Only fold a verbatim copy of the reply immediately above our own request.
// The link survives a reload. A typed “From …” or an older reply is not proof.
export function repeatedHandoffQuote(message: ChatMessage, previous: ChatMessage | null): string | undefined {
  if (message.role !== "user" || previous?.role !== "assistant") return;
  const sourceId = readPromptAgentReview(message.metadata)?.sourceMessageId ?? readReviewSourceId(message.metadata);
  if (!sourceId) return;

  let source = previous;
  if (getMessageType(previous) === "agent_job_thread") {
    // A collapsed turn can include earlier attempts or a linked conversation.
    const job = extractAgentJobId(previous);
    if (!job || previous.metadata?.threadLocalId || previous.metadata?.linkedThreadId) return;
    const last = threadMessagesOf(previous).findLast((row) =>
      row.role === "assistant" && extractAgentJobId(row) === job && row.content.trim() && !isHiddenByPresentation(row));
    if (!last) return;
    source = last;
  }
  if (source.id !== sourceId || !replyKinds.has(getMessageType(source) ?? "") ||
      source.metadata?.replyDraft || isHiddenByPresentation(source)) return;
  const agent = extractAgentIdentityFromMetadata(source.metadata);
  const body = source.content.trimEnd();
  if (!agent?.id || !body || body.length > QUOTED_REPLY_LIMIT) return;
  const expected = replyQuote(agent.handle, body);
  const start = message.content.indexOf("\n>");
  if (start > 0 && message.content.slice(start + 1) === expected) return expected;
}

function ownReply(message: ChatMessage, profiles: Profiles) {
  if (message.role !== "assistant" || isHiddenByPresentation(message) || message.metadata?.replyDraft ||
      !replyKinds.has(getMessageType(message) ?? "") || !message.content.trim()) return null;
  const source = extractAgentIdentityFromMetadata(message.metadata);
  return source?.id && profiles.get(source.id)?.handle === source.handle ? source : null;
}

export function readTurnSave(changes: ChatMessage[]) {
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
    const kind = extractMessageDetails(row.metadata)?.kind ?? row.metadata?.kind;
    if ((row.unsavedReason && !retry) || kind === "claude_code_save_not_saved" || kind === "claude_code_changes_not_saved" ||
        (Array.isArray(artifacts) && artifacts.some((item) => item?.metadata?.fileConflict === true))) partial = true;
  }
  const confirmed = saved?.savedPaths ?? receipt?.files?.map((file) => file.workspacePath || file.path) ?? [];
  const paths = [...new Set(confirmed)].filter((path) => visible.has(path) && !excluded.has(path) &&
    path.length <= 256 && !/[\p{C}\p{Zl}\p{Zp}`]/u.test(path));
  partial ||= excluded.size > 0 || paths.length < visible.size;
  const revision = saved?.source === "git" && paths.length && typeof saved.head === "string" &&
    /^[a-f\d]{7,64}$/i.test(saved.head) && !/^0+$/.test(saved.head) ? saved.head : null;
  // Older saves can name a version without a usable base. Only offer a
  // comparison for two complete Git IDs from this same confirmed save.
  const baseRevision = revision && !partial && typeof saved?.base === "string" &&
    isChatSaveRevision(saved.base, revision) && !/^0+$/.test(saved.base) ? saved.base : null;
  return { paths, revision, ...(baseRevision ? { baseRevision } : {}), partial, savedLater: !!retry };
}

function saveForReply(messages: readonly ChatMessage[], reply: ChatMessage) {
  const runId = extractRunIdFromMetadata(reply.metadata);
  return readTurnSave(runId ? messages.filter((row) =>
    row.role === "assistant" && extractRunIdFromMetadata(row.metadata) === runId && !isHiddenByPresentation(row),
  ) : [reply]);
}

function sourceOfRequest(messages: readonly ChatMessage[], reply: ChatMessage, viewer?: string | null) {
  const run = extractRunIdFromMetadata(reply.metadata);
  const prompt = messages.find((row) => row.role === "user" && (!viewer || row.authorId === viewer) &&
    (reply.promptId ? row.promptId === reply.promptId : run && extractRunIdFromMetadata(row.metadata) === run));
  const review = readPromptAgentReview(prompt?.metadata);
  if (review?.mode === "feedback") return null;
  return review?.sourceMessageId ?? readReviewSourceId(prompt?.metadata);
}

function feedbackRecipient(messages: readonly ChatMessage[], reply: ChatMessage, profiles: Profiles, viewer?: string | null) {
  const sourceId = sourceOfRequest(messages, reply, viewer);
  if (!sourceId) return null;
  const original = messages.find((row) => row.id === sourceId);
  const author = original && ownReply(original, profiles);
  if (!author || author.id === extractAgentIdentityFromMetadata(reply.metadata)?.id) return null;
  // Only suggest sending a review back to another reviewer if that
  // reviewer saved an actual fix. Don't bounce comments between agents.
  if (sourceOfRequest(messages, original, viewer) && !saveForReply(messages, original).revision) return null;
  return author.handle;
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
    const saved = saveForReply(messages, message);
    const context = saved.revision ? `${saved.paths.slice(0, 12).join(", ")}${saved.paths.length > 12 ? " and more" : ""} at ${saved.revision.slice(0, 12)}` : "";
    const note = saved.partial ? "Some changes were not saved." : saved.savedLater ? "Saved later, possibly with newer edits." : "";
    const text = message.content.trimEnd();
    const shortened = text.length > QUOTED_REPLY_LIMIT;
    const excerpt = shortened ? text.slice(0, QUOTED_REPLY_LIMIT).trimEnd() + "…" : text;
    return {
      ...saved, id: message.id, handle: source.handle, shortened,
      // If the reviewer also saved a fix, offer to review that new change.
      feedbackTo: saved.revision ? null : feedbackRecipient(messages, message, ownIds, viewer),
      reply: replyQuote(source.handle, excerpt),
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
    return `@${handle} Follow up on this feedback.\n${handoff.quoted}`;
  }
  const { baseRevision, revision } = handoff;
  if (baseRevision && revision) {
    const length = baseRevision.slice(0, 12).toLowerCase() === revision.slice(0, 12).toLowerCase() ? revision.length : 12;
    return `@${handle} What would you improve? (Versions ${baseRevision.slice(0, length)} → ${revision.slice(0, length)})`;
  }
  const files = handoff.paths.length > 12 ? `all ${handoff.paths.length} changed files`
    : handoff.paths.map((path) => "`" + path + "`").join(", ");
  const target = revision ? ` (version ${revision.slice(0, 12)})` : "";
  return `@${handle} What would you improve in ${files}${target}?`;
}
