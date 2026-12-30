import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Check, NavArrowDown, NavArrowRight } from "iconoir-react";
import { Button } from "../../../components/Button";
import {
  hasFailedRunMetadata,
  messageAgentHandle,
  nextSignInForViewer,
  readControllerStampedTurnEngine,
  RUN_FAILURE_NO_CREDITS_TEXT,
  runFailureRecovery,
  runFailureSentenceForViewer,
  runtimeEntryOfTurn,
  signInAgainForViewer,
  type RunFailurePresentation,
  type TurnEngineTurnOwner,
} from "../../../conversations/runFailurePresentation";
import {
  readAiSignInStamp,
  replySignInLine,
  turnEngineReplySignIn,
  useViewerSignIns,
  viewerConnection,
  viewerSignInsScopeFor,
} from "../../../conversations/aiSignIns";
import { useOptionalRuntimeState } from "../../../runtime/RuntimeStateProvider";
import type { ControllerAgentProfile, ControllerCredentialListItem } from "../../../sdk/instafy";
import type { CredentialTestResult } from "../../../services/runtimeController/credentials";
import { resolveCredentialLabel } from "../../../utils/credentialFormatting";
import { isRefusedCredentialTest } from "./proxyError";
import type { ChatMessage } from "../types";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";
import { failedTurnBackup } from "../../../workspace/unsavedWorkSignals";
import { TurnActivityLine } from "./TurnActivityLine";
import type { ScheduledRunFailureAutoRetry } from "./useRunFailureAutoRetry";

// Keep the workspace versioning providers out of ordinary chat rows.
const FailedTurnRecovery = lazy(() => import("./FailedTurnRecovery").then(
  ({ FailedTurnRecovery }) => ({ default: FailedTurnRecovery }),
));

export type RunFailureRetryContextValue = {
  /** Message id of the failure whose resend is currently in flight, if any. */
  pendingRetryKey: string | null;
  requestRetry: (failureMessage: ChatMessage) => void | Promise<void>;
  /** A retry needs an unambiguous original prompt for just the failed agent. */
  canRetryPrompt?: (failureMessage: ChatMessage) => boolean;
  onStartNewMessage?: (agentHandle: string | null, originalText?: string) => void;
  retryInputOf?: (failureMessage: ChatMessage) => { guidance: string; draft?: string } | null;
  /**
   * Message id of the failure that is currently being re-dispatched
   * automatically, if any. When it matches a failure card, that card shows the
   * calm "trying again automatically" state instead of the manual controls.
   */
  autoRetryingKey: string | null;
  /**
   * The countdown before a failure is sent again automatically. The matching
   * card shows the remaining time and a Cancel control instead of "Try again".
   */
  scheduledAutoRetry?: ScheduledRunFailureAutoRetry | null;
  /** Stops the countdown for that failure and leaves the manual "Try again". */
  cancelAutoRetry?: (failureMessageId: string) => void;
  /**
   * True once the failure's prompt has been sent again, or queued to go out
   * once the agent is free (by its card or automatically). Such a card shows
   * "Retried" instead of "Try again", so the same prompt cannot be sent twice
   * from it.
   */
  isRetrySuperseded?: (failureMessage: ChatMessage) => boolean;
  /**
   * True once a press of Try again found that the failure's prompt cannot be
   * sent again from its card (a hand-back the controller refused). Such a
   * card offers neither "Try again" nor "Retried": nothing was sent.
   */
  isRetryWithdrawn?: (failureMessage: ChatMessage) => boolean;
  /**
   * Opens the AI connect/settings surface. Rendered as a "Connect AI" action on
   * failures whose cause is a missing credential (kind === "needs_ai").
   */
  onConnectAi?: () => void;
  /** Check only the sign-in that ran the turn. Replacement always needs the owner's approval. */
  signInRecovery?: {
    scope: string;
    test: (id: string) => Promise<CredentialTestResult>;
    replace: (target: { id: string; label: string }, step: "codex") => void;
  };
  /** The current viewer's profiles. Opening one edits nothing until they save. */
  loginEditor?: {
    agentsById: ReadonlyMap<string, Pick<ControllerAgentProfile, "handle" | "provider" | "credentialId">>;
    open: (handle: string, agentId: string) => void;
  };
  /**
   * Whose turn a message belongs to (its failure, or its reply), as far as the
   * chat can tell; null when it cannot. A failed turn-engine turn's card words
   * it for that person or for everyone else, its reply's line says whose own
   * engine ran it (docs/Local-Engine-Turns.md 5.5-5.7), and only that person
   * reads which of their sign-ins ran a turn (11.20).
   */
  turnEngineOwnerOf?: (message: Pick<ChatMessage, "id" | "timestamp" | "metadata" | "promptId">) => TurnEngineTurnOwner | null;
};

