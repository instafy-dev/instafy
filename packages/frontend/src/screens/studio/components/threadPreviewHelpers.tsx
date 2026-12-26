import {
  ChatLines,
  ClipboardCheck,
  CompressLines,
  GitBranch,
  Reports,
  Terminal,
  Threads,
} from "iconoir-react";
import {
  looksLikeInternalLearnedBlocksStatus,
  normalizeAssistantStatusText,
} from "./assistantStatusHeuristics";
import {
  extractControllerConversationNoticeStatus,
} from "./controllerConversationNotice";
import { extractMessageDetails, getMessageType, isNothingToReportLine } from "./chatMessageMetadata";
import type { ThreadCompactUpdateKind } from "./threadPreviewState";
import type { ChatMessage } from "../types";
import { isNonRecoverableRunErrorMessage } from "../../../conversations/conversationGoals";
import { isSynthesizedTerminalThreadMessage } from "./threadPreviewRunData";
import { isRecord } from "../../../utils/isRecord";

export const THREAD_ACTIVE_STATES = new Set([
  "in_progress",
  "queued",
  "started",
  "running",
  "applying",
  "refreshing",
]);
const THREAD_TERMINAL_STATES = new Set([
  "completed",
  "success",
  "succeeded",
  "failed",
  "canceled",
  "cancelled",
]);

export const THREAD_RECENT_ACTIVITY_WINDOW_MS = 45_000;
export const THREAD_SPINE_DEFAULT_NOTCH_OFFSET_PX = 9;
export const THREAD_SPINE_END_SEGMENT_TOP_PX = -1;
export const THREAD_SPINE_END_SEGMENT_HEIGHT_PX = 6;

const GENERIC_PROGRESS_LABELS = new Set([
  "working",
  "running",
  "thinking",
  "processing",
  "in progress",
  "loading",
  "starting",
  "please wait",
  "syncing workspace changes",
  "applying changes to workspace",
]);

// `/bin/bash -lc`, `bash -lc`, `zsh -lc`, `sh -c` (plus `-c`/`-lc`/`-cl` flag
// spellings) at the start of a command line, optionally with an absolute
// interpreter path. The body may be bare or wrapped in one pair of quotes.
const SHELL_WRAPPER_PREFIX_REGEX = /^(?:\/[\w./-]+\/)?(?:bash|zsh|sh)\s+-(?:l?c|cl)\s+/i;
const SHELL_WRAPPER_MAX_DEPTH = 3;

/**
 * Strips the shell interpreter wrapper the runtime adds around a command
 * (`/bin/bash -lc whoami`, `bash -lc 'pnpm test'`, `sh -c "ls"`, `zsh -lc …`)
 * so labels show the command the agent actually wrote. Nested wrappers
 * unwrap too; the raw command stays with the caller for titles/tooltips.
 */
export function stripShellWrapperFromCommand(command: string): string {
  let current = command.trim();
  for (let depth = 0; depth < SHELL_WRAPPER_MAX_DEPTH; depth += 1) {
    const prefix = current.match(SHELL_WRAPPER_PREFIX_REGEX);
    if (!prefix) {
      break;
    }
    let body = current.slice(prefix[0].length).trim();
    if (!body) {
      break;
    }
    const quote = body[0];
    if ((quote === "'" || quote === '"') && body.length >= 2 && body.endsWith(quote)) {
      body = body.slice(1, -1).trim();
      if (!body) {
        break;
      }
    }
    current = body;
  }
  return current;
}

