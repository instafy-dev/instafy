import { ReplyRowText } from "./useReplyRowLayout";
import { useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import type { CSSProperties, ComponentType, MouseEvent, MutableRefObject, ReactNode } from "react";
import {
  Activity,
  ClipboardCheck,
  CompressLines,
  GitBranch,
  Globe,
  NavArrowRight,
  OpenNewWindow,
  WarningTriangle,
} from "iconoir-react";
import { IconButton } from "../../../components/Button";
import { Text } from "../../../components/Text";
import { AiFace } from "../../../components/AiFace";
import { formatAiAccessibleName } from "../../../components/AiTag";
import { AI_TILE_SHAPE_CLASS } from "../../../components/OctoCoin";
import { Spinner } from "../../../components/Spinner";
import { SEMANTIC_TONE_CLASSES } from "../../../theme/semanticTones";
import { aiFaceKey, stackAiFaces } from "../../../utils/aiFace";
import type { ChatMessage, ChatMessageCommitRange,
  ChatMessageFileChange, ChatMessageUnsavedReason } from "../types";
import { ActionRequestOrPreviewEntry } from "./ActionRequestOrPreviewEntry";
import { ChatMessageAvatar } from "./ChatMessageAvatar";
import type { AssistantAvatarMotion } from "./chatAssistantIdentity";
import { ChoiceQuestionCard } from "./ChoiceQuestionCard";
import { EvidenceReading } from "./EvidenceReading";
import { useReplyChoiceQuestion } from "./choiceQuestionHost";
import { IntegrationRequestEntry, SecretRequestEntry } from "./ChatCredentialRequestEntries";
import { MultiAgentPlanEntry } from "./MultiAgentPlanEntry";
import {
  normalizeActivityText,
  parseTodoItems,
  splitActivityLeadAndDetails,
  stripWorkspacePrefixForPreview,
  truncate,
} from "./chatContentHelpers";
import {
  readControllerStampedTurnEngine,
  resolveRetryingStatusPresentation,
  resolveRunFailurePresentation,
} from "../../../conversations/runFailurePresentation";
import { readAiSignInStamp } from "../../../conversations/aiSignIns";
import { extractMessageDetails, getMessageType } from "./chatMessageMetadata";
import { agentJobThreadAcknowledgementIds, extractAgentJobId, shouldRenderLocalCapabilityStatusAsTimeline } from "./chatMessagePresentation";
import {
  RunFailureMessageBody,
  SaveReportDetails,
  takeFoldedRetryFocus,
  useRunFailureAutoRetryActive,
  useTurnEngineSpeakerLine,
} from "./RunFailureNotice";
import { ChatRunStopActions } from "./ChatRunStopNotice";
import { isCompactionStatusText } from "./assistantStatusHeuristics";
import type { AgentThreadBranchParticipant, AgentThreadBranchRow } from "./agentThreadBranchRows";
import {
  THREAD_SPINE_DEFAULT_NOTCH_OFFSET_PX,
  THREAD_SPINE_END_SEGMENT_HEIGHT_PX,
  THREAD_SPINE_END_SEGMENT_TOP_PX,
} from "./threadPreviewHelpers";
import { ThreadSpine, type ThreadSpineTone } from "./ThreadSpine";
import {
  formatProxyUpstreamErrorSummary,
  resolveProxyUpstreamErrorGuidance,
} from "./proxyError";
import { sitePreviewFromMessage } from "./sitePreviewRequest";
import { isTransientThreadUpdate } from "./threadPreviewProxyError";
import { TurnActivityDetails } from "./TurnActivityDetails";
import { TurnActivityLine } from "./TurnActivityLine";
import { useSteadyActivityLabel } from "./useSteadyActivityLabel";
import { detailsOnlySummary, THINKING_LINE, type DetailItem, type TurnActivity } from "./turnActivity";
import { TurnBrowserApprovalRow, type TurnBrowserApproval } from "./turnBrowserApproval";
import { isRecord } from "../../../utils/isRecord";

const COMPACTION_STATUS_LABEL = "Re-organizing my thoughts";
const NO_EARLIER_ATTEMPTS: EarlierAttemptDetails[] = [];
const NO_REPLY_NOTES: ChatMessage[] = [];
const TRY_ORDINALS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];
const TRY_COUNTS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** "First try", "Second try": the label of the try at `index` in a retried turn's Details. */
function tryLabel(index: number): string {
  const ordinal = TRY_ORDINALS[index];
  return ordinal ? `${ordinal} try` : `Try ${index + 1}`;
}

/** The line of a turn that ran no step itself after it was tried again: "Took two tries". */
function retriedTurnLine(tries: number): string {
  return `Took ${TRY_COUNTS[tries - 2] ?? tries} tries`;
}

function normalizeAgentHandle(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().replace(/^@+/, "").trim().toLowerCase();
  return trimmed ? `@${trimmed}` : null;
}

/**
 * The message of this turn whose line goes under the header: the one that
 * carries a turn engine's controller stamp (its reply or failure, which the
 * controller stamps from the job, or another of its messages), else its
 * reply, which may name the sign-in it ran on (docs/Local-Engine-Turns.md
 * 11.20). The line itself says nothing for a reply that names none of the
 * viewer's own.
 */
function speakerLineMessage(
  row: ChatMessage,
  finalSummaryMessage: ChatMessage | null,
): ChatMessage | null {
  const metadata = isRecord(row.metadata) ? row.metadata : null;
  const threadMessages = Array.isArray(metadata?.threadMessages) ? metadata.threadMessages : [];
  for (const candidate of [finalSummaryMessage, ...threadMessages]) {
    if (isRecord(candidate) && readControllerStampedTurnEngine(candidate.metadata) !== null) {
      return candidate as unknown as ChatMessage;
    }
  }
  return finalSummaryMessage && readAiSignInStamp(finalSummaryMessage.metadata) !== null ? finalSummaryMessage : null;
}

function formatHiddenUpdateLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function resolveTerminalStatusMarker(tone: ThreadSpineTone, isCompleted: boolean) {
  if (!isCompleted) {
    return null;
  }
  // The shared icon tones read at 3:1 on white, slate-50 and a hovered row in
  // both themes; sand-500 read 1.9:1 on white.
  if (tone === "danger") {
    return {
      label: "Run failed",
      iconClassName: SEMANTIC_TONE_CLASSES.danger.icon,
    };
  }
  if (tone === "warning") {
    return {
      label: "Run needs attention",
      iconClassName: SEMANTIC_TONE_CLASSES.warning.icon,
    };
  }
  return null;
}