const RunFailureRetryContext = createContext<RunFailureRetryContextValue | null>(null);
// The transcript needs ownership for Undo. Changing a retry callback or a
// countdown should update its card without rebuilding every message.
const TurnEngineOwnerContext = createContext<RunFailureRetryContextValue["turnEngineOwnerOf"]>(undefined);

export function useTurnEngineOwnerOf() {
  return useContext(TurnEngineOwnerContext);
}

// Never infer a profile from a handle, or send a backup failure to an
// unrelated primary provider's editor.
function failedAgentLoginEditor(
  editor: RunFailureRetryContextValue["loginEditor"],
  message: ChatMessage,
  engineId: string,
) {
  const failed = extractAgentIdentityFromMetadata(message.metadata);
  if (!editor || !failed?.id) return null;
  const { id } = failed;
  const current = editor.agentsById.get(id);
  if (!current || current.handle !== failed.handle || current.credentialId || current.provider !== engineId) return null;
  return () => editor.open(current.handle, id);
}

export function RunFailureRetryProvider({
  value,
  children,
}: {
  value: RunFailureRetryContextValue | null;
  children: ReactNode;
}) {
  return (
    <RunFailureRetryContext.Provider value={value}>
      <TurnEngineOwnerContext.Provider value={value?.turnEngineOwnerOf}>{children}</TurnEngineOwnerContext.Provider>
    </RunFailureRetryContext.Provider>
  );
}

export function useRunFailureRetry(): RunFailureRetryContextValue | null {
  return useContext(RunFailureRetryContext);
}

/** A successful reply can carry a failed save's separate technical report. */
export function SaveReportDetails({ message }: { message: ChatMessage }) {
  const retry = useRunFailureRetry();
  if (!message.saveFooter || !retry?.turnEngineOwnerOf?.(message)?.isViewer) return null;
  return (
    <details className="mt-1 text-xs text-slate-600 dark:text-slate-300" data-testid="chat-save-details">
      <summary className="cursor-pointer py-1">Original save details</summary>
      <p className="select-text [overflow-wrap:anywhere]">{message.saveFooter}</p>
    </details>
  );
}

/** The run's AI access ("managed" or "byoc") its final message names. */
function readAiAccessMode(message: ChatMessage): string {
  const metadata = message.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return "";
  }
  const mode = (metadata as Record<string, unknown>)["aiAccessMode"];
  return typeof mode === "string" ? mode.trim().toLowerCase() : "";
}

// A failed refresh is historical. Check it on demand before asking the
// sender to sign in, and ignore results after leaving this turn or account.
function useSignInCheck(
  messageId: string,
  connection: ControllerCredentialListItem | null,
  recovery: RunFailureRetryContextValue["signInRecovery"],
) {
  const [result, setResult] = useState<"checking" | "verified" | "failed" | null>(null);
  const pending = useRef<Promise<CredentialTestResult | null> | null>(null);
  useLayoutEffect(() => {
    setResult(null);
    return () => { pending.current = null; };
  }, [messageId, connection?.id, recovery?.scope]);

  if (!connection || !recovery) return null;
  const check = async () => {
    if (pending.current) return;
    setResult("checking");
    const request = recovery.test(connection.id).catch(() => null);
    pending.current = request;
    const probe = await request;
    if (pending.current !== request) return;
    pending.current = null;
    if (probe?.success && probe.ok) {
      setResult("verified");
    } else if (isRefusedCredentialTest((probe?.success ? probe.output : probe?.error) ?? "")) {
      setResult(null);
      recovery.replace({ id: connection.id, label: resolveCredentialLabel(connection) }, "codex");
    } else {
      setResult("failed");
    }
  };
  return { check, result };
}

