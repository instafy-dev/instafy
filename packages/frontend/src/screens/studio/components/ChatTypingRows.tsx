import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { CompressLines } from "iconoir-react";
import { AI_TILE_SHAPE_CLASS } from "../../../components/OctoCoin";
import { textVariants } from "../../../styles/typography";
import { useChatTextSize } from "../../../theme/ThemeProvider";
import { aiFaceKey, resolveAiFace, stackAiFaces, type AiFaceIdentity } from "../../../utils/aiFace";
import { ChatActivityBubble } from "./ChatActivityBubble";
import { ChatBubbleRow } from "./ChatBubbleRow";
import { ChatMessageAvatar } from "./ChatMessageAvatar";
import { AssistantSpeakerIdentityLabel } from "./AssistantSpeakerIdentityPill";
import type {
  AssistantAgentIdentity,
  AssistantAvatarRenderOptions,
  AssistantTypingAgent,
} from "./chatAssistantIdentity";
import type { TypingIndicatorPhase, TypingIndicatorState } from "./typingIndicatorState";
import { THINKING_LINE } from "./turnActivity";
import { useSteadyActivityLabel } from "./useSteadyActivityLabel";

type AssistantTypingStatusSnapshot = {
  phase: TypingIndicatorPhase | null;
  label: string;
  ariaLabel: string;
  expanded: boolean;
  clickable: boolean;
  wraps: boolean;
  indicator: ReactNode;
};

const ASSISTANT_STATUS_LINGER_MS = 12_000;

/** How many faces the multi-agent stack draws; the label counts every lane. */
const TYPING_STACK_FACES = 2;

function typingAgentFaceIdentity(agent: AssistantTypingAgent): AiFaceIdentity {
  return { handle: agent.handle, avatarSeed: agent.avatarSeed, agentId: agent.id };
}

// Only Octo's face moves (docs/Brand.md, "Octo's hatchlings"), so only Octo
// has the phone-only thinking face; Octo wearing a picture of its own has none.
function usesCanonicalOctoAvatar({
  handle,
  avatarSeed,
}: {
  handle: string;
  avatarSeed: string;
}): boolean {
  return resolveAiFace({ handle, avatarSeed }).kind === "octo";
}

