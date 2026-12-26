import type { ChatMessage } from "../types";
import { getControllerConversationNoticeKind } from "./controllerConversationNotice";
import { isRecord } from "../../../utils/isRecord";

function normalizeMetadataMessageType(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.toLowerCase();
}

function mapDetailKindToMessageType(value: unknown): string | null {
  const normalized = normalizeMetadataMessageType(value);
  if (!normalized) {
    return null;
  }
  switch (normalized) {
    case "codex_command_execution":
      return "command_execution";
    case "codex_mcp_tool_call":
      return "mcp_tool_call";
    case "codex_web_search":
      return "web_search";
    default:
      return null;
  }
}

export function extractMessageDetails(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata || !isRecord(metadata)) {
    return null;
  }
  const details = metadata["details"];
  if (!isRecord(details)) {
    return null;
  }

  let resolved: Record<string, unknown> = details;
  for (let depth = 0; depth < 3; depth += 1) {
    const nested = resolved["details"];
    if (!isRecord(nested)) {
      break;
    }
    const hasWrapperShape =
      typeof resolved["runtimeId"] === "string" ||
      typeof resolved["displayName"] === "string" ||
      typeof resolved["messageType"] === "string" ||
      typeof resolved["message_type"] === "string" ||
      (typeof resolved["kind"] === "string" && resolved["kind"] === "runtime_selection");
    if (!hasWrapperShape) {
      break;
    }
    resolved = nested;
  }

  return resolved;
}

/**
 * Whether the message asks to be kept out of the transcript
 * (`presentation.hidden`, at the top level or under `details`): a line
 * nobody is shown, such as the one an Undo leaves in the chat's history. It
 * is never a reply to read, so it is never unread and never a chat's preview.
 */
export function isHiddenByPresentation(message: ChatMessage): boolean {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const presentation = metadata?.presentation;
  if (isRecord(presentation) && presentation.hidden === true) {
    return true;
  }
  const details = metadata?.details;
  const nestedPresentation = isRecord(details) ? details.presentation : null;
  return isRecord(nestedPresentation) && nestedPresentation.hidden === true;
}

/**
 * The line that ends an automation's run with nothing to report
 * (runtime-controller `end_quiet_run_with`). It is hidden by presentation, so
 * it is never unread, a preview or found by search, but the run's own thread
 * shows it, as the end of the turn (docs/Automations.md).
 */
export function isNothingToReportLine(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    extractMessageDetails(isRecord(message.metadata) ? message.metadata : null)?.kind === "nothing_to_report"
  );
}

/** Where a runtime places a status note of the turn that belongs under its reply. */
export const REPLY_NOTE_PLACEMENT = "reply_note";

/**
 * A note the runtime placed under the turn's reply
 * (`presentation.placement: "reply_note"`, kept under `details` by the
 * controller), such as changes that stayed on the computer and weren't
 * saved: it shows under the reply once the turn is done, whether Details is
 * open or not, and is neither in Details nor a note the line counts. A turn
 * that has one is shown as a turn row, also when it took no step
 * (synthesizeAgentJobThreadMessages), since the chat's flat list shows no
 * status.
 */
export function isTurnReplyNote(message: ChatMessage): boolean {
  if (
    message.role !== "assistant" ||
    (getMessageType(message) ?? "").trim().toLowerCase() !== "status" ||
    !message.content.trim()
  ) {
    return false;
  }
  const details = extractMessageDetails(isRecord(message.metadata) ? message.metadata : null);
  const presentation = details && isRecord(details.presentation) ? details.presentation : null;
  return presentation?.placement === REPLY_NOTE_PLACEMENT;
}

export function getMessageType(message: ChatMessage): string | null {
  const directMessageType = normalizeMetadataMessageType(message.messageType);
  if (directMessageType) {
    return directMessageType;
  }
  if (message.metadata && isRecord(message.metadata)) {
    const direct = normalizeMetadataMessageType(message.metadata["messageType"]);
    if (direct) {
      return direct;
    }
    const snake = normalizeMetadataMessageType(message.metadata["message_type"]);
    if (snake) {
      return snake;
    }
    const details = extractMessageDetails(message.metadata);
    if (details) {
      const nestedDirect = normalizeMetadataMessageType(details["messageType"]);
      if (nestedDirect) {
        return nestedDirect;
      }
      const nestedSnake = normalizeMetadataMessageType(details["message_type"]);
      if (nestedSnake) {
        return nestedSnake;
      }
      const nestedType = normalizeMetadataMessageType(details["type"]);
      if (nestedType && ["command_execution", "mcp_tool_call", "web_search", "todo_list"].includes(nestedType)) {
        return nestedType;
      }
      const mapped = mapDetailKindToMessageType(details["kind"]);
      if (mapped) {
        return mapped;
      }
    }
  }
  return getControllerConversationNoticeKind(message);
}