/** The sign-in a reply's stamp names, for a reply that is no failure; null for none. */
function replySignInStamp(metadata: unknown) {
  return hasFailedRunMetadata(metadata) ? null : readAiSignInStamp(metadata)?.signIn ?? null;
}

/**
 * The plain-text line under a reply's header, or null. A turn-engine turn's
 * says whose own engine ran it ("Ran on Sam's own Claude Code, on their
 * computer"), and only the controller's own stamp on the message shows it: an
 * `aiAccessMode` a member records never does (docs/Local-Engine-Turns.md
 * 5.7). Any other reply shows a line only to the turn's own person, once they
 * have more than one sign-in: which of their connections ran it ("Ran on
 * Work", "Ran on Personal, a backup"), from the controller's `aiSignIn` stamp
 * (11.20); a turn engine's line says so of a backup too. A failed turn has no
 * reply: its failure sentence names the engine itself.
 */
export function useTurnEngineSpeakerLine(
  message: Pick<ChatMessage, "id" | "timestamp" | "metadata"> | null,
): string | null {
  // Retry controls can change with every draft render. The speaker line
  // needs only the owner, alongside its own engine and sign-in subscriptions.
  const turnEngineOwnerOf = useTurnEngineOwnerOf();
  const metadata = message && !hasFailedRunMetadata(message.metadata) ? message.metadata : null;
  const stamped = metadata ? readControllerStampedTurnEngine(metadata) : null;
  const presentation = stamped?.presentation ?? null;
  const stampedSignIn = replySignInStamp(metadata);
  // Whose turn it was, asked only of a reply with a line to word: finding it
  // reads the whole chat.
  const owner =
    message && (presentation || stampedSignIn) ? turnEngineOwnerOf?.(message) ?? null : null;
  // Which of the viewer's own sign-ins ran it: read only for a reply whose
  // stamp names one, and never for a turn the chat knows to be someone else's.
  const signInStamp = owner?.isViewer === false ? null : stampedSignIn;
  const signIns = useViewerSignIns(viewerSignInsScopeFor([signInStamp], { count: true }));
  // The engine's line may name what it loads for the viewer, such as their
  // own sign-ins: it reads again when the engine says that changed.
  const subscribe = useCallback(
    (onChange: () => void) => presentation?.subscribe?.(onChange) ?? (() => {}),
    [presentation],
  );
  const readLine = () => {
    if (!metadata) {
      return null;
    }
    if (presentation) {
      return presentation.describeSpeaker(
        owner,
        metadata as Record<string, unknown>,
        signIns ? turnEngineReplySignIn(metadata, owner, signIns) : null,
      );
    }
    return signIns ? replySignInLine(metadata, owner, signIns) : null;
  };
  return useSyncExternalStore(subscribe, readLine, readLine);
}

/**
 * Renders a failed turn's card again once the turn engine says its sentence
 * may read differently: it can name what the engine loads for the turn's own
 * person, such as which of their logins ran it. `readSentence` is null for
 * anyone else, who reads no such words, so nothing is loaded for them.
 */
function useTurnEngineFailureUpdates(metadata: unknown, readSentence: (() => string) | null): void {
  const engine = readSentence ? readControllerStampedTurnEngine(metadata)?.presentation ?? null : null;
  const subscribe = useCallback((onChange: () => void) => engine?.subscribe?.(onChange) ?? (() => {}), [engine]);
  const read = () => (engine && readSentence ? readSentence() : null);
  useSyncExternalStore(subscribe, read, read);
}

/**
 * Whether a reply shows the line under its header that names the sign-in it
 * ran on (11.20), for rows that lay out by it: a reply that is no turn
 * engine's, whose stamp names one of the viewer's own sign-ins while they
 * have more than one. It reads the viewer's sign-ins only while one of
 * `messages` names a sign-in.
 */
export function useReplySignInLineGate(
  messages: readonly Pick<ChatMessage, "metadata">[],
): (metadata: unknown) => boolean {
  const stamps = useMemo(() => messages.map((message) => replySignInStamp(message.metadata)), [messages]);
  const signIns = useViewerSignIns(viewerSignInsScopeFor(stamps, { count: true }));
  return useCallback(
    (metadata: unknown) =>
      signIns !== null &&
      !hasFailedRunMetadata(metadata) &&
      readControllerStampedTurnEngine(metadata) === null &&
      replySignInLine(metadata, null, signIns) !== null,
    [signIns],
  );
}