function normalizeProgressLabelForComparison(value: string): string {
  return normalizeAssistantStatusText(value)
    .toLowerCase()
    .replace(/\.\.\.$/, "")
    .replace(/…$/, "")
    .replace(/[.!]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasNonRecoverableThreadErrorSignal(message: ChatMessage): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const details = metadata && isRecord(metadata.details) ? metadata.details : null;
  const event = details && isRecord(details.event) ? details.event : null;
  const candidates = [
    message.content,
    metadata?.errorMessage,
    metadata?.error_message,
    details?.message,
    event?.message,
  ];
  return candidates.some((candidate) => {
    if (typeof candidate !== "string") {
      return false;
    }
    const normalized = candidate.toLowerCase();
    return (
      normalized.includes("insufficient_quota") ||
      normalized.includes("rate_limit_error") ||
      normalized.includes("rate limit reached")
    );
  });
}

export function isGenericProgressLabel(value: string): boolean {
  const normalized = normalizeAssistantStatusText(value)
    .toLowerCase()
    .replace(/\.\.\.$/, "")
    .replace(/…$/, "")
    .replace(/[.!]+$/g, "")
    .trim();
  return GENERIC_PROGRESS_LABELS.has(normalized) || looksLikeInternalLearnedBlocksStatus(normalized);
}

export function looksLikeTerminalProgressLabel(value: string): boolean {
  const normalized = normalizeProgressLabelForComparison(value);
  if (!normalized) {
    return false;
  }
  return (
    normalized === "completed" ||
    normalized.includes("complete") ||
    normalized.includes("completed") ||
    normalized.includes("done") ||
    normalized.includes("finished") ||
    normalized.includes("succeeded") ||
    normalized.includes("failed") ||
    normalized.includes("cancelled") ||
    normalized.includes("canceled")
  );
}

// Cards that ask the person for something. Wherever one sits in a turn it
// renders as its card, the moment it arrives; it is never the turn's reply
// text and never a running preview.
export const THREAD_ACTION_CARD_TYPES: ReadonlySet<string> = new Set([
  "integration_request",
  "secret_request",
  "action_request",
]);

export function renderThreadCompactEventIcon(
  kind: ThreadCompactUpdateKind,
  className = "h-3.5 w-3.5",
) {
  switch (kind) {
    case "compaction":
      return <CompressLines aria-hidden="true" className={className} />;
    case "thinking":
      return <ChatLines aria-hidden="true" className={className} />;
    case "plan":
      return <ClipboardCheck aria-hidden="true" className={className} />;
    case "tool":
      return <Threads aria-hidden="true" className={className} />;
    case "command":
      return <Terminal aria-hidden="true" className={className} />;
    case "search":
      return <Reports aria-hidden="true" className={className} />;
    case "runtime":
      return <GitBranch aria-hidden="true" className={className} />;
    default:
      return <ChatLines aria-hidden="true" className={className} />;
  }
}

export function coerceThreadMessages(rawThreadMessages: unknown): ChatMessage[] {
  if (!Array.isArray(rawThreadMessages)) {
    return [];
  }
  return rawThreadMessages.filter(
    (candidate): candidate is ChatMessage => {
      if (candidate === null || typeof candidate !== "object") {
        return false;
      }
      const record = candidate as Record<string, unknown>;
      return (
        typeof record.id === "string" &&
        typeof record.role === "string" &&
        typeof record.content === "string"
      );
    },
  );
}

export function extractThreadRunStatus(message: ChatMessage): string | null {
  const controllerNoticeStatus = extractControllerConversationNoticeStatus(message);
  if (controllerNoticeStatus) {
    return controllerNoticeStatus;
  }
  if (hasNonRecoverableThreadErrorSignal(message)) {
    return "failed";
  }
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const details = extractMessageDetails(metadata);
  const candidates: unknown[] = [];
  const source =
    metadata && typeof metadata["source"] === "string"
      ? metadata["source"].trim().toLowerCase()
      : "";
  const kind =
    metadata && typeof metadata["kind"] === "string"
      ? metadata["kind"].trim().toLowerCase()
      : "";
  const outcome =
    metadata && typeof metadata["outcome"] === "string"
      ? metadata["outcome"].trim().toLowerCase()
      : "";
  const isAgentUpdate = source === "agent" && kind === "update" && outcome === "in_progress";

  if (isAgentUpdate && details) {
    candidates.push(details["status"]);
    candidates.push(details["outcome"]);
  }
  if (metadata) {
    candidates.push(metadata["status"]);
    candidates.push(metadata["outcome"]);
  }
  if (details && !isAgentUpdate) {
    candidates.push(details["status"]);
    candidates.push(details["outcome"]);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed) {
      return trimmed.toLowerCase();
    }
  }
  return null;
}

/**
 * The message a turn ends on: the agent's reply with its outcome, or the
 * outcome the controller writes itself when it fails a turn no runtime
 * finished, such as one a stop left queued past its resume window. Progress
 * updates carry `kind: "update"` and an `in_progress` outcome.
 */
export function isFinalAgentOutcomeMessage(message: Pick<ChatMessage, "metadata">): boolean {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const read = (key: string) =>
    metadata && typeof metadata[key] === "string" ? (metadata[key] as string).trim().toLowerCase() : "";
  const source = read("source");
  const outcome = read("outcome");
  return (
    (source === "agent" || source === "controller") &&
    outcome !== "" &&
    outcome !== "in_progress" &&
    read("kind") !== "update"
  );
}