function resolveProxyGuidanceContent(update: ChatMessage): string | null {
  // A retry notice quoting a provider error is not the failure the summary
  // stands for; it must not lend its guidance to the final row.
  if (isTransientThreadUpdate(update)) {
    return null;
  }
  const updateType = (getMessageType(update) ?? "").trim().toLowerCase();
  const isActivityUpdate = updateType === "reasoning" || updateType === "status";
  const rawContent = isActivityUpdate ? normalizeActivityText(update.content) : update.content.trim();
  return resolveProxyUpstreamErrorGuidance(rawContent) ? rawContent : null;
}

function normalizeInlineUpdateDedupeKey(content: string, updateType: string): string | null {
  const normalizedContent = content.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalizedContent) {
    return null;
  }
  return `${updateType}:${normalizedContent}`;
}

// Every face in the stack fills the same 20px slot, no inset (docs/Brand.md,
// "One rule for faces"), and the stack's 1px separator is a ring on the face
// itself, as in the conversation roster. So it follows the face's own shape
// (the AI tile's corners), sits outside the tile's inside hairline and draws
// above the face's avatar coin shadow: a clean edge with the soft shadow
// outside it. Nothing is positioned, so tree order decides which face covers
// which.
const BRANCH_PARTICIPANT_SLOT_CLASS = `inline-flex h-5 w-5 shrink-0 first:ml-0 -ml-1.5 ${AI_TILE_SHAPE_CLASS} *:ring-1 *:ring-white dark:*:ring-slate-950`;

function BranchParticipantAvatar({ participant }: { participant: AgentThreadBranchParticipant }) {
  const title = `@${participant.handle}`;
  // Each slot is one image named for its AI ("@ben, AI"); the tooltip keeps
  // the handle alone. The face inside is AiFace (Octo's tile, the AI's own
  // picture or one of Octo's hatchlings), whose root is the tile itself, so
  // the slot's separator ring lands on it.
  return (
    <span role="img" className={BRANCH_PARTICIPANT_SLOT_CLASS} title={title} aria-label={formatAiAccessibleName(title)}>
      <AiFace identity={participant} className="h-full w-full" />
    </span>
  );
}

function AgentThreadBranchRowEntry({
  branch,
  onOpen,
}: {
  branch: AgentThreadBranchRow;
  onOpen: (threadLocalId: string) => void;
}) {
  // Up to three faces, never the same one twice: a repeat (two helpers that
  // wear one face) folds into the +N with everyone past three.
  const participants = stackAiFaces(branch.participants, (participant) => participant, 3);
  const title = branch.title || "Thread";
  return (
    <div
      data-testid="agent-thread-branch-row"
      className="flex min-w-0 items-center gap-2 rounded-xl border border-slate-200/70 bg-white/70 px-2.5 py-1.5 text-xs text-slate-600 shadow-sm shadow-slate-200/30 dark:border-slate-800/80 dark:bg-slate-950/35 dark:text-slate-300 dark:shadow-none"
    >
      <GitBranch
        aria-hidden="true"
        className="h-3.5 w-3.5 flex-none -scale-x-100 text-primary-500 dark:text-primary-300"
      />
      <span className="min-w-0 flex-1 truncate font-medium text-slate-700 dark:text-slate-100" title={title}>
        {title}
      </span>
      {branch.participants.length > 1 ? (
        <span role="group" className="flex flex-none items-center" aria-label={`Participants: ${branch.participants.map((entry) => `@${entry.handle}`).join(", ")}`}>
          {participants.shown.map((participant) => (
            <BranchParticipantAvatar key={aiFaceKey(participant)} participant={participant} />
          ))}
          {participants.more > 0 ? (
            <span aria-hidden="true" className="pl-1 text-xxs font-medium text-slate-600 dark:text-slate-400">
              +{participants.more}
            </span>
          ) : null}
        </span>
      ) : null}
      {branch.hiddenActivityCount > 0 ? (
        <span
          className="instafy-branch-hidden-activity-indicator relative inline-flex h-5 w-5 flex-none items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 shadow-sm after:absolute after:-right-1 after:-top-1 after:flex after:h-3.5 after:min-w-3.5 after:items-center after:justify-center after:rounded-full after:bg-slate-700 after:px-0.5 after:text-3xs after:font-semibold after:leading-none after:text-white after:content-[attr(data-count)] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:after:bg-slate-200 dark:after:text-slate-900"
          data-count={String(branch.hiddenActivityCount)}
          title={formatHiddenUpdateLabel(branch.hiddenActivityCount, "child thread update")}
          aria-label={formatHiddenUpdateLabel(branch.hiddenActivityCount, "child thread update")}
          role="note"
        >
          <Activity aria-hidden="true" className="h-3 w-3" />
        </span>
      ) : null}
      {branch.isRunning ? (
        <Spinner aria-label="Child thread is running" tone="primary" size="xs" className="h-3.5 w-3.5 flex-none" />
      ) : null}
      <IconButton
        aria-label={`Open child thread: ${title}`}
        variant="ghost"
        size="xs"
        radius="full"
        onPress={() => onOpen(branch.threadLocalId)}
        className="flex-none text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-200"
      >
        <OpenNewWindow aria-hidden="true" className="h-3.5 w-3.5" />
      </IconButton>
    </div>
  );
}

export type MessageContentProps = Pick<
  import("./ChatMessageContent").MessageContentProps, "content" | "projectId" | "isAssistantReply" | "isReplyDraft"
>;

/** A failed try that was tried again, as the retry's Details list it. */
export type EarlierAttemptDetails = {
  id: string;
  /** The message that said the try failed, when it is in the transcript. */
  failureId: string | null;
  details: DetailItem[];
  /** The attempt's raw failure reason, shown only in Details. */
  failureText: string | null;
};

export type ChatFileChangeListProps = {
  files: ChatMessageFileChange[];
  projectId?: string | null;
  commitRange?: ChatMessageCommitRange | null;
  unsavedReason?: ChatMessageUnsavedReason | null;
  messageId?: string | null;
  messageTimestamp?: number | null;
  /** The turn opened a site in a preview: files it created read as the site it made. */
  madeSite?: boolean;
};

