import type { ChatMessage } from "../types";
import { isRecoverableRuntimeStartAlert, isRuntimeLimitWaitAlert, readRunsInstead } from "./runtimeAlertPresentation";
import { isRecord } from "../../../utils/isRecord";

export type ControllerConversationNoticeKind = "runtime_alert" | "run_cancellation";

function normalizeString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function extractMessageDetails(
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
 * Who reads a controller notice. Every participant sees the same card, but
 * not everyone can act on it: Machines offers someone who can only view the
 * space no start (MachinesPanel), RuntimeOperationsProvider refuses them every
 * machine control, and the controller takes no message from them
 * (`ensure_project_prompt_access`).
 */
export type ControllerConversationNoticeReader = {
  viewerUserId?: string | null;
  /**
   * Whether the reader can change this space. Only false changes the
   * wording: the notice then says what happened, without an instruction to
   * start, reconnect or stop a machine. Left out (thread previews and tests
   * mount no ControllerNoticeActionsProvider), it keeps the wording a person
   * who can change the space reads.
   */
  canChangeSpace?: boolean | null;
};

/// What a person who can change the space reads is what
/// `runtime_alert_fallback_message` (and RUNTIME_LIMIT_WAIT_MESSAGE) in
/// packages/runtime-controller/src/dispatch.rs and `RunsInstead::notice` in its
/// runtime/picked_runtime.rs store, in the Studio's words for machines; keep
/// them in step. Only the sender reads that a message runs on their own
/// computer: the stored copy is everyone's. Someone who can only view the space
/// reads it without the instruction, which Machines would refuse them; the
/// stored copy stays the writer's. Both sides used to say "Use the Runtime
/// button by the composer"; that button's only renderer lost its last importer
/// and has since been deleted, so the copy pointed at a control that does not
/// exist. Machines is where runtimes live now, and
/// `resolveControllerConversationNoticeAction` puts a button on the card.
function resolveRuntimeAlertContent(
  metadata: Record<string, unknown> | null,
  legacyContent: string | null | undefined,
  reader: ControllerConversationNoticeReader | null | undefined,
): string {
  const details = extractMessageDetails(metadata);
  const reason = normalizeString(details?.["reason"] ?? metadata?.["reason"]);
  const canChangeSpace = reader?.canChangeSpace !== false;
  const runsInstead = readRunsInstead(details);

  switch (reason) {
    case "runtime_not_ready":
      // Whatever kept the hosted machine from starting, this waits for nothing.
      if (runsInstead?.kind === "machine") {
        return "The hosted machine couldn't start, so this runs on another machine.";
      }
      if (runsInstead) {
        const viewerId = normalizeString(reader?.viewerUserId);
        return viewerId && viewerId === runsInstead.ownerUserId
          ? "Your computer is handling this request. Keep it on."
          : "The sender’s computer is handling this request.";
      }
      if (isRuntimeLimitWaitAlert(details)) {
        // Count-neutral, because plans allow different numbers of runtimes,
        // and place-neutral, because the busy one can be in this same space.
        // The controller stores its own copy (RUNTIME_LIMIT_WAIT_MESSAGE),
        // which should say the same.
        return canChangeSpace
          ? "Waiting for a free hosted machine. All of this team’s hosted machines are in use; stop one in Machines and this request will send."
          : "Waiting for a free hosted machine. All of this team’s hosted machines are in use.";
      }
      if (isRecoverableRuntimeStartAlert(details, legacyContent)) {
        // A viewer sent nothing, so the request is not theirs.
        return canChangeSpace
          ? "Starting the workspace. Your queued request will continue automatically."
          : "Starting the workspace. The queued request will continue automatically.";
      }
      return canChangeSpace
        ? "Workspace startup failed. Open Machines to reconnect this space's machine."
        : "Workspace startup failed.";
    case "runtime_unavailable":
      return canChangeSpace
        ? "No machine is connected to this space. Open Machines to start one."
        : "No machine is connected to this space.";
    case "runtime_inspection_failed":
      return canChangeSpace
        ? "Instafy couldn't check this space's machine. Open Machines to inspect or reconnect it."
        : "Instafy couldn't check this space's machine.";
    case "automation_launch_failed":
      // The controller wrote the actual cause into the message.
      return legacyContent?.trim() || "This scheduled run couldn't start.";
    default:
      return canChangeSpace
        ? "Instafy couldn't reach this space's machine. Open Machines to inspect or reconnect it."
        : "Instafy couldn't reach this space's machine.";
  }
}

/// The controller's own sentence for a schedule pinned to a machine that was
/// not online. `select_viable_runtime_id` matches the provider exactly, so only
/// *that* machine satisfies the run — which is why the card offers the
/// self-host dialog rather than anything that claims to start a runtime here.
/// Pinned on the Rust side by SELF_HOSTED_LAUNCH_MARKER; edit both together.
const SELF_HOSTED_LAUNCH_MARKER = "no self-hosted runtime was online for this space";

export type ControllerConversationNoticeAction = {
  label: string;
  kind: "open_machines" | "desktop_runtime_help" | "open_credits" | "run_automation";
  /** Set only for "run_automation". */
  automationId?: string;
};

/**
 * Causes where running the schedule again could plausibly go differently. The
 * platform was full, the controller stumbled, or the provider call failed —
 * all transient. Deliberately excludes insufficient_credits and
 * runtime_limit_reached: the cause is still true, so a retry fails again in
 * front of whoever pressed it.
 */
const RETRYABLE_FAILURE_CODES = new Set([
  "platform_at_capacity",
  "controller_unavailable",
  "provider_launch_failed",
]);

/**
 * Causes the controller can name, mirrored from
 * packages/runtime-controller/src/automations.rs (the CODE_* constants and the
 * codes forwarded from runtime/ensure.rs). Each side has a test pinning the
 * vocabulary, so renaming one half fails CI instead of silently dropping a
 * button. A code absent from this map — including no code at all, which is
 * every notice written before the controller carried one — falls through to
 * the legacy behaviour below.
 */
const ACTION_BY_FAILURE_CODE: Record<string, ControllerConversationNoticeAction | null> = {
  self_hosted_runtime_offline: { label: "How to start it", kind: "desktop_runtime_help" },
  insufficient_credits: { label: "Open credits", kind: "open_credits" },
  // The runtime holding the last slot is on that page, and stopping it is the
  // actual fix.
  runtime_limit_reached: { label: "Open Machines", kind: "open_machines" },
  // Nothing the reader can press changes any of these, so they get no button:
  // the platform is full, the schedule's provider needs editing, the space is
  // gone, or it is transient and resolves itself.
  platform_at_capacity: null,
  hosted_provider_unsupported: null,
  automation_access_denied: null,
  controller_unavailable: null,
};

/**
 * The one action a controller notice offers, or null when there is nothing
 * honest to offer. Deliberately narrow: navigation and instructions only. A
 * self-hosted runtime cannot be started from the browser at all, and re-running
 * an automation is owner-gated while this card is visible to every
 * participant — a button for either would fail for the reader who pressed it.
 */
export function resolveControllerConversationNoticeAction(
  message: ChatMessage,
  viewer?: ControllerConversationNoticeReader | null,
): ControllerConversationNoticeAction | null {
  if (getControllerConversationNoticeKind(message) !== "runtime_alert") {
    return null;
  }
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const details = extractMessageDetails(metadata);
  const reason = normalizeString(details?.["reason"] ?? metadata?.["reason"]);

  if (reason === "automation_launch_failed") {
    const failureCode = normalizeString(details?.["failureCode"]);
    // Re-running is owner-gated in the controller
    // (`can_access_owned_automation`), while this card is visible to every
    // conversation participant. Offering it to anyone else would 403 for the
    // person who pressed it.
    const automationId = normalizeString(details?.["automationId"]);
    const ownerId = normalizeString(details?.["automationOwnerId"]);
    const viewerId = normalizeString(viewer?.viewerUserId);
    if (
      automationId &&
      ownerId &&
      viewerId &&
      ownerId === viewerId &&
      failureCode &&
      RETRYABLE_FAILURE_CODES.has(failureCode)
    ) {
      return { label: "Run now", kind: "run_automation", automationId };
    }
    if (failureCode && failureCode in ACTION_BY_FAILURE_CODE) {
      return ACTION_BY_FAILURE_CODE[failureCode] ?? null;
    }
    // No code, or one this build does not know: every notice stored before the
    // controller carried a code lands here, and the prose is all we have.
    return message.content.includes(SELF_HOSTED_LAUNCH_MARKER)
      ? { label: "How to start it", kind: "desktop_runtime_help" }
      : { label: "Open Machines", kind: "open_machines" };
  }
  // No intervention is needed during startup or once the computer takes the work.
  if (reason === "runtime_not_ready" && (readRunsInstead(details)?.kind === "computer" ||
    isRecoverableRuntimeStartAlert(details, message.content))) {
    return null;
  }
  return { label: "Open Machines", kind: "open_machines" };
}

/**
 * What the controller's notice of a Stop records (`conversation_stop.rs`):
 * whether a person asked for it, who, and the agents, jobs and runs it
 * stopped.
 */
export function readChatRunStopNotice(message: ChatMessage) {
  const metadata = message.metadata;
  const details = metadata && typeof metadata === "object" && "details" in metadata
    && metadata.details && typeof metadata.details === "object" && !Array.isArray(metadata.details)
    ? metadata.details as Record<string, unknown> : {};
  const strings = (value: unknown) => Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
    : [];
  return {
    requested: details.stopRequested === true,
    actorUserId: typeof details.actorUserId === "string" ? details.actorUserId : null,
    handles: strings(details.agentHandles).filter((handle) => /^[a-z0-9][a-z0-9_-]*$/i.test(handle)),
    runIds: strings(details.runIds),
    jobIds: strings(details.jobIds),
  };
}

/**
 * The runs a person's Stop ended, from the chat's own notices of them, which
 * every reader of the chat holds, after a reload too. A take-over ends a run
 * as well and is no Stop: its notice records none.
 */
export function runIdsEndedByStop(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const runs = new Set<string>();
  for (const message of messages) {
    if (getControllerConversationNoticeKind(message) !== "run_cancellation") continue;
    const notice = readChatRunStopNotice(message);
    if (notice.requested) for (const run of notice.runIds) runs.add(run);
  }
  return runs;
}

/** The prompt metadata naming the Stop whose turn a press of Continue carries on. */
export const CONTINUED_STOP_METADATA_KEY = "continuedStopMessageId";

/** The Stop a prompt carries on (Continue), from its own or its stored prompt metadata. */
export function readContinuedStop(message: Pick<ChatMessage, "role" | "metadata">): string | null {
  if (message.role !== "user" || !isRecord(message.metadata)) return null;
  const metadata = message.metadata;
  for (const record of [metadata, metadata["prompt_metadata"], metadata["promptMetadata"]]) {
    const stop = isRecord(record) ? normalizeString(record[CONTINUED_STOP_METADATA_KEY]) : null;
    if (stop) return stop;
  }
  return null;
}

/**
 * The prompts of presses of Continue whose Stop the chat shows: each carries
 * on the stopped request in its own words, or sends its build again, so the
 * chat draws no bubble for it, and the new turn's row follows the stopped one.
 */
export function continuePromptIds(messages: readonly ChatMessage[]): Set<string> {
  const stops = new Set(messages
    .filter((message) => getControllerConversationNoticeKind(message) === "run_cancellation")
    .map((message) => message.id));
  return new Set(messages
    .filter((message) => {
      const stop = readContinuedStop(message);
      return stop !== null && stops.has(stop);
    })
    .map((message) => message.id));
}

export function getControllerConversationNoticeKind(
  message: ChatMessage,
): ControllerConversationNoticeKind | null {
  if (typeof message.authorId === "string" && message.authorId.trim().length > 0) {
    return null;
  }
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  if (!metadata) {
    return null;
  }
  if (normalizeString(metadata["source"]) !== "controller") {
    return null;
  }
  const kind = normalizeString(metadata["kind"]);
  return kind === "runtime_alert" || kind === "run_cancellation" ? kind : null;
}

export function extractControllerConversationNoticeStatus(message: ChatMessage): string | null {
  const kind = getControllerConversationNoticeKind(message);
  if (!kind) {
    return null;
  }

  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const details = extractMessageDetails(metadata);
  // Its turn runs on another machine, so the notice ends nothing.
  if (readRunsInstead(details)) {
    return null;
  }
  const candidates: unknown[] = [
    details?.["finalStatus"],
    details?.["runStatus"],
    details?.["status"],
    details?.["outcome"],
    metadata?.["status"],
    metadata?.["outcome"],
  ];
  for (const candidate of candidates) {
    const normalized = normalizeString(candidate);
    if (normalized) {
      return normalized;
    }
  }

  return kind === "run_cancellation" ? "canceled" : "failed";
}

/**
 * The notice's text for `reader`. A runtime alert tells a reader to start,
 * reconnect or stop a machine in Machines only when they can change the space
 * (see ControllerConversationNoticeReader).
 */
export function resolveControllerConversationNoticeContent(
  message: ChatMessage,
  reader?: ControllerConversationNoticeReader | null,
): string {
  const kind = getControllerConversationNoticeKind(message);
  if (kind !== "runtime_alert") {
    return message.content;
  }

  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  return resolveRuntimeAlertContent(metadata, message.content, reader);
}

export function resolveControllerConversationNoticeLabel(message: ChatMessage): string | null {
  const kind = getControllerConversationNoticeKind(message);
  if (kind !== "runtime_alert") {
    return "Run canceled";
  }

  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const details = extractMessageDetails(metadata);
  if (normalizeString(details?.["reason"] ?? metadata?.["reason"]) === "automation_launch_failed") {
    return "Scheduled run couldn't start";
  }
  const fallback = readRunsInstead(details);
  if (fallback) {
    return fallback.kind === "computer" ? null : "Hosted machine unavailable";
  }
  if (isRuntimeLimitWaitAlert(details)) {
    return "Waiting for a machine";
  }
  return isRecoverableRuntimeStartAlert(details, message.content)
    ? "Workspace starting"
    : "Workspace unavailable";
}