function extractThreadMessageJobId(message: ChatMessage): string | null {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  if (!metadata) {
    return null;
  }
  for (const key of ["jobId", "job_id", "jobID"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

// The reply is the answer itself (untyped) or the failure the agent ended on.
// Timeline rows (statuses, reasoning, tool steps) and cards are never it.
const THREAD_JOB_REPLY_MESSAGE_TYPES: ReadonlySet<string> = new Set(["", "error"]);

/**
 * The agent's own reply to its job, with a terminal outcome. It is the job's
 * last word: the controller takes no progress for a job once it completes.
 * So is the hidden line that ends an automation's run with nothing to report.
 * A controller-written outcome is not one, since a resumed job can follow it.
 */
function isThreadJobReply(message: ChatMessage): boolean {
  if (
    message.role !== "assistant"
    || isSynthesizedTerminalThreadMessage(message)
    || !isFinalAgentOutcomeMessage(message)
  ) {
    return false;
  }
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const source = typeof metadata?.["source"] === "string" ? metadata["source"].trim().toLowerCase() : "";
  if (source !== "agent") {
    return false;
  }
  if (
    !THREAD_JOB_REPLY_MESSAGE_TYPES.has((getMessageType(message) ?? "").trim().toLowerCase())
    && !isNothingToReportLine(message)
  ) {
    return false;
  }
  const status = extractThreadRunStatus(message);
  return status !== null && THREAD_TERMINAL_STATES.has(status);
}

export function resolveThreadRunStatusFromMessages(threadMessages: ChatMessage[]): {
  phase: "running" | "completed" | "unknown";
  status: string | null;
} {
  let latestActive: { status: string; timestamp: number } | null = null;
  let latestTerminal: { status: string; timestamp: number } | null = null;

  // A job that has replied is over, so none of its progress keeps the turn
  // running, whatever its timestamp. A message's time is when the transaction
  // that wrote it began: progress written just before the completion can still
  // read as newer than the reply. Ordered by timestamp alone, such progress
  // kept the turn live (rail up, reply hidden) after the reply had landed.
  const repliedJobIds = new Set<string>();
  for (const candidate of threadMessages) {
    const jobId = isThreadJobReply(candidate) ? extractThreadMessageJobId(candidate) : null;
    if (jobId) {
      repliedJobIds.add(jobId);
    }
  }

  for (let index = 0; index < threadMessages.length; index += 1) {
    const candidate = threadMessages[index];
    const messageType = (getMessageType(candidate) ?? "").trim().toLowerCase();
    const status = extractThreadRunStatus(candidate) ?? "";
    if (!status) {
      continue;
    }
    const looksLikeFinalAgentOutcomeMessage = isFinalAgentOutcomeMessage(candidate);
    const isControllerTerminalNotice =
      messageType === "runtime_alert" || messageType === "run_cancellation";
    const isNonRecoverableError =
      isNonRecoverableRunErrorMessage(candidate) || hasNonRecoverableThreadErrorSignal(candidate);

    const timestamp =
      typeof candidate.timestamp === "number" && Number.isFinite(candidate.timestamp)
        ? candidate.timestamp
        : Number.NEGATIVE_INFINITY;

    if (
      THREAD_TERMINAL_STATES.has(status) &&
      (messageType === "status" ||
        looksLikeFinalAgentOutcomeMessage ||
        isControllerTerminalNotice ||
        isNonRecoverableError)
    ) {
      if (!latestTerminal || timestamp >= latestTerminal.timestamp) {
        latestTerminal = { status, timestamp };
      }
      continue;
    }

    if (THREAD_ACTIVE_STATES.has(status)) {
      const jobId = extractThreadMessageJobId(candidate);
      if (jobId && repliedJobIds.has(jobId)) {
        continue;
      }
      if (!latestActive || timestamp >= latestActive.timestamp) {
        latestActive = { status, timestamp };
      }
    }
  }

  if (latestTerminal && (!latestActive || latestTerminal.timestamp >= latestActive.timestamp)) {
    return { phase: "completed", status: latestTerminal.status };
  }
  if (latestActive) {
    return { phase: "running", status: latestActive.status };
  }
  if (latestTerminal) {
    return { phase: "completed", status: latestTerminal.status };
  }

  return { phase: "unknown", status: null };
}