export type AgentJobThreadPreviewLayoutProps = {
  message: ChatMessage;
  projectId?: string | null;
  branchThreads: AgentThreadBranchRow[];
  hideThreadSpine?: boolean;
  showHeaderAvatar: boolean;
  assistantAvatarMotion: AssistantAvatarMotion;
  showHeaderIdentity?: boolean;
  threadSpeaker?: ReactNode;
  /**
   * True when the surrounding row's speaker header already shows the terminal
   * run-status marker; the preview then skips its own status caption so run
   * state reads exactly once, at entry-header level (#145).
   */
  runStatusShownInEntryHeader?: boolean;
  /** The turn's plain-language line and the steps behind its Details (turnActivity). */
  activity: TurnActivity;
  /** The failed tries this turn replaced, oldest first, when it was tried again. */
  earlierAttempts?: EarlierAttemptDetails[];
  /** This failed turn's automatic resend went out, and the retry has shown nothing yet. */
  autoRetryPending?: boolean;
  /** The run's browser prompt, when this turn waits on the viewer's answer; shown under the line. */
  browserApproval?: TurnBrowserApproval["row"];
  detailsOpen: boolean;
  /** Cards stay in the turn's default view: they ask the person for something or show what it made. */
  cards: ChatMessage[];
  /**
   * The notes its runtime placed under the reply (`presentation.placement:
   * "reply_note"`), such as changes that stayed on the computer: plain lines
   * under the reply and its files once the turn is done, Details open or not.
   */
  replyNotes?: ChatMessage[];
  isThreadUnresolved: boolean;
  canCancelTerminalRun: boolean;
  cancelPending: boolean;
  expandedUpdateIds: Record<string, boolean>;
  finalSummaryMessage: ChatMessage | null;
  /** The reply the model is writing: it grows in the reply's place until the reply lands. */
  replyDraft?: string | null;
  progressNote?: string;
  /**
   * The notice of the Stop of this turn: once the line says it stopped, who
   * stopped it (when it was someone else) and Continue follow the line.
   */
  stopNotice?: ChatMessage | null;
  hasPreview: boolean;
  previewText: string;
  isCompleted: boolean;
  shouldAnimateThreadLiveState: boolean;
  latestFiles: ChatMessageFileChange[] | null;
  latestCommitRange?: ChatMessageCommitRange | null;
  latestUnsavedReason?: ChatMessageUnsavedReason | null;
  latestFilesMessageId?: string | null;
  latestFilesMessageTimestamp?: number | null;
  isRunning: boolean;
  finalSpineTone: ThreadSpineTone;
  threadPreviewRootRef: MutableRefObject<HTMLDivElement | null>;
  threadPreviewRef: MutableRefObject<HTMLDivElement | null>;
  threadPreviewRootStyle: CSSProperties;
  threadPreviewRailStyle: CSSProperties;
  threadSpineJunctionOffsetClass: string;
  threadSpineHeaderOffsetClass: string;
  onOpenBranchThread: (threadLocalId: string) => void;
  onToggleDetails: () => void;
  onToggleUpdateExpanded: (messageId: string) => void;
  onCancelRun: () => void;
  onCancelTerminalCommand?: (() => void | Promise<void>) | null;
  onMessageContextMenu?: (event: MouseEvent<HTMLDivElement>, messageId: string) => void;
  MessageContent: ComponentType<MessageContentProps>;
  ChatFileChangeList: ComponentType<ChatFileChangeListProps>;
};

/**
 * The most a stopped turn's change line reads "Saving…": longer than a save
 * takes (its apply, its sync and the wait for the sync's answer), so a save
 * whose machine went away never keeps it. It counts from the save's start,
 * which comes before the Stop, and the controller takes the stopped turn's
 * report for as long after the Stop, so the line never waits for a report
 * that can no longer come.
 */
export const STOPPED_TURN_SAVING_MAX_MS = 5 * 60 * 1000;

/**
 * The change line of a turn stopped while it saved its change: the save runs
 * on, and the line reads "Saving…" until its change comes, which takes this
 * line's place. The line above it already reads "Stopped".
 */
function StoppedTurnSaving({ since }: { since: number }) {
  const until = since + STOPPED_TURN_SAVING_MAX_MS;
  const [shown, setShown] = useState(() => Date.now() < until);
  useEffect(() => {
    const wait = until - Date.now();
    setShown(wait > 0);
    if (wait <= 0) {
      return;
    }
    const timer = window.setTimeout(() => setShown(false), wait);
    return () => window.clearTimeout(timer);
  }, [until]);
  if (!shown) {
    return null;
  }
  return (
    <div className="relative pt-1" role="status" data-testid="turn-change-saving">
      <Text as="p" variant="caption" tone="muted" className="flex h-5 min-w-0 items-center leading-5">
        <span className="instafy-status-sweep min-w-0 truncate" data-sweep-text="Saving…">
          Saving…
        </span>
      </Text>
    </div>
  );
}