/** Where focus goes once a pressed control leaves the card's actions row. */
type FocusHandOff = { to: "details"; sawPending: boolean } | { to: "retry" };

function secondsUntil(dueAt: number, now: number): number {
  return Math.max(0, Math.ceil((dueAt - now) / 1000));
}

// How often, at most, the spoken countdown changes.
const ANNOUNCEMENT_STEP_SECONDS = 10;

/**
 * The remaining wait as screen readers hear it: the exact starting wait, then
 * whole steps of {@link ANNOUNCEMENT_STEP_SECONDS} ("20", then "10"), so the
 * polite region speaks a few times rather than every second, and someone who
 * reaches the card later does not hear the starting wait.
 */
function announcedSecondsUntil(startSeconds: number, remainingSeconds: number): number {
  const step = Math.ceil(remainingSeconds / ANNOUNCEMENT_STEP_SECONDS) * ANNOUNCEMENT_STEP_SECONDS;
  return Math.min(startSeconds, Math.max(ANNOUNCEMENT_STEP_SECONDS, step));
}

/** The current time, ticking every half second while a countdown shows. */
function useCountdownNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function AutoRetryAnnouncementText({ dueAt }: { dueAt: number }) {
  const now = useCountdownNow();
  const [startSeconds] = useState(() => Math.max(1, secondsUntil(dueAt, Date.now())));
  const seconds = announcedSecondsUntil(startSeconds, secondsUntil(dueAt, now));
  return <>{`Trying again automatically in ${seconds} seconds.`}</>;
}

/**
 * The polite status region a failure card keeps mounted, empty until an
 * automatic retry counts down: a region that appears already filled is not
 * announced by many screen readers. Nothing here takes focus.
 */
function AutoRetryAnnouncement({ dueAt }: { dueAt: number | null }) {
  return (
    <span role="status" className="sr-only" data-testid="run-failure-auto-retry-status">
      {dueAt !== null ? <AutoRetryAnnouncementText key={dueAt} dueAt={dueAt} /> : null}
    </span>
  );
}

/** "Trying again in 20 s" for a pending automatic retry, for sighted readers. */
function AutoRetryCountdown({ dueAt }: { dueAt: number }) {
  const now = useCountdownNow();
  return (
    <span
      aria-hidden="true"
      data-testid="run-failure-auto-retry-countdown"
      className="inline-flex items-center text-xs text-slate-500 dark:text-slate-400"
    >
      <span data-testid="run-failure-auto-retry-countdown-text">
        Trying again in {secondsUntil(dueAt, now)} s
      </span>
    </span>
  );
}

const NO_DETAILS = () => {};

// The failed turn whose block held focus when the chat folded it into the
// turn that replaced it (automaticRetryFold). That turn mounts in the same
// commit and takes focus (takeFoldedRetryFocus), so a keyboard or screen
// reader user resting on the block never lands on the page. The note lasts
// only for that commit.
let foldedRetryFocusFrom: string | null = null;

/**
 * True, once, when the block of one of these failures held focus as the chat
 * folded it away: the turn that replaced it takes focus.
 */
export function takeFoldedRetryFocus(failureIds: readonly (string | null)[]): boolean {
  const from = foldedRetryFocusFrom;
  if (from === null || !failureIds.includes(from)) {
    return false;
  }
  foldedRetryFocusFrom = null;
  return true;
}

/** The words of the one line a turn shows while Instafy tries it again by itself. */
export const AUTO_RETRY_LINE_TEXT = "Trying again…";

/**
 * True while Instafy tries this failed turn again by itself: a countdown runs
 * for it, its resend is going out, or its resend went out and the retry has
 * not shown anything yet (`autoRetryPending`, from the transcript). The turn
 * then shows one quiet line instead of its failure.
 */
export function useRunFailureAutoRetryActive(
  message: Pick<ChatMessage, "id"> | null,
  autoRetryPending = false,
): boolean {
  const retryContext = useRunFailureRetry();
  if (!message) {
    return false;
  }
  return (
    autoRetryPending ||
    retryContext?.autoRetryingKey === message.id ||
    retryContext?.scheduledAutoRetry?.key === message.id
  );
}