function AssistantTypingStatusLine({
  snapshot,
  lineClassName,
  namedAgentCount,
  progressNote,
  hidden = false,
  onToggleThinkingLabel,
}: {
  snapshot: AssistantTypingStatusSnapshot;
  lineClassName: string;
  namedAgentCount: number;
  progressNote?: string;
  hidden?: boolean;
  onToggleThinkingLabel: () => void;
}) {
  const isFinalizing = snapshot.phase === "finalizing";
  // Keep the same steady label as the turn's own line when it takes over.
  // The runtime-busy notice (the one label that wraps) asks the person to
  // act, so it never waits behind the label before it.
  const label = useSteadyActivityLabel(snapshot.label, !hidden, snapshot.wraps);
  // A screen reader hears the label on screen: the words that came with it,
  // not those of a newer label the row still holds back.
  const ariaLabels = useRef(new Map<string, string>());
  ariaLabels.current.set(snapshot.label, snapshot.ariaLabel);
  for (const key of [...ariaLabels.current.keys()]) {
    if (key !== label && key !== snapshot.label) ariaLabels.current.delete(key);
  }
  const ariaLabel = ariaLabels.current.get(label) ?? snapshot.ariaLabel;
  const working = !hidden && namedAgentCount <= 1 && label === THINKING_LINE && snapshot.label === label &&
    (snapshot.phase === "thinking" || snapshot.phase === "typing" || snapshot.phase === "finalizing");
  const note = working ? progressNote : undefined;
  // Only shorten the plain count when every working agent is already named.
  // Keep the full label for mixed states, extra turns and waiting details.
  const sharedWork = namedAgentCount > 1 && label === `${namedAgentCount} working`;
  // One line in a fixed box, whatever the label: a multi-agent count or a
  // fallback that wrapped at phone width changed the row's height each time
  // the runs changed. Only the runtime-busy notice, a sentence to read, wraps.
  const labelClassName = snapshot.wraps
    ? ""
    : snapshot.clickable && snapshot.expanded
      ? "overflow-x-auto whitespace-nowrap"
      : "truncate";

  return (
    <div
      data-testid="assistant-typing-indicator"
      className={[
        "flex w-fit max-w-full min-w-0 items-center gap-2 px-1",
        lineClassName,
        isFinalizing
          ? "text-primary-700 dark:text-primary-200"
          : "text-slate-500 dark:text-slate-400",
        snapshot.clickable && !hidden && !note ? "cursor-pointer" : "",
        hidden ? "invisible pointer-events-none" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-live={hidden ? undefined : "polite"}
      aria-hidden={hidden ? "true" : undefined}
      onClick={() => {
        if (snapshot.clickable && !hidden && !note) {
          onToggleThinkingLabel();
        }
      }}
    >
      {!hidden ? <span className="sr-only">{note ?? ariaLabel}</span> : null}
      {!hidden ? snapshot.indicator : null}
      <span
        className={[
          "min-w-0 max-w-full",
          snapshot.phase !== "waiting" && !hidden ? "instafy-status-sweep" : "",
          working ? "chat-working-line" : "text-xs",
          note ? "[overflow-wrap:anywhere]" : labelClassName,
        ].join(" ")}
        data-testid={note ? "assistant-progress-note" : undefined}
        data-sweep-text={note ?? label}
        data-named-status={sharedWork ? "working" : undefined}
        title={snapshot.wraps || note ? undefined : label}
        aria-hidden="true"
      >
        {sharedWork ? <><span className="chat-typing-count">{namedAgentCount} </span>working</> : note ?? label}
      </span>
    </div>
  );
}

export function ChatTypingRows({
  identityLayout = "participants",
  peerTypingLabel,
  sendingMessage = false,
  composerPadding,
  keepStatusWhileSending = false,
  isAssistantTyping,
  isAssistantTypingCoveredByJobThreadPreview,
  typingAgents,
  hasMultipleTypingAgents,
  typingAgentHandle,
  typingAgentAvatarSeed,
  typingAgentId,
  typingIndicatorState,
  typingStatusLabel,
  typingStatusAriaLabel,
  suppressAssistantStatus,
  isThinkingLabelExpanded,
  onToggleThinkingLabel,
  latestDisplayedMessageId,
  latestDisplayedMessageEndsActiveTurn = false,
  typingStatusWraps = false,
  typingStatusNote = null,
  progressNote,
  renderAssistantAvatar,
}: {
  identityLayout?: "solo" | "participants";
  peerTypingLabel: string | null;
  sendingMessage?: boolean;
  composerPadding?: string;
  /** The status is of a turn that waits, not of the message on its way, so both show. */
  keepStatusWhileSending?: boolean;
  isAssistantTyping: boolean;
  isAssistantTypingCoveredByJobThreadPreview: boolean;
  typingAgents: AssistantTypingAgent[];
  hasMultipleTypingAgents: boolean;
  typingAgentHandle: string;
  typingAgentAvatarSeed: string;
  /** The single typing agent's id, as its run is stamped. */
  typingAgentId?: string;
  typingIndicatorState: TypingIndicatorState | null;
  typingStatusLabel: string;
  typingStatusAriaLabel: string;
  suppressAssistantStatus?: boolean;
  isThinkingLabelExpanded: boolean;
  onToggleThinkingLabel: () => void;
  latestDisplayedMessageId: string | null;
  /** The newest row is already the reply of a run this row speaks for. */
  latestDisplayedMessageEndsActiveTurn?: boolean;
  /** The label is the runtime-busy notice, which wraps instead of truncating. */
  typingStatusWraps?: boolean;
  /**
   * Under the label while the row shows: what the person can do for the turn
   * it waits on, such as a turn engine's note on a turn that waits for their
   * computer (docs/Local-Engine-Turns.md 11.14).
   */
  typingStatusNote?: ReactNode;
  /** Optional plain-language progress for the active reply, replacing only Thinking. */
  progressNote?: string;
  renderAssistantAvatar: (
    metadata?: Record<string, unknown> | null,
    messageAgentIdentity?: AssistantAgentIdentity | null,
    options?: AssistantAvatarRenderOptions,
  ) => JSX.Element;
}) {
  // The newest row already says what the turn is doing (its own line, or a
  // routed card's "Thinking…"): it holds the place, so this
  // row shows nothing, not even the spacer below, which would be a second
  // face with no words under that row.
  const coveredByNewestRow = isAssistantTyping && isAssistantTypingCoveredByJobThreadPreview;
  const canShowStatus = !coveredByNewestRow && !suppressAssistantStatus;
  // Reserve one line of reply text plus the message shell's py-1.
  const large = useChatTextSize() === "16";
  const lineClassName = [
    large ? textVariants.bodyLg : textVariants.body,
    "min-h-[calc(1lh+0.5rem)]",
    // The avatar gutter also sets a minimum in wide participant chats.
    !large && identityLayout === "participants" ? "@min-[640px]/chat-transcript:min-h-8" : "",
  ].join(" ");

  // That row speaks for a turn, never for a message on its way.
  const showSending = sendingMessage && !suppressAssistantStatus;
  // Clearing a draft can paint before its message is appended. Let
  // Sending… occupy the released space until the transcript advances.
  const sendingRow = useRef<HTMLDivElement>(null);
  const draft = useRef({ tail: latestDisplayedMessageId, padding: 0 });
  useLayoutEffect(() => {
    const row = sendingRow.current;
    const padding = Number.parseFloat(composerPadding ?? "") || 0;
    if (!row) {
      draft.current = { tail: latestDisplayedMessageId, padding };
      return;
    }
    const released = draft.current.padding - padding;
    // The column already supplies space-y-2.5 above the status.
    row.style.height = latestDisplayedMessageId && draft.current.tail === latestDisplayedMessageId && released > 0
      ? `calc(${released}px - 0.625rem)` : "";
  }, [composerPadding, latestDisplayedMessageId, showSending]);

  const showAssistantStatus = canShowStatus && isAssistantTyping && (!sendingMessage || keepStatusWhileSending);
  const usesCanonicalOcto = usesCanonicalOctoAvatar({
    handle: typingAgentHandle,
    avatarSeed: typingAgentAvatarSeed,
  });
  const showSoloOctoStatus = identityLayout === "solo" && !hasMultipleTypingAgents && usesCanonicalOcto;
  const compactThinkingOcto = hasMultipleTypingAgents
    ? typingAgents.find((agent) => agent.isThinking && usesCanonicalOctoAvatar(agent)) ?? null
    : usesCanonicalOcto && typingIndicatorState?.phase === "thinking"
      ? { handle: typingAgentHandle, avatarSeed: typingAgentAvatarSeed }
      : null;
  // Strings rather than the object keep the status snapshot memo stable.
  const compactThinkingOctoHandle = compactThinkingOcto?.handle ?? null;
  const compactThinkingOctoAvatarSeed = compactThinkingOcto?.avatarSeed ?? null;
  const assistantStatusSnapshot = useMemo<AssistantTypingStatusSnapshot>(
    () => ({
      phase: typingIndicatorState?.phase ?? null,
      label: typingStatusLabel,
      ariaLabel: typingStatusAriaLabel,
      expanded: isThinkingLabelExpanded,
      // Only the run's own words (a run held for an approval) can run long enough to expand.
      clickable: Boolean(
        typingIndicatorState?.label && !hasMultipleTypingAgents && typingStatusLabel === typingIndicatorState.label,
      ),
      wraps: typingStatusWraps,
      indicator:
        !hasMultipleTypingAgents && typingIndicatorState?.phase === "compacting" ? (
          <CompressLines
            className="h-3.5 w-3.5 flex-shrink-0 text-slate-500 dark:text-slate-300"
            aria-hidden="true"
          />
        ) : showSoloOctoStatus || compactThinkingOctoHandle !== null ? (
          // Solo Octo stays beside its status in one row. Participant panes use
          // their named header; standalone compact rows retain this same coin.
          <span className="chat-typing-status-face chat-speaker-inline-avatar chat-speaker-inline-avatar--narrow flex-shrink-0">
            <ChatMessageAvatar
              kind="assistant"
              agent={{
                handle: showSoloOctoStatus ? typingAgentHandle : compactThinkingOctoHandle!,
                avatarSeed: showSoloOctoStatus ? typingAgentAvatarSeed : compactThinkingOctoAvatarSeed,
                ...(showSoloOctoStatus && typingAgentId ? { id: typingAgentId } : {}),
              }}
              motion={showSoloOctoStatus && typingIndicatorState?.phase !== "thinking" ? "idle" : "thinking"}
              scrollReactive
              size="xs"
              testId="assistant-thinking-octo-compact"
            />
          </span>
        ) : null,
    }),
    [
      compactThinkingOctoAvatarSeed,
      compactThinkingOctoHandle,
      hasMultipleTypingAgents,
      isThinkingLabelExpanded,
      showSoloOctoStatus,
      typingAgentAvatarSeed,
      typingAgentHandle,
      typingAgentId,
      typingIndicatorState?.label,
      typingIndicatorState?.phase,
      typingStatusAriaLabel,
      typingStatusLabel,
      typingStatusWraps,
    ],
  );
  const [lingeringAssistantStatus, setLingeringAssistantStatus] =
    useState<AssistantTypingStatusSnapshot | null>(null);
  const latestDisplayedMessageIdRef = useRef(latestDisplayedMessageId);
  // The latest message when the status row appeared. The hidden spacer that
  // outlives the status exists to hold the place of a reply that has not
  // landed yet; when the reply landed while the status was up, the spacer
  // is a second octo avatar under a finished answer, for up to twelve
  // seconds.
  const statusAnchorMessageIdRef = useRef<string | null>(null);
  // Whether that anchor was already the reply of a run the status spoke for:
  // then no reply is on its way and the spacer has no place to hold.
  const statusAnchorEndsTurnRef = useRef(false);
  const wasShowingAssistantStatusRef = useRef(false);

  useEffect(() => {
    if (showAssistantStatus) {
      if (!wasShowingAssistantStatusRef.current) {
        wasShowingAssistantStatusRef.current = true;
        statusAnchorMessageIdRef.current = latestDisplayedMessageId ?? null;
        statusAnchorEndsTurnRef.current = false;
      }
      if (
        latestDisplayedMessageEndsActiveTurn &&
        (latestDisplayedMessageId ?? null) === statusAnchorMessageIdRef.current
      ) {
        statusAnchorEndsTurnRef.current = true;
      }
      setLingeringAssistantStatus(assistantStatusSnapshot);
      return;
    }
    wasShowingAssistantStatusRef.current = false;

    if (!lingeringAssistantStatus) {
      return;
    }
    if (
      (latestDisplayedMessageId ?? null) !== statusAnchorMessageIdRef.current ||
      statusAnchorEndsTurnRef.current ||
      coveredByNewestRow
    ) {
      setLingeringAssistantStatus(null);
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setLingeringAssistantStatus(null);
    }, ASSISTANT_STATUS_LINGER_MS);

    return () => window.clearTimeout(timeoutId);
  }, [
    assistantStatusSnapshot,
    coveredByNewestRow,
    latestDisplayedMessageEndsActiveTurn,
    latestDisplayedMessageId,
    lingeringAssistantStatus,
    showAssistantStatus,
  ]);

  useLayoutEffect(() => {
    if (latestDisplayedMessageIdRef.current === latestDisplayedMessageId) {
      return;
    }
    latestDisplayedMessageIdRef.current = latestDisplayedMessageId;
    setLingeringAssistantStatus(null);
  }, [latestDisplayedMessageId]);

  useLayoutEffect(() => {
    if (!suppressAssistantStatus) {
      return;
    }
    setLingeringAssistantStatus(null);
  }, [suppressAssistantStatus]);

  // A suppressed spacer would still count when the parent pins the first reply.
  const assistantStatusToRender = showAssistantStatus
    ? assistantStatusSnapshot
    : canShowStatus ? lingeringAssistantStatus : null;
  const assistantAvatarMotion =
    showAssistantStatus && assistantStatusToRender?.phase === "thinking" ? "thinking" : "idle";
  // Two lanes that wear the same face (one persona in two plans) draw it
  // once; the label's count still names every lane.
  const stackedTypingAgents = hasMultipleTypingAgents
    ? stackAiFaces(typingAgents, typingAgentFaceIdentity, TYPING_STACK_FACES).shown
    : [];

  return (
    <>
      {peerTypingLabel ? (
        <ChatBubbleRow
          align="left"
          speakerMarker={{ kind: "boundary" }}
          avatar={(
            <div className="self-center">
              <ChatMessageAvatar kind="human" />
            </div>
          )}
        >
          <ChatActivityBubble
            testId="human-typing-indicator"
            label={peerTypingLabel}
            surfaceTone="default"
            width="peer"
            density="comfortable"
            dotSize="md"
            contentGapClassName="gap-2"
            className="text-slate-500 dark:text-slate-400"
          />
        </ChatBubbleRow>
      ) : null}
      {assistantStatusToRender && (showAssistantStatus || !showSending) ? (
        <ChatBubbleRow
          align="left"
          collapseAvatarOnNarrow
          narrowSpeakerIdentity={showSoloOctoStatus ? null : (
            <div className="chat-typing-speaker-header flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">
              {(hasMultipleTypingAgents ? typingAgents : [{
                handle: typingAgentHandle,
                avatarSeed: typingAgentAvatarSeed,
                id: typingAgentId,
                isThinking: assistantAvatarMotion === "thinking",
              }]).map((agent, index) => (
                <AssistantSpeakerIdentityLabel
                  key={`${agent.id ?? agent.handle}-${index}`}
                  handle={agent.handle}
                  agentIdentity={{ handle: agent.handle, avatarSeed: agent.avatarSeed, ...(agent.id ? { id: agent.id } : {}) }}
                  motion={showAssistantStatus && agent.isThinking ? "thinking" : "idle"}
                />
              ))}
            </div>
          )}
          speakerMarker={
            hasMultipleTypingAgents
              ? { kind: "boundary" }
              : {
                  kind: "assistant",
                  handle: typingAgentHandle,
                  avatarSeed: typingAgentAvatarSeed || typingAgentHandle,
                  ...(typingAgentId ? { agentId: typingAgentId } : {}),
                }
          }
          avatar={showSoloOctoStatus ? null : (
            <div className="self-center">
              {hasMultipleTypingAgents ? (
                // The next face covers a quarter of the one before, as in the
                // roster: half of a one-ink face is a fragment no one reads.
                <span aria-hidden="true" className="flex h-8 shrink-0 -space-x-2">
                  {stackedTypingAgents.map((agent) => (
                    <span
                      key={`typing-agent-${agent.key ?? aiFaceKey(typingAgentFaceIdentity(agent))}`}
                      data-testid="assistant-typing-stack-face"
                      // The same separator the conversation roster paints on
                      // each face: a thin ring in the chat surface's own
                      // background keeps the overlapping tiles apart and
                      // follows their corners.
                      className={`shrink-0 ${AI_TILE_SHAPE_CLASS} *:ring-1 *:ring-white dark:*:ring-[var(--color-studio-dark-panel)]`}
                    >
                      <ChatMessageAvatar
                        kind="assistant"
                        agent={{ handle: agent.handle, avatarSeed: agent.avatarSeed, id: agent.id }}
                        motion={showAssistantStatus && agent.isThinking ? "thinking" : "idle"}
                        scrollReactive
                      />
                    </span>
                  ))}
                </span>
              ) : (
                renderAssistantAvatar(
                  null,
                  {
                    handle: typingAgentHandle,
                    avatarSeed: typingAgentAvatarSeed,
                    ...(typingAgentId ? { id: typingAgentId } : {}),
                  },
                  { motion: assistantAvatarMotion, scrollReactive: true },
                )
              )}
            </div>
          )}
        >
          <AssistantTypingStatusLine
            snapshot={assistantStatusToRender}
            progressNote={progressNote}
            lineClassName={lineClassName}
            namedAgentCount={hasMultipleTypingAgents ? typingAgents.length : 0}
            hidden={!showAssistantStatus}
            onToggleThinkingLabel={onToggleThinkingLabel}
          />
          {showAssistantStatus && typingStatusNote ? (
            <div className="min-w-0 px-1 pb-1" data-testid="assistant-typing-note">
              {typingStatusNote}
            </div>
          ) : null}
        </ChatBubbleRow>
      ) : null}
      {showSending ? (
        <div ref={sendingRow} role="status" data-testid="chat-message-sending" className={`flex flex-col justify-end px-1 text-slate-500 dark:text-slate-400 ${lineClassName}`}>
          <span className="flex min-h-[inherit] items-center text-xs">Sending…</span>
        </div>
      ) : null}
    </>
  );
}