export function AgentJobThreadPreviewLayout({
  message,
  projectId,
  branchThreads,
  hideThreadSpine = false,
  showHeaderAvatar,
  assistantAvatarMotion,
  showHeaderIdentity = true,
  threadSpeaker,
  runStatusShownInEntryHeader = false,
  activity,
  earlierAttempts = NO_EARLIER_ATTEMPTS,
  autoRetryPending = false,
  browserApproval = null,
  detailsOpen,
  cards,
  replyNotes = NO_REPLY_NOTES,
  isThreadUnresolved,
  expandedUpdateIds,
  finalSummaryMessage,
  replyDraft = null,
  progressNote,
  stopNotice = null,
  hasPreview,
  previewText,
  isCompleted,
  shouldAnimateThreadLiveState,
  latestFiles,
  latestCommitRange,
  latestUnsavedReason,
  latestFilesMessageId,
  latestFilesMessageTimestamp,
  isRunning,
  finalSpineTone,
  threadPreviewRootRef,
  threadPreviewRef,
  threadPreviewRootStyle,
  threadPreviewRailStyle,
  threadSpineJunctionOffsetClass,
  threadSpineHeaderOffsetClass,
  onOpenBranchThread,
  onToggleDetails,
  onToggleUpdateExpanded,
  onMessageContextMenu,
  MessageContent,
  ChatFileChangeList,
}: AgentJobThreadPreviewLayoutProps) {
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  const agentMetadata = metadata && isRecord(metadata.agent) ? metadata.agent : null;
  const detailsId = useId();
  // The row id is synthetic; list the replies it shows so reading them clears
  // their notification (useConversationNotificationRead).
  const acknowledgementIds = useMemo(() => agentJobThreadAcknowledgementIds(message).join(" "), [message]);
  const headerIdentityVisible = showHeaderIdentity && showHeaderAvatar;
  const threadOwnerHandle = normalizeAgentHandle(agentMetadata?.handle);
  const ownerBadge = showHeaderIdentity ? threadOwnerHandle : null;
  // The reply stays the agent's; a turn that ran on a turn engine says so in
  // one plain line under the header, from the controller's stamp alone
  // (docs/Local-Engine-Turns.md 5.7), and one that ran on the viewer's own
  // sign-in names it for them (11.20).
  const lineMessage = useMemo(
    () => speakerLineMessage(message, finalSummaryMessage),
    [finalSummaryMessage, message],
  );
  const turnEngineSpeakerLine = useTurnEngineSpeakerLine(lineMessage);
  const terminalStatusMarker = resolveTerminalStatusMarker(finalSpineTone, isCompleted);
  // A question with buttons closes the turn, under everything else it shows.
  // The reply above it is then what it says before the question.
  const choice = useReplyChoiceQuestion(finalSummaryMessage);
  const finalSummaryContent = choice ? choice.before : (finalSummaryMessage?.content.trim() ?? "");
  const formattedFinalSummaryContent =
    formatProxyUpstreamErrorSummary(finalSummaryContent) ?? finalSummaryContent;
  const formattedFinalSummaryLower = formattedFinalSummaryContent.toLowerCase();
  const finalSummaryLooksLikeProxyError =
    formattedFinalSummaryLower.includes("rejected the ai request") ||
    formattedFinalSummaryLower.includes("retry later or switch credentials") ||
    formattedFinalSummaryLower.includes("credentials need reconnecting") ||
    formattedFinalSummaryLower.includes("quota");
  const finalSummaryDirectProxyGuidance = resolveProxyUpstreamErrorGuidance(finalSummaryContent);
  const updateMessages = useMemo(
    () => activity.details.flatMap((item) => (item.kind === "update" ? [item.message] : [])),
    [activity.details],
  );
  // Reasoning is the model thinking aloud, never the source of the reply's guidance.
  const proxyGuidanceContentFromUpdates = finalSummaryLooksLikeProxyError
    ? [...updateMessages]
        .reverse()
        .filter((update) => (getMessageType(update) ?? "").trim().toLowerCase() !== "reasoning")
        .map(resolveProxyGuidanceContent)
        .find(Boolean) ?? null
    : null;
  const inheritedProxyGuidanceContent =
    proxyGuidanceContentFromUpdates ?? (finalSummaryDirectProxyGuidance ? finalSummaryContent : null);
  const finalSummaryDisplayContent = inheritedProxyGuidanceContent
    ? (formatProxyUpstreamErrorSummary(inheritedProxyGuidanceContent) ?? inheritedProxyGuidanceContent)
    : formattedFinalSummaryContent;
  const finalSummaryLower = finalSummaryDisplayContent.toLowerCase();
  const finalSummaryCoversProxyError =
    finalSummaryDirectProxyGuidance !== null ||
    finalSummaryLooksLikeProxyError ||
    finalSummaryLower.includes("rejected the ai request") ||
    finalSummaryLower.includes("retry later or switch credentials") ||
    finalSummaryLower.includes("credentials need reconnecting") ||
    finalSummaryLower.includes("quota");
  // Every failed turn renders one failure block: a short friendly sentence,
  // "Try again", and the raw text and the turn's steps behind its Details. A
  // proxy failure reads from its raw diagnostic, so the block can say whose
  // AI it was and offer "Manage AI" when settings can fix it.
  const runFailurePresentation =
    isCompleted && finalSpineTone === "danger" && finalSummaryMessage !== null
      ? resolveRunFailurePresentation({
          metadata: finalSummaryMessage.metadata,
          content: inheritedProxyGuidanceContent ?? finalSummaryDisplayContent,
          assumeFailed: true,
        })
      : null;
  // While Instafy tries a failed turn again by itself, the turn is one quiet
  // line: no failure block, no status and no red.
  const quietRetry = useRunFailureAutoRetryActive(
    runFailurePresentation ? finalSummaryMessage : null,
    autoRetryPending,
  );
  // A turn reads its outcome once. A failed turn shows it in its failure
  // block (or the quiet retry line), so its header carries no status; only a
  // failure with nothing to show below keeps the marker.
  const shownStatusMarker = runFailurePresentation === null ? terminalStatusMarker : null;
  const spineTone: ThreadSpineTone = quietRetry ? "neutral" : finalSpineTone;
  // Octo's notes listed in Details, once each, never repeating the reply.
  const visibleUpdateIds = useMemo(() => {
    const keys = new Set<string>();
    const ids = new Set<string>();
    for (const update of updateMessages) {
      const updateType = (getMessageType(update) ?? "").trim().toLowerCase();
      const isActivityUpdate = updateType === "reasoning" || updateType === "status";
      const rawContent = isActivityUpdate ? normalizeActivityText(update.content) : update.content.trim();
      const retryingPresentation = isActivityUpdate
        ? resolveRetryingStatusPresentation({ metadata: update.metadata, content: rawContent })
        : null;
      const content =
        retryingPresentation?.displayText ?? formatProxyUpstreamErrorSummary(rawContent) ?? rawContent;
      if (content && finalSummaryDisplayContent && content === finalSummaryDisplayContent) {
        continue;
      }
      if (
        terminalStatusMarker !== null &&
        finalSummaryMessage !== null &&
        finalSummaryCoversProxyError &&
        resolveProxyUpstreamErrorGuidance(rawContent) !== null
      ) {
        continue;
      }
      const dedupeKey = normalizeInlineUpdateDedupeKey(content, updateType);
      if (dedupeKey && keys.has(dedupeKey)) {
        continue;
      }
      if (dedupeKey) {
        keys.add(dedupeKey);
      }
      ids.add(update.id);
    }
    return ids;
  }, [finalSummaryCoversProxyError, finalSummaryDisplayContent, finalSummaryMessage, terminalStatusMarker, updateMessages]);
  const detailItems = useMemo(
    () => activity.details.filter((item) => item.kind !== "update" || visibleUpdateIds.has(item.id)),
    [activity.details, visibleUpdateIds],
  );
  // Details opens once the turn has done something: a step, a note, a plan or
  // a child thread. Reasoning titles are listed there too, but on their own
  // they leave the line plain ("Thinking…" before the first step).
  const hasDetails =
    detailItems.some(
      (item) => item.kind !== "update" || (getMessageType(item.message) ?? "").trim().toLowerCase() !== "reasoning",
    ) ||
    branchThreads.length > 0 ||
    earlierAttempts.length > 0;
  // A failed turn has one Details: the failure block's, which lists the steps.
  const activityLineOpensDetails = hasDetails && runFailurePresentation === null;
  // A done turn that ran no step but left notes, a plan or a thread still
  // gets a line, so its Details can open: "Wrote 2 notes". So does a retry
  // whose earlier attempt Details lists.
  const activityText =
    activity.live ??
    activity.summary ??
    (activityLineOpensDetails ? detailsOnlySummary(detailItems, branchThreads.length) : null) ??
    (activityLineOpensDetails && earlierAttempts.length > 0 ? retriedTurnLine(earlierAttempts.length + 1) : null) ??
    "";
  // While the turn runs, a label holds until the next one has lasted: a step
  // that ends at once, a short pause between steps, or the last step before
  // the done line (or the failure block), never flashes past. A Stop's done
  // line says at once that it stopped: held behind a "Thinking…" that had just
  // come up, "Stopped" showed 1.4 s after the press (a local test, Nov 5).
  const lineLive = activity.live !== null;
  const lineText = useSteadyActivityLabel(activityText, lineLive, activity.stopped === true);
  // The Stop this row's line says the turn ended on.
  const lineStopNotice = activity.stopped === true && !lineLive ? stopNotice : null;
  // A retry that replaced a failed turn holding focus takes it, in the same
  // commit: its line, or its own failure block's first control.
  useLayoutEffect(() => {
    if (earlierAttempts.length === 0 || !takeFoldedRetryFocus(earlierAttempts.map((attempt) => attempt.failureId))) {
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body) {
      return;
    }
    threadPreviewRootRef.current
      ?.querySelector<HTMLElement>(
        'button[data-testid="turn-activity-line"], [data-testid="run-failure-auto-retrying"], [data-testid="run-failure-retry"], [data-testid="run-failure-details-toggle"]',
      )
      ?.focus({ preventScroll: true });
  }, [earlierAttempts, threadPreviewRootRef]);
  // The turn ended and its last running label is still having its moment.
  const holdingLastLabel = !lineLive && lineText !== activityText;
  // A failed turn's one line is its failure block: a summary of its steps
  // above it would read like a turn that went fine. The block takes the
  // line's place once the last running label has held.
  const showFailureBlock = runFailurePresentation !== null && !holdingLastLabel;
  // Only the generic wait can carry the note. Apply it after the steady label
  // so its minimum hold can never keep the sentence over the first answer.
  const thinking = lineText === THINKING_LINE && activity.live === THINKING_LINE;
  const animateLine = shouldAnimateThreadLiveState && !browserApproval && replyDraft === null;
  const showActivityLine = lineText.length > 0 && (runFailurePresentation === null || holdingLastLabel) &&
    !(thinking && replyDraft !== null && !activityLineOpensDetails);
  const showDetailsPanel = detailsOpen && activityLineOpensDetails;
  const activityLine = (
    <TurnActivityLine
      text={lineText}
      progressNote={thinking && animateLine && !autoRetryPending && !isCompleted ? progressNote : undefined}
      completedSteps={lineLive && shouldAnimateThreadLiveState && !browserApproval
        ? detailItems.filter((item) => item.kind === "step" && item.step.state === "done").length
        : 0}
      live={lineLive}
      animate={animateLine}
      interactive={activityLineOpensDetails}
      detailsOpen={showDetailsPanel}
      detailsId={detailsId}
      onToggleDetails={onToggleDetails}
    />
  );
  // The turn's preview card: the files it created are that site.
  const madeSite = cards.some((card) => sitePreviewFromMessage(card) !== null);
  const normalizeThreadPlaceholderText = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/\.\.\.$/, "")
      .replace(/…$/, "")
      .replace(/[.!]+$/g, "")
      .trim();
  const finalSummaryPlaceholderText = normalizeThreadPlaceholderText(finalSummaryDisplayContent);
  const hasUsefulFinalSummary =
    isCompleted &&
    finalSummaryMessage !== null &&
    finalSummaryPlaceholderText.length > 0 &&
    finalSummaryPlaceholderText !== "thinking" &&
    finalSummaryPlaceholderText !== "reasoning";
  const hasUsefulPreview =
    isCompleted &&
    hasPreview &&
    choice === null &&
    !["", "completed", "thinking", "reasoning"].includes(normalizeThreadPlaceholderText(previewText));
  const showSummaryBody = isCompleted && (hasUsefulFinalSummary || hasUsefulPreview || terminalStatusMarker !== null);
  const showReplyBody = showSummaryBody && (runFailurePresentation === null || showFailureBlock);
  // Only a visible access card or its status replaces this saved runtime line.
  const spaceAccessFallback = cards.length > 0 && !terminalStatusMarker && !runFailurePresentation &&
    (hasUsefulFinalSummary ? finalSummaryDisplayContent : previewText).trim() === "I need read access to continue.";
  // The reply as the model writes it, until it lands. A failed turn whose
  // resend writes its reply before it shows anything else keeps its "Trying
  // again…" line (it holds focus after a press on Try again, until the turn
  // that replaced it takes it), and the reply grows under it, in this row.
  const showReplyDraft = replyDraft !== null && (!showReplyBody || autoRetryPending);
  // Opening Details never changes this: the line must stay under the pointer
  // that opened it, so the turn keeps its chrome either way.
  const canUseTightCompletedLayoutBase =
    isCompleted &&
    (choice !== null || (showSummaryBody && finalSummaryDisplayContent.length > 0)) &&
    (hideThreadSpine || finalSummaryDisplayContent.length <= 420);
  // A short settled reply drops the run-activity spine, even with a file-change
  // rail under it. A failure with nothing else to show (no steps, cards or
  // child threads) is its failure block alone; otherwise it keeps its fuller
  // chrome.
  const useTightCompletedSummaryLayout = canUseTightCompletedLayoutBase && terminalStatusMarker === null;
  const useTightTerminalSummaryLayout =
    canUseTightCompletedLayoutBase &&
    latestFiles === null &&
    terminalStatusMarker !== null &&
    !showActivityLine &&
    cards.length === 0 &&
    branchThreads.length === 0;
  const useTightThreadPreviewLayout = useTightCompletedSummaryLayout || useTightTerminalSummaryLayout;
  const hasThreadPreviewHeaderContent = headerIdentityVisible || Boolean(ownerBadge);
  const showThreadPreviewHeader = useTightTerminalSummaryLayout
    ? false
    : headerIdentityVisible || (!useTightCompletedSummaryLayout && hasThreadPreviewHeaderContent);
  const showThreadPreviewSpine = !hideThreadSpine && !useTightThreadPreviewLayout;
  // Run status reads exactly once, at header level: the preview's own header
  // row when it renders, else the outer row's speaker header when that
  // carries it; the content-level caption is the fallback for headerless
  // continuation entries (#145).
  const showTerminalStatusInHeader = shownStatusMarker !== null && showThreadPreviewHeader;
  const showTerminalStatusCaption =
    shownStatusMarker !== null && !showTerminalStatusInHeader && !runStatusShownInEntryHeader;
  const terminalStatusTextClassName =
    finalSpineTone === "danger"
      ? "text-rose-700 dark:text-rose-200"
      : "text-secondary-800 dark:text-secondary-100";
  const threadPreviewRailRenderStyle = {
    ...threadPreviewRailStyle,
    top: showThreadPreviewHeader ? threadPreviewRailStyle.top : "0px",
  } as CSSProperties;

  // The turn's notes under its reply: once it is done, Details open or not,
  // and not while Instafy tries a failed turn again by itself.
  const shownReplyNotes = isCompleted && !quietRetry ? replyNotes : NO_REPLY_NOTES;
  const isEmptySettledTurn =
    !isRunning &&
    !isThreadUnresolved &&
    !shouldAnimateThreadLiveState &&
    terminalStatusMarker === null &&
    !showActivityLine &&
    !showSummaryBody &&
    choice === null &&
    replyDraft === null &&
    cards.length === 0 &&
    (!latestFiles || latestFiles.length === 0) &&
    branchThreads.length === 0 &&
    shownReplyNotes.length === 0;
  if (isEmptySettledTurn) {
    return threadSpeaker ?? null;
  }

  const renderThreadPreviewNotch = (offsetPx = THREAD_SPINE_DEFAULT_NOTCH_OFFSET_PX) =>
    hideThreadSpine || useTightThreadPreviewLayout ? null : (
      <ThreadSpine
        tone={spineTone}
        className={`pointer-events-none absolute top-0 h-full ${threadSpineJunctionOffsetClass}`}
        notches={[{ offsetPx, maskLine: true }]}
      />
    );

  const renderCard = (card: ChatMessage) => {
    const cardType = (getMessageType(card) ?? "").trim().toLowerCase();
    const cardDetails = extractMessageDetails(card.metadata);
    if (cardType === "integration_request") {
      return <IntegrationRequestEntry message={card} projectId={projectId ?? null} details={cardDetails} />;
    }
    if (cardType === "secret_request") {
      return <SecretRequestEntry message={card} projectId={projectId ?? null} details={cardDetails} />;
    }
    if (cardType === "action_request") {
      return <ActionRequestOrPreviewEntry message={card} details={cardDetails} projectId={projectId ?? null} />;
    }
    const content = card.content.trim();
    // Give the card's clip 4px of room for an outside focus ring (the plan
    // chips'): -ml-1 and -my-1 cancel p-1 on the left, top and bottom, and the
    // max-width grows by the 4px taken on the left. Not on the right, where
    // the bubble clips x flush with its edge: there the card ends 4px inside
    // it. On touch the clip reaches 10px under the last line (the card grows
    // by 6px), so Workstreams' and Cancel group's 44px targets stay whole.
    return (
      <div className="-ml-1 -my-1 min-w-0 max-w-[calc(100%+0.25rem)] overflow-hidden p-1 pointer-coarse:pb-2.5">
        {content ? <MessageContent content={content} projectId={projectId ?? null} /> : null}
        <MultiAgentPlanEntry details={cardDetails} planMessage={card} />
      </div>
    );
  };

  // Octo's notes, reasoning titles, statuses and plan updates, as Details lists them.
  const renderUpdate = (update: ChatMessage) => {
    const updateType = (getMessageType(update) ?? "").trim().toLowerCase();
    const isActivityUpdate = updateType === "reasoning" || updateType === "status";
    const rawContent = isActivityUpdate ? normalizeActivityText(update.content) : update.content.trim();
    const retryingPresentation = isActivityUpdate
      ? resolveRetryingStatusPresentation({ metadata: update.metadata, content: rawContent })
      : null;
    const content =
      retryingPresentation?.displayText ?? formatProxyUpstreamErrorSummary(rawContent) ?? rawContent;
    const updateTitle = retryingPresentation?.fullText ?? content;
    const expanded = Boolean(expandedUpdateIds[update.id]);
    const updateDetails = extractMessageDetails(update.metadata);
    const todoItems = updateType === "todo_list" ? parseTodoItems(updateDetails) : [];
    const isCompactionUpdate = isActivityUpdate && isCompactionStatusText(content);
    const isLocalCapabilityActivity =
      updateType === "local_capability_result" || shouldRenderLocalCapabilityStatusAsTimeline(update);
    const iconClassName = "mt-[1px] h-3 w-3 flex-shrink-0 text-slate-400 dark:text-slate-500";
    const updateIcon =
      updateType === "todo_list" ? (
        <ClipboardCheck className={iconClassName} aria-hidden="true" />
      ) : isCompactionUpdate ? (
        <CompressLines className={iconClassName} aria-hidden="true" />
      ) : isLocalCapabilityActivity ? (
        <Globe className={iconClassName} aria-hidden="true" />
      ) : isActivityUpdate ? (
        <Activity className={iconClassName} aria-hidden="true" />
      ) : null;
    const canExpand =
      content.length > 240 ||
      content.includes("\n") ||
      (update.metadata && JSON.stringify(update.metadata).length > 300);
    const previewSource = isCompactionUpdate
      ? COMPACTION_STATUS_LABEL
      : updateType === "file_change"
        ? stripWorkspacePrefixForPreview(content)
        : content;
    const previewLine = truncate(previewSource.replace(/\s+/g, " "), 200);
    const activityPreviewParts = isActivityUpdate ? splitActivityLeadAndDetails(previewLine) : null;
    const previewContent = (
      <span className="flex min-w-0 items-start gap-2">
        {updateIcon}
        {activityPreviewParts ? (
          <span className="min-w-0 truncate">
            <span className="font-medium text-slate-700 dark:text-slate-100">{activityPreviewParts.lead}</span>
            {activityPreviewParts.details ? (
              <span className="text-slate-600 dark:text-slate-300"> {activityPreviewParts.details}</span>
            ) : null}
          </span>
        ) : (
          <span className="min-w-0 truncate">{previewLine}</span>
        )}
      </span>
    );

    return (
      <div className="group min-w-0">
        <div
          data-testid="agent-thread-inline-update-row"
          className="flex min-h-6 min-w-0 items-center justify-between gap-2 rounded-lg pr-1 pointer-coarse:min-h-11"
        >
          {canExpand ? (
            <button
              type="button"
              onClick={() => onToggleUpdateExpanded(update.id)}
              className="min-w-0 flex-1 truncate text-left text-xs text-slate-600 hover:text-slate-800 dark:text-slate-300 dark:hover:text-slate-100"
              title={updateTitle}
            >
              {previewContent}
            </button>
          ) : (
            <div className="min-w-0 flex-1 truncate text-xs text-slate-600 dark:text-slate-300" title={updateTitle}>
              {previewContent}
            </div>
          )}
          {canExpand ? (
            <IconButton
              aria-label={expanded ? "Collapse update" : "Expand update"}
              variant="ghost"
              size="xs"
              radius="full"
              onPress={() => onToggleUpdateExpanded(update.id)}
              className={`transition-opacity ${
                expanded
                  ? "opacity-100"
                  : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[focus-visible]:opacity-100"
              }`}
            >
              <NavArrowRight
                className={`h-3 w-3 transition-transform ${
                  expanded ? "rotate-90 text-slate-600 dark:text-slate-200" : "text-slate-600 dark:text-slate-400"
                }`}
                aria-hidden="true"
              />
            </IconButton>
          ) : null}
        </div>

        {expanded ? (
          <div className="mt-2 rounded-xl bg-white/60 p-2 text-sm text-slate-700 dark:bg-slate-950/40 dark:text-slate-200">
            {isActivityUpdate ? (
              <p className="whitespace-pre-wrap break-words text-sm">{content}</p>
            ) : (
              <MessageContent content={content} projectId={projectId ?? null} />
            )}
            {todoItems.length > 0 ? (
              <ul className="mt-2 space-y-1 text-xs">
                {todoItems.map((item, itemIndex) => (
                  <li key={`${item.text}-${itemIndex}`} className="flex items-start gap-2">
                    <span
                      className={`mt-1 inline-flex h-2 w-2 flex-shrink-0 rounded-full ${
                        item.completed ? "bg-primary-500" : "bg-slate-300 dark:bg-slate-700"
                      }`}
                      aria-hidden="true"
                    />
                    <span
                      className={
                        item.completed
                          ? "line-through text-slate-600 dark:text-slate-400"
                          : "text-slate-600 dark:text-slate-200"
                      }
                    >
                      {item.text}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const branchThreadRows =
    branchThreads.length > 0 ? (
      <div className="mt-1.5 space-y-1.5">
        {branchThreads.map((branch) => (
          <AgentThreadBranchRowEntry key={branch.threadLocalId} branch={branch} onOpen={onOpenBranchThread} />
        ))}
      </div>
    ) : null;
  const latestSteps = (
    <TurnActivityDetails
      id={earlierAttempts.length > 0 ? `${detailsId}-latest` : detailsId}
      items={detailItems}
      renderUpdate={renderUpdate}
      footer={branchThreadRows}
    />
  );
  // A retry's Details lists the attempt it replaced first, then its own steps.
  const stepsList =
    earlierAttempts.length === 0 ? (
      latestSteps
    ) : (
      <div id={detailsId} className="min-w-0 space-y-1 py-1" data-testid="turn-activity-attempts">
        {earlierAttempts.map((attempt, index) => (
          <section
            key={attempt.id}
            aria-labelledby={`${detailsId}-attempt-${index}-label`}
            data-testid="turn-activity-earlier-attempt"
            className="min-w-0"
          >
            <Text as="p" id={`${detailsId}-attempt-${index}-label`} variant="caption" tone="muted">
              {tryLabel(index)}
            </Text>
            <TurnActivityDetails
              id={`${detailsId}-attempt-${index}`}
              items={attempt.details}
              renderUpdate={renderUpdate}
            />
            {attempt.failureText ? (
              <p className="whitespace-pre-wrap break-words text-xs text-slate-600 dark:text-slate-400">
                {attempt.failureText}
              </p>
            ) : null}
          </section>
        ))}
        {detailItems.length > 0 || branchThreads.length > 0 ? (
          <section aria-labelledby={`${detailsId}-latest-label`} className="min-w-0">
            <Text as="p" id={`${detailsId}-latest-label`} variant="caption" tone="muted">
              {tryLabel(earlierAttempts.length)}
            </Text>
            {latestSteps}
          </section>
        ) : null}
      </div>
    );

  // Keep the Details button mounted while the last running label settles.
  // An interruption, another heading or an engine attribution needs its own row.
  const sharedHeading = Boolean(threadSpeaker) && showActivityLine && isCompleted &&
    !lineLive && !holdingLastLabel && !lineStopNotice && !terminalStatusMarker &&
    !turnEngineSpeakerLine && !showThreadPreviewHeader;
  const preview = (
    // Clip only the horizontal axis: wide previews must not widen the chat,
    // but a vertical clip cut off the focus rings of the file chips, Review
    // changes and Undo that sit on this bubble's bottom edge. One axis clip
    // with the other visible is valid (hidden would turn visible into auto).
    // Browsers without overflow: clip (iOS 15) keep plain overflow-hidden.
    <div
      ref={threadPreviewRootRef}
      data-chat-message-id={message.id}
      data-chat-message-ids={acknowledgementIds || undefined}
      data-testid="chat-bubble-assistant"
      data-message-type="agent_job_thread"
      className="w-full min-w-0 max-w-2xl overflow-hidden supports-[overflow:clip]:overflow-x-clip supports-[overflow:clip]:overflow-y-visible text-sm text-slate-700 dark:text-slate-200"
      style={threadPreviewRootStyle}
      onContextMenu={
        onMessageContextMenu
          ? (event) => onMessageContextMenu(event, message.id)
          : undefined
      }
    >
      <div data-testid="agent-job-thread-preview" ref={threadPreviewRef} className="relative flex flex-col">
        {showThreadPreviewSpine ? (
          <ThreadSpine
            tone={spineTone}
            className={`pointer-events-none absolute top-0 ${threadSpineJunctionOffsetClass}`}
            style={threadPreviewRailRenderStyle}
          />
        ) : null}
        {showThreadPreviewHeader ? (
          <div className="relative h-8" data-testid="agent-thread-preview-header">
            <div className={`absolute ${threadSpineHeaderOffsetClass} top-0 flex items-center gap-1`}>
              {headerIdentityVisible ? (
                <span
                  className="relative z-10 inline-flex h-8 w-8 items-center justify-center"
                  data-testid="agent-job-thread-avatar"
                >
                  <ChatMessageAvatar
                    kind="assistant"
                    metadata={message.metadata ?? null}
                    motion={assistantAvatarMotion}
                  />
                </span>
              ) : (
                <span aria-hidden="true" className="h-8 w-8 shrink-0 pointer-events-none" />
              )}
              {ownerBadge ? (
                <span
                  data-testid="agent-thread-owner-badge"
                  className="inline-flex max-w-28 items-center text-xxs font-medium leading-none text-slate-600 dark:text-slate-400"
                  title={ownerBadge}
                >
                  <span className="truncate">{ownerBadge}</span>
                </span>
              ) : null}
              {showTerminalStatusInHeader && shownStatusMarker ? (
                <span
                  data-testid="agent-thread-terminal-status"
                  className={`inline-flex min-w-0 items-center gap-1 text-xxs font-semibold leading-none ${terminalStatusTextClassName}`}
                >
                  <WarningTriangle
                    aria-hidden="true"
                    className={`h-3 w-3 flex-none ${shownStatusMarker.iconClassName}`}
                  />
                  <span className="min-w-0 truncate">{shownStatusMarker.label}</span>
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {turnEngineSpeakerLine ? (
          // Words, not a badge or a logo: whose own engine ran this turn.
          <div className="relative min-w-0 pb-0.5">
            <Text as="p" variant="caption" tone="muted" className="break-words" data-testid="turn-engine-speaker-line">
              {turnEngineSpeakerLine}
            </Text>
          </div>
        ) : null}

        {showActivityLine ? (
          <div className={sharedHeading ? "chat-turn-heading relative flex flex-wrap items-center gap-x-2" : "relative py-1"}>
            {sharedHeading ? threadSpeaker : null}
            {renderThreadPreviewNotch()}
            {/* A stopped turn is one row: its line, then who stopped it when
                it was someone else, and Continue, as a failed turn's block
                holds its Try again. */}
            {lineStopNotice ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                {activityLine}
                <ChatRunStopActions notice={lineStopNotice} announce />
              </div>
            ) : activityLine}
          </div>
        ) : null}

        {browserApproval ? (
          // The run's prompt for the person who started it, under the line,
          // with no avatar of its own: it is part of this turn.
          <div className="relative min-w-0">
            <TurnBrowserApprovalRow agentName={browserApproval.agentName} onSettled={browserApproval.onSettled} />
          </div>
        ) : null}

        {showDetailsPanel ? <div className="relative min-w-0">{stepsList}</div> : null}

        {showReplyBody ? (
          <div
            className={`chat-thread-reply relative ${showActivityLine ? "pt-1" : "pt-2"} pb-0`}
            data-space-access-fallback={spaceAccessFallback || undefined}
            data-workflow-spine-notch-anchor={hideThreadSpine ? "true" : undefined}
          >
            {renderThreadPreviewNotch()}
            <EvidenceReading
              message={finalSummaryMessage}
              inline={!showActivityLine && !showThreadPreviewHeader && !turnEngineSpeakerLine &&
                !shownReplyNotes.length && !cards.length && !browserApproval && !latestFiles}
            >
              <div
                className={
                  terminalStatusMarker && !quietRetry
                    ? `space-y-1.5 border-l-2 pl-3 ${
                        finalSpineTone === "danger"
                          ? "border-rose-200 dark:border-rose-400/30"
                          : "border-secondary-200 dark:border-secondary-400/30"
                      }`
                    : "space-y-1.5"
                }
              >
                {showTerminalStatusCaption && shownStatusMarker ? (
                  // Headerless fallback: when neither the preview header nor
                  // the outer speaker header carries the run status, it opens
                  // the failure block — an entry-level state label set off by
                  // a tone-tinted left rule, not a filled chip competing with
                  // the separate changes section below. (#145)
                  <div
                    data-testid="agent-thread-terminal-status"
                    className={`flex items-center gap-1.5 text-xs font-semibold ${terminalStatusTextClassName}`}
                  >
                    <WarningTriangle
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 flex-none ${shownStatusMarker.iconClassName}`}
                    />
                    <span className="min-w-0 truncate">{shownStatusMarker.label}</span>
                  </div>
                ) : null}
                {runFailurePresentation && finalSummaryMessage ? (
                  <RunFailureMessageBody
                    message={finalSummaryMessage}
                    presentation={runFailurePresentation}
                    steps={hasDetails ? stepsList : null}
                    autoRetryPending={autoRetryPending}
                  />
                ) : hasUsefulFinalSummary && finalSummaryMessage ? (
                  <MessageContent isAssistantReply={finalSummaryMessage.role === "assistant"}
                    content={finalSummaryDisplayContent} projectId={projectId ?? null} />
                ) : hasUsefulPreview ? (
                  <MessageContent content={previewText} projectId={projectId ?? null} />
                ) : null}
              </div>
            </EvidenceReading>
          </div>
        ) : null}

        {showReplyDraft ? (
          // The reply as the model writes it, where the reply lands: the
          // turn's progress from now on, in this one row.
          <div className={`relative ${showActivityLine ? "pt-1" : "pt-2"} pb-0`}
            data-testid="chat-reply-draft" data-chat-draft-job-id={extractAgentJobId(message)}>
            {renderThreadPreviewNotch()}
            <div className="min-w-0" aria-busy="true">
              <ReplyRowText.Consumer>
                {(text) => <MessageContent isReplyDraft content={text?.get(message.id) ?? replyDraft} projectId={projectId ?? null} />}
              </ReplyRowText.Consumer>
            </div>
          </div>
        ) : null}

        {/* A card follows the reply: what the turn says comes first, then what
            it made or what it asks for. */}
        {cards.map((card) => (
          <div key={card.id} className="relative py-1">
            {renderThreadPreviewNotch()}
            <div className="min-w-0">{renderCard(card)}</div>
          </div>
        ))}

        {isCompleted && latestFiles ? (
          <div className="relative pt-1">
            <div className="min-w-0">
              <ChatFileChangeList
                files={latestFiles}
                projectId={projectId}
                commitRange={latestCommitRange ?? null}
                unsavedReason={latestUnsavedReason ?? null}
                messageId={latestFilesMessageId ?? null}
                messageTimestamp={latestFilesMessageTimestamp ?? null}
                madeSite={madeSite}
              />
              {finalSummaryMessage?.saveFooter ? <SaveReportDetails message={finalSummaryMessage} /> : null}
            </div>
          </div>
        ) : isCompleted && activity.stopped && activity.savingSince !== undefined ? (
          <StoppedTurnSaving since={activity.savingSince} />
        ) : null}
        {shownReplyNotes.length > 0 ? (
          // What the turn's runtime says about the turn itself, such as
          // changes that stayed on the computer: plain words under the reply.
          <div className="relative min-w-0 space-y-1 pt-1" data-testid="turn-reply-notes">
            {shownReplyNotes.map((note) => (
              <Text
                key={note.id}
                as="p"
                variant="caption"
                tone="secondary"
                className="whitespace-pre-wrap break-words"
                data-testid="turn-reply-note"
              >
                {note.content.trim()}
              </Text>
            ))}
          </div>
        ) : null}
        {isCompleted && choice && finalSummaryMessage ? (
          <div className="relative pb-1 pt-2">
            {renderThreadPreviewNotch()}
            <ChoiceQuestionCard reply={finalSummaryMessage} question={choice.question} />
          </div>
        ) : null}
        {/* The end cap marks a settled turn. Keyed to isRunning it came and
            went with every command (isRunning follows the newest update),
            moving the whole rail by its height mid-turn. */}
        {!isRunning && !isThreadUnresolved && showThreadPreviewSpine ? (
          <div className="relative h-4" data-testid="agent-thread-spine-end">
            <ThreadSpine
              tone={spineTone}
              className={`pointer-events-none absolute top-0 h-full ${threadSpineJunctionOffsetClass}`}
              segments={[{ topPx: THREAD_SPINE_END_SEGMENT_TOP_PX, heightPx: THREAD_SPINE_END_SEGMENT_HEIGHT_PX }]}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
  return <>{sharedHeading ? null : threadSpeaker}{preview}</>;
}