/**
 * Friendly body for a failed-run assistant message: one plain sentence (with
 * one more line under it when its message used no credits), a
 * quiet actions row ("Try again" + "Details"), and the raw technical text
 * collapsed behind the Details toggle. The stored message keeps the raw text.
 * A failed turn has this one Details: it also lists the turn's steps.
 */
/** The same sentence, whatever its spacing: Details never repeats the block's own words. */
function sameSentence(a: string, b: string): boolean {
  const words = (text: string) => text.replace(/\s+/gu, " ").trim();
  return words(a) === words(b);
}

export function RunFailureMessageBody({
  message,
  presentation,
  steps = null,
  autoRetryPending = false,
}: {
  message: ChatMessage;
  presentation: RunFailurePresentation;
  /** The turn's steps (TurnActivityDetails), listed under the error text. */
  steps?: ReactNode;
  /** Its automatic resend went out, and the retry has shown nothing yet. */
  autoRetryPending?: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const retryContext = useRunFailureRetry();
  const runtimeStatuses = useOptionalRuntimeState()?.runtimeStatuses ?? null;
  // Without a known sender, show the same limited view as a teammate.
  const nextSignInStamp = presentation.nextSignIn ?? null;
  const turnOwner = retryContext?.turnEngineOwnerOf?.(message) ?? null;
  const sender = turnOwner?.isViewer === true;
  const loginIssue = sender && presentation.turnEngine?.loginUnavailable ? presentation.turnEngine : null;
  // A turn whose sign-in has to be made again names it for its owner once
  // they have more than one, from the stamp of the sign-in it ran on, so they
  // renew that one and not another (D51). Nobody else reads the name.
  const signInAgainStamp =
    sender && presentation.signInAgain ? readAiSignInStamp(message.metadata)?.signIn ?? null : null;
  // A turn that stopped at its sign-in's plan's limit, while the agent's next
  // turns use another of its owner's sign-ins (docs/Local-Engine-Turns.md
  // 11.20): its owner reads which, by their own names for them, and may send
  // it again, since a resend goes there. Nobody else reads either name.
  const signIns = useViewerSignIns(
    loginIssue ? "all" : nextSignInStamp && sender
      ? viewerSignInsScopeFor([nextSignInStamp.stopped, nextSignInStamp.next], { count: false })
      : viewerSignInsScopeFor([signInAgainStamp], { count: true }),
  );
  const nextSignIn = nextSignInForViewer(presentation, { owner: turnOwner, signIns });
  const friendlyText =
    nextSignIn?.sentence ??
    signInAgainForViewer(presentation, message.metadata, { owner: turnOwner, signIns }) ??
    runFailureSentenceForViewer(presentation, {
      owner: turnOwner,
      managed: readAiAccessMode(message) === "managed",
      runtime: runtimeEntryOfTurn(message, runtimeStatuses),
    });
  const turnEngine = sender ? presentation.turnEngine : undefined;
  useTurnEngineFailureUpdates(
    message.metadata,
    turnEngine ? () => turnEngine.authorText(runtimeEntryOfTurn(message, runtimeStatuses)) : null,
  );
  const retryPending = retryContext !== null && retryContext.pendingRetryKey === message.id;
  const otherRetryInFlight =
    retryContext !== null && retryContext.pendingRetryKey !== null && !retryPending;
  const autoRetrying = retryContext?.autoRetryingKey === message.id || autoRetryPending;
  const scheduledAutoRetry =
    retryContext?.scheduledAutoRetry?.key === message.id && !autoRetrying
      ? retryContext.scheduledAutoRetry
      : null;
  const isRetrySuperseded = retryContext?.isRetrySuperseded;
  const superseded = useMemo(
    () => isRetrySuperseded?.(message) ?? false,
    [isRetrySuperseded, message],
  );
  const isRetryWithdrawn = retryContext?.isRetryWithdrawn;
  const withdrawn = useMemo(
    () => isRetryWithdrawn?.(message) ?? false,
    [isRetryWithdrawn, message],
  );
  const backup = sender && !superseded && !retryPending ? failedTurnBackup(message.metadata) : null;
  const needsAi = presentation.kind === "needs_ai";
  // A spent usage window reopens in hours or days, so a resend now would fail
  // the same way, unless the agent's next turns use another sign-in with
  // room, where a resend goes. Instafy AI's own limit leaves the person
  // nothing to do; on their own account they can switch to another AI
  // connection.
  const usageLimit = presentation.kind === "provider_usage_limit";
  const resendWaitsForReset = (usageLimit || presentation.planLimit) && nextSignIn === null;
  // The person's own AI connection can fix it in AI settings: a spent usage
  // window, or a sign-in or account the AI refused (presentation.manageAi).
  const offersManageAi =
    (usageLimit && readAiAccessMode(message) === "byoc") || presentation.manageAi === true;
  const onConnectAi = sender ? retryContext?.onConnectAi : undefined;
  const signIn = signInAgainStamp && signIns && message.role === "assistant" && !message.authorId &&
    message.metadata?.source === "agent" && hasFailedRunMetadata(message.metadata) && readAiAccessMode(message) === "byoc"
    ? viewerConnection(signInAgainStamp, signIns) : null;
  const check = useSignInCheck(
    message.id,
    signIn?.kind === "codex_auth_json" && !signIn.revokedAt && !superseded && !retryPending && !withdrawn ? signIn : null,
    retryContext?.signInRecovery,
  );
  const statusText = check?.result === "verified" ? "Your AI connection is working again."
    : check?.result === "failed" ? "Couldn’t check your AI connection. Try again in a moment."
    : friendlyText;
  const cancelAutoRetry = retryContext?.cancelAutoRetry;
  // While Instafy tries the turn again by itself it is one quiet line, with no
  // failure sentence and no actions; a countdown keeps its Cancel. A pressed
  // "Try again" keeps its pending spinner until the request settles, then
  // reads "Retried".
  const quiet = autoRetrying || scheduledAutoRetry !== null;
  // A failure's steps can also contain account details and raw diagnostics.
  const detailsText =
    !sender || sameSentence(presentation.rawText, friendlyText)
      ? null
      : presentation.rawText;
  const hasDetails = sender && (Boolean(detailsText?.trim()) || Boolean(steps));
  const handle = messageAgentHandle(message);
  const recovery = runFailureRecovery(presentation, message);
  const canRetry = recovery === "retry" && !resendWaitsForReset && sender &&
    (retryContext?.canRetryPrompt?.(message) ?? true);
  const showManualControls = !quiet && sender && (canRetry || retryPending || superseded);
  const startNewMessage = !quiet && sender && !superseded && !retryPending && !canRetry &&
      !resendWaitsForReset && recovery !== "wait" ? retryContext?.onStartNewMessage : undefined;
  const missingInput = startNewMessage ? retryContext?.retryInputOf?.(message) : null;
  const showRetry = showManualControls && (retryPending || (!superseded && !withdrawn));
  const showRetried = showManualControls && superseded && !retryPending;
  const editLogin = loginIssue && !superseded && !retryPending && !withdrawn
    ? failedAgentLoginEditor(retryContext?.loginEditor, message, loginIssue.engineId) : null;
  // The profile's login picker only appears once the owner has a choice.
  const hasAlternative = (signIns?.engines.find(({ engine }) => engine.id === loginIssue?.engineId)?.signIns?.length ?? 0) > 1;
  const loginAction = editLogin && (hasAlternative ? editLogin : onConnectAi);

  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const detailsButtonRef = useRef<HTMLButtonElement | null>(null);
  const retriedRef = useRef<HTMLSpanElement | null>(null);
  const autoRetryLineRef = useRef<HTMLDivElement | null>(null);
  // When the press here retires its control (Try again turns into "Retried",
  // Cancel turns into Try again), focus follows to the replacement instead of
  // dropping to the page. The hand-off only settles that press: a press that
  // leaves its control in place (a refused resend, a missing prompt) disarms
  // it, so a later change, such as a resend landing minutes after, never moves
  // focus.
  const focusHandOffRef = useRef<FocusHandOff | null>(null);
  // Whether Cancel holds focus. When the countdown ends on its own, Cancel goes
  // away under a keyboard or screen reader user; focus then moves to the
  // "Trying again…" line that replaces it (or to Details, when the countdown
  // was dropped, else to Try again), instead of dropping to the page.
  const cancelFocusedRef = useRef(false);
  useEffect(() => {
    const handOff = focusHandOffRef.current;
    if (!handOff) {
      if (cancelFocusedRef.current && !cancelButtonRef.current) {
        cancelFocusedRef.current = false;
        const active = typeof document === "undefined" ? null : document.activeElement;
        if (!active || active === document.body) {
          (detailsButtonRef.current ?? autoRetryLineRef.current ?? retryButtonRef.current)?.focus({
            preventScroll: true,
          });
        }
      }
      return;
    }
    cancelFocusedRef.current = false;
    let target: HTMLElement | null = null;
    if (handOff.to === "details") {
      if (retryPending) {
        // The resend is in flight and its spinner keeps Try again in place.
        focusHandOffRef.current = { to: "details", sawPending: true };
        return;
      }
      if (!retryButtonRef.current && handOff.sawPending) {
        // With no Details, "Retried" itself takes it; once the resend went
        // out and the turn is one quiet line, that line does.
        target = detailsButtonRef.current ?? retriedRef.current ?? autoRetryLineRef.current;
      }
    } else if (!cancelButtonRef.current) {
      target = retryButtonRef.current;
    }
    focusHandOffRef.current = null;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (!target || (active && active !== document.body)) {
      return;
    }
    // The card may sit above the fold; keep the transcript where it is.
    target.focus({ preventScroll: true });
  });

  // Runs before React takes the block off the page, so focus is still in it.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const messageId = message.id;
  useLayoutEffect(() => {
    const blockRoot = rootRef.current;
    return () => {
      if (!blockRoot || typeof document === "undefined" || !blockRoot.contains(document.activeElement)) {
        return;
      }
      foldedRetryFocusFrom = messageId;
      queueMicrotask(() => {
        if (foldedRetryFocusFrom === messageId) {
          foldedRetryFocusFrom = null;
        }
      });
    };
  }, [messageId]);

  const handleRetry = useCallback(() => {
    if (!retryContext || retryContext.pendingRetryKey !== null) {
      return;
    }
    focusHandOffRef.current = { to: "details", sawPending: false };
    void retryContext.requestRetry(message);
  }, [message, retryContext]);
  const handleCancelAutoRetry = useCallback(() => {
    focusHandOffRef.current = { to: "retry" };
    cancelAutoRetry?.(message.id);
  }, [cancelAutoRetry, message.id]);

  // The polite region stays mounted, first, in both states: a region that
  // appears already filled is not announced by many screen readers.
  return (
    <div ref={rootRef} className="min-w-0" data-testid={quiet ? "run-failure-auto-retry" : "run-failure-body"}>
      {retryContext !== null ? <AutoRetryAnnouncement dueAt={scheduledAutoRetry?.dueAt ?? null} /> : null}
      {scheduledAutoRetry ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <AutoRetryCountdown dueAt={scheduledAutoRetry.dueAt} />
          {cancelAutoRetry ? (
            <Button
              ref={cancelButtonRef}
              variant="text"
              tone="muted"
              size="xs"
              radius="xl"
              data-testid="run-failure-auto-retry-cancel"
              aria-label="Cancel automatic retry"
              onPress={handleCancelAutoRetry}
              onFocusChange={(focused) => {
                // A blur caused by the button leaving the page keeps the
                // flag, so the effect above can tell it held focus.
                if (focused || cancelButtonRef.current?.isConnected) {
                  cancelFocusedRef.current = focused;
                }
              }}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      ) : autoRetrying ? (
        <div
          ref={autoRetryLineRef}
          // Takes focus only from the Cancel or Try again it replaces; never a tab stop.
          tabIndex={-1}
          className="min-w-0 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:focus-visible:ring-primary-300/80"
          data-testid="run-failure-auto-retrying"
        >
          <TurnActivityLine
            text={AUTO_RETRY_LINE_TEXT}
            live
            animate
            interactive={false}
            detailsOpen={false}
            detailsId={detailsId}
            onToggleDetails={NO_DETAILS}
          />
        </div>
      ) : (
        <div className="min-w-0 space-y-1.5">
          <p className="whitespace-pre-wrap break-words text-sm" aria-live={check ? "polite" : undefined}>{statusText}</p>
          {backup ? (
            <Suspense fallback={null}>
              <FailedTurnRecovery key={backup.rev} backup={backup} />
            </Suspense>
          ) : null}
          {missingInput ? <p className="text-sm">{missingInput.guidance}</p> : null}
          {sender && presentation.usedNoCredits ? (
            <p data-testid="run-failure-no-credits" className="text-xs text-slate-500 dark:text-slate-400">
              {RUN_FAILURE_NO_CREDITS_TEXT}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {loginAction ? (
              <Button
                type="button"
                variant="text"
                size="sm"
                tone="accent"
                data-testid="run-failure-choose-login"
                onPress={loginAction}
              >
                {hasAlternative ? "Choose another login" : "Manage logins"}
              </Button>
            ) : null}
            {needsAi && onConnectAi ? (
              <Button
                variant="primary"
                size="sm"
                radius="xl"
                data-testid="run-failure-connect-ai"
                onPress={onConnectAi}
              >
                Connect AI
              </Button>
            ) : null}
            {check ? (
              <Button
                variant="secondary"
                size="sm"
                radius="xl"
                data-testid="run-failure-check-sign-in"
                isPending={check.result === "checking"}
                onPress={check.check}
              >
                Check sign-in
              </Button>
            ) : null}
            {offersManageAi && onConnectAi && (!check || check.result === "failed") ? (
              <Button
                variant="secondary"
                size="sm"
                radius="xl"
                data-testid="run-failure-manage-ai"
                onPress={onConnectAi}
              >
                Manage AI
              </Button>
            ) : null}
            {startNewMessage ? (
              <Button
                variant="secondary"
                size="sm"
                radius="xl"
                data-testid="run-failure-new-message"
                onPress={() => missingInput?.draft
                  ? startNewMessage(handle || null, missingInput.draft)
                  : startNewMessage(handle || null)}
              >
                {missingInput?.draft ? "Review draft" : "Start a new message"}
              </Button>
            ) : null}
            {showRetry ? (
              <Button
                ref={retryButtonRef}
                variant="secondary"
                size="sm"
                radius="xl"
                data-testid="run-failure-retry"
                onPress={handleRetry}
                isPending={retryPending}
                isDisabled={otherRetryInFlight || check?.result === "checking"}
              >
                {handle ? `Retry @${handle}` : backup ? "Retry request" : "Try again"}
              </Button>
            ) : null}
            {showRetried ? (
              <span
                ref={retriedRef}
                // Takes focus only from the Try again it replaces, when there
                // is no Details to take it; never a tab stop.
                tabIndex={-1}
                data-testid="run-failure-retried"
                className="inline-flex items-center gap-1 rounded-md text-xs text-slate-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:text-slate-400 dark:focus-visible:ring-primary-300/80"
              >
                <Check aria-hidden="true" className="h-3.5 w-3.5 flex-none" />
                Retried
              </span>
            ) : null}
            {hasDetails ? (
              <Button
                ref={detailsButtonRef}
                variant="text"
                tone="muted"
                size="xs"
                radius="xl"
                data-testid="run-failure-details-toggle"
                onPress={() => setDetailsOpen((current) => !current)}
                aria-expanded={detailsOpen}
                aria-controls={detailsOpen ? detailsId : undefined}
              >
                <span className="inline-flex items-center gap-0.5">
                  {detailsOpen ? "Hide details" : "Details"}
                  {detailsOpen ? (
                    <NavArrowDown aria-hidden="true" className="h-3 w-3" />
                  ) : (
                    <NavArrowRight aria-hidden="true" className="h-3 w-3" />
                  )}
                </span>
              </Button>
            ) : null}
          </div>
          {detailsOpen && hasDetails ? (
            <div id={detailsId} className="min-w-0 space-y-1.5">
              {detailsText ? (
                <div
                  data-testid="run-failure-details"
                  className="whitespace-pre-wrap break-words text-xs text-slate-600 dark:text-slate-300"
                >
                  {detailsText}
                </div>
              ) : null}
              {steps ? <div className="min-w-0">{steps}</div> : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
