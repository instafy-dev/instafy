import { isAppForeground, useAppForeground } from "../../../mobile/appForeground";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isRunFailurePromptFromThisClient,
  isRunFailureRecentForAutoRetry,
  messageAgentHandle,
  promptMetadataRecords,
  readRunFailureRetryOf,
  resolveRunFailureRetrySource,
} from "../../../conversations/runFailurePresentation";
import { findPromptSentFromThisPageForRun } from "../../../conversations/sentPromptRegistry";
import type { ChatMessage } from "../types";
import { getMessageType } from "./chatMessageMetadata";
import { isLetOctoContinuePrompt } from "./useBrowserHumanInput";
import {
  BROWSER_AUTO_START_COPY,
  browserAutoStartAddressesSeen,
  browserAutoStartedRecently,
  claimBrowserAutoStart,
  isBrowserAutoStartClaimed,
  isBrowserAutoStartDeclined,
  recordBrowserAutoStart,
  sharedBrowserHostHeldByOther,
  type BrowserAutoStartPlan,
  type SharedBrowserPresence,
} from "./browserAutoStart";
import { browserHandBackOfPromptMetadata } from "./browserHandBack";
import {
  BROWSER_AUTO_STARTED_METADATA_KEY,
  BROWSER_CONTINUES_RUN_METADATA_KEY,
  BROWSER_HANDS_BACK_METADATA_KEY,
  BROWSER_PERSONAL_ONLY_METADATA_KEY,
  BROWSER_REQUEST_OF_METADATA_KEY,
  browserRequestContinuation,
  BROWSER_CARD_SITES_METADATA_KEY,
  browserRequestContinuedKeys,
  browserRequestDestinations,
  browserRequestFromContinuationPrompt,
  browserRequestFromMessage,
  browserRequestJobId,
  browserRequestKey,
  browserRequestNotice,
  browserRequestTransport,
  browserRequestUnavailableReason,
  isBrowserTurnPromptMetadata,
  isUnsentBrowserRequestNotice,
  macWindowBlockReason,
  needsPrivateBrowser,
  readBrowserRequestOf,
  type BrowserGuideGuard,
  type BrowserLimitChoice,
  type BrowserRequest,
  type BrowserRequestCardState,
  type BrowserRequestHost,
} from "./browserRequest";
import type { BrowserSessionPageTarget } from "./browserSessionPages";
import { SHARED_BROWSER_HOST_COPY, SHARED_BROWSER_HOST_WAIT_TIMEOUT_MS } from "./sharedBrowserHostAttach";
import type { BrowserTransport } from "./usePersonalBrowserBridge";
import type { SharedBrowserHostRefresh } from "./useSharedBrowserHostSnapshot";

/** How a continuation is shown and recorded. */
export type BrowserTaskExtras = {
  guide?: { guidedSetupUrl: string };
  assertGuideCurrent?: BrowserGuideGuard;
  /**
   * What the chat shows in place of the task: a one-line notice. A message
   * Octo sent straight to the browser, opened by Studio itself, keeps one too,
   * though the chat folds that continuation away (routedBrowserFold.ts).
   */
  display?: string;
  /** Prompt metadata naming the card, and whether Studio sent it by itself. */
  metadata: Record<string, unknown>;
  /**
   * The hosts the card shows (at most three). The browser on this device may
   * treat them as the run's own sites; they are not recorded with the prompt.
   */
  knownHosts: string[];
  /**
   * The tab the turn goes on in, for a message Octo sent straight to the
   * browser that goes on from the person's own browser turn
   * ({@link BrowserFollowUp}). Absent, the chat's own tab.
   */
  tab?: BrowserSessionPageTarget;
};

/**
 * The person's own browser turn a message Octo sent straight to Instafy's
 * browser goes on from, while that browser is still open in this chat
 * (routedBrowserFollowUp): the run, the machine the browser is open on, and
 * that turn's tab. The card's turn goes on there, naming the run so the
 * runtime can carry its approvals over, and Studio sends it by itself: it
 * opens nothing, as the chat's own message did before the routing step
 * decided where a message goes.
 */
export type BrowserFollowUp = { runId: string; runtimeId: string; tab: BrowserSessionPageTarget };

/** What Studio needs to start a card by itself. Absent, every card waits for a press. */
export type BrowserAutoStartOptions = {
  currentUserId: string | null;
  chatClientSessionId: string | null;
  /** Run and job ids still working in this conversation. */
  activeRunIds: ReadonlySet<string>;
  /**
   * Why Studio leaves this conversation's cards to the person right now (a
   * draft in the composer), or null when it may start one. The layout never
   * holds a card. The card shows the reason only while it holds a card that
   * would otherwise open by itself.
   */
  blocked: { reason: string | null } | null;
  /** Another person or agent run holds the browser. */
  heldByOther: boolean;
  plan: (request: BrowserRequest, transport: BrowserTransport) => BrowserAutoStartPlan;
  /**
   * Reads Instafy's browser on the conversation's machine again (see
   * useSharedBrowserHostSnapshot). A `pending` plan asks for it; an `attach`
   * start forces one before it sends.
   */
  refreshHost?: SharedBrowserHostRefresh;
  /**
   * Who else is in Instafy's browser, from its collaboration roster, while
   * the Browser view is on screen; null otherwise (the roster is not
   * connected then, and a reading of the browser says who else is there).
   */
  presence?: SharedBrowserPresence | null;
  /**
   * Changes whenever something the decision reads changes (a draft, the
   * layout, who holds the browser, this space's runtimes, the last reading
   * of the space's browser), so a card held by one of them is looked at
   * again once it clears.
   */
  revision: string;
};

/**
 * Instafy's browser on the conversation's own machine, as a press and a card
 * that continues in an open browser see it.
 */
export type SharedBrowserPressHost = {
  /**
   * The conversation's machine when it starts Instafy's browser on demand
   * (conversationBrowserHostId); null otherwise.
   */
  runtimeId: string | null;
  /** Reads that browser again (see useSharedBrowserHostSnapshot). */
  refresh?: SharedBrowserHostRefresh;
  /**
   * Asks the open browser view to attach to its machine again, as the
   * person's own Retry does: it starts the browser when it went idle, and
   * shows why when it cannot.
   */
  reattach?: () => void;
  /** Another agent run or person holds the browser: a press never attaches again then. */
  heldByOther: boolean;
};

/** The error Instafy's browser view shows, and when it appeared. */
export type SharedBrowserViewError = { message: string; atMs: number };

type Options = {
  identity: string;
  messages: ChatMessage[];
  canWrite: boolean;
  ready: boolean;
  transport: BrowserTransport;
  open: boolean;
  busy: boolean;
  personalAvailable: boolean;
  browserPrivacy?: BrowserRequestHost["browserPrivacy"];
  /** False when the person's turns use Instafy AI, which dispatch refuses on this device. */
  personalTurnsAllowed?: boolean;
  macComputerUse?: BrowserRequestHost["macComputerUse"];
  personalReady: boolean;
  sharedReady: boolean;
  /** The machine Instafy's browser is open on (or opening on). */
  sharedRuntimeId?: string | null;
  /** The Workspace browser is already known not to open here; unknown counts as available. */
  sharedUnavailable: boolean;
  /** Instafy's browser on the conversation's machine; null when there is none. */
  sharedHost?: SharedBrowserPressHost | null;
  /** The error Instafy's browser view shows right now; null when none. */
  sharedError?: SharedBrowserViewError | null;
  /**
   * Since when Instafy's browser has kept answering that it is not running
   * yet, in one unbroken run of page reads; null once a read succeeds.
   */
  sharedNotReadySinceMs?: number | null;
  /**
   * When the read of Instafy's browser's tabs that `sharedReady` and the
   * chat's tab come from began; null while they are not read.
   */
  sharedTabsReadAtMs?: number | null;
  /** Reads Instafy's browser's tabs again. */
  refreshSharedTabs?: (() => Promise<unknown>) | null;
  /** The agent the notice names, as in "Octo opened Instafy's browser". */
  agentName?: string;
  agentHandle?: string;
  activate: (transport: BrowserTransport, plan: BrowserAutoStartPlan | null) => void;
  continueTask: (transport: BrowserTransport, message: string, extras: BrowserTaskExtras) => Promise<boolean>;
  /**
   * The person's browser turn a message Octo sent straight to the browser
   * goes on from, by that message's job (the job that posted the card); null
   * when there is none.
   */
  followUp?: ((routedJobId: string) => BrowserFollowUp | null) | null;
  onError: (message: string) => void;
  auto?: BrowserAutoStartOptions | null;
};

/**
 * How long an automatic start may take to open the browser: a profile restore
 * plus a start of Instafy's browser on the space's machine fit in it. It also
 * bounds every wait before the task is sent, such as for the browser's
 * roster to connect.
 */
export const BROWSER_REQUEST_HANDOFF_DEADLINE_MS = 120_000;
/**
 * How long a press for Instafy's browser may take: it can also start the
 * space's machine first and then its browser. The browser view waits longer
 * for a slow machine (SPACE_MACHINE_COLD_START_TIMEOUT_MS); a card that gives
 * up first offers its button again while the view keeps waiting.
 */
export const BROWSER_REQUEST_PRESS_DEADLINE_MS = 240_000;
/**
 * A press for Instafy's browser on the conversation's machine reads that
 * browser this long after it opened when it was not open already, and then
 * this often while it waits, so a browser that cannot open says so at once.
 */
export const BROWSER_PRESS_HOST_CHECK_MS = 3_000;
/**
 * How long a browser the press opened has to start Instafy's browser itself
 * before the press asks it to attach again.
 */
export const BROWSER_PRESS_REATTACH_AFTER_MS = 10_000;

export const BROWSER_REQUEST_COPY = {
  browserFailed: "Instafy's browser could not open. See the browser for details, then try again.",
} as const;

const SHARED_BROWSER_HOST_MESSAGES = new Set<string>(Object.values(SHARED_BROWSER_HOST_COPY));

/** What a card says when the browser view could not open: its own words when they are plain. */
function browserViewFailure(message: string): string {
  return SHARED_BROWSER_HOST_MESSAGES.has(message) ? message : BROWSER_REQUEST_COPY.browserFailed;
}

/**
 * The machine Instafy's browser is open on, when that is the conversation's
 * own machine with Instafy's browser on demand; null otherwise.
 */
function openSharedBrowserHostId(options: Options): string | null {
  const hostId = options.sharedHost?.runtimeId ?? null;
  return options.open && options.transport === "shared" && hostId && (options.sharedRuntimeId ?? null) === hostId
    ? hostId
    : null;
}

/**
 * The person's own browser turn a card for a message Octo sent straight to
 * Instafy's browser goes on from, while that browser is open in this chat on
 * the machine that turn ran on; null for any other card.
 */
function browserFollowUpOf(
  options: Options,
  request: BrowserRequest,
  transport: BrowserTransport,
  routedJobId: string | null,
): BrowserFollowUp | null {
  if (!request.routed || !routedJobId || transport !== "shared" || !options.open || options.transport !== "shared") {
    return null;
  }
  const followUp = options.followUp?.(routedJobId) ?? null;
  return followUp && followUp.runtimeId === (options.sharedRuntimeId ?? null) ? followUp : null;
}

function hostOf(options: Options): BrowserRequestHost {
  return {
    transport: options.transport,
    personalAvailable: options.personalAvailable,
    browserPrivacy: options.browserPrivacy,
    sharedUnavailable: options.sharedUnavailable,
    personalTurnsAllowed: options.personalTurnsAllowed,
    macComputerUse: options.macComputerUse,
  };
}

/**
 * Whether the prompt that started a run is in the person's own words: not a
 * site's Ask Octo, whose words and timing the page chose (`siteIntent`), nor
 * an answer the controller wrote from Octo's question (`userInputRequestId`).
 * A resend (Try again, or Studio's own after a failure) repeats the words of
 * the prompt it sends again, so that prompt decides; one whose prompt the
 * chat no longer holds is not taken for the person's own.
 */
function sentInPersonsOwnWords(metadata: ChatMessage["metadata"], messages: ChatMessage[]): boolean {
  let prompt = metadata;
  // A resend of a resend goes back to the first prompt: a few hops at most.
  for (let hop = 0; hop < 5; hop += 1) {
    if (promptMetadataRecords(prompt).some((record) =>
      record["siteIntent"] !== undefined || record["userInputRequestId"] !== undefined)) return false;
    const retryOf = readRunFailureRetryOf({ metadata: prompt });
    if (!retryOf) return true;
    const failure = messages.find((message) => message.id === retryOf);
    const resent = failure ? resolveRunFailureRetrySource({ conversationMessages: messages, failureMessage: failure }) : null;
    if (!resent) return false;
    prompt = resent.metadata;
  }
  return false;
}

function sameCardState(a: BrowserRequestCardState | undefined, b: BrowserRequestCardState): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === "opening" && b.kind === "opening") return a.note === b.note;
  if (a.kind === "button" && b.kind === "button") return a.reason === b.reason;
  return true;
}

/** The card a draft holds right now, and what it says while the hold lasts. */
type DraftHold = { key: string; reason: string | null };

/**
 * What deciding the newest card left: whether it waits on a reading of
 * Instafy's browser, the card a draft holds, and a card for a message Octo
 * sent straight to the browser that Studio is about to open by itself
 * (`opensSoon`): it reads "Thinking…" from the moment it lands, while the
 * run that routed it ends or that reading comes.
 */
type CardDecision = { waiting: boolean; draftHold: DraftHold | null; opensSoon?: string | null };
const DECIDED: CardDecision = { waiting: false, draftHold: null };
const WAITING: CardDecision = { waiting: true, draftHold: null };

function sameDraftHold(a: DraftHold | null, b: DraftHold | null): boolean {
  return a === b || (a !== null && b !== null && a.key === b.key && a.reason === b.reason);
}

/**
 * An automatic start or walkthrough that no longer applies when the browser is
 * ready: the card stays a button, without a reason or a toast.
 */
class BrowserRequestDropped extends Error {
  constructor() {
    super("");
    this.name = "BrowserRequestDropped";
  }
}

/** How often an automatic start into Instafy's browser reads it again while it waits to send. */
export const BROWSER_AUTO_START_HOST_CHECK_MS = 1_000;

/** What a promise settles to before the deadline; null when it fails or is later. */
function settledBefore<T>(promise: Promise<T | null> | null, deadline: number): Promise<T | null> {
  if (!promise) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      () => { window.clearTimeout(timer); resolve(null); },
    );
  });
}

const BROWSER_CHANGED_MESSAGE = "The browser or conversation changed before this task could continue.";

/**
 * Whether an automatic start still applies right before its continuation is
 * sent: the card is still the newest, nobody wrote after it or continued it,
 * and the conversation is idle with no draft.
 */
function autoStartStillApplies(current: Options, key: string): boolean {
  const auto = current.auto;
  if (!auto || current.busy || auto.activeRunIds.size > 0 || auto.blocked) return false;
  return unansweredCard(current.messages, key) !== null;
}

function isCredentialRequest(message: ChatMessage) {
  if (message.role !== "assistant") return false;
  const type = getMessageType(message);
  return type === "secret_request" || type === "integration_request";
}

function unansweredCard(messages: ChatMessage[], key: string): ChatMessage | null {
  const index = messages.findIndex((message) =>
    browserRequestKey(message) === key && browserRequestFromMessage(message) !== null);
  if (index < 0 || messages.slice(index + 1).some((message) => message.role === "user"
    ? readBrowserRequestOf(message) !== key || !isUnsentBrowserRequestNotice(message)
    : browserRequestFromMessage(message) !== null)) return null;
  return browserRequestContinuedKeys(messages).has(key) ? null : messages[index]!;
}

type PendingRequest = {
  guideKey: string | null;
  choice?: Exclude<BrowserLimitChoice, "dismiss">;
  tabsReadSince: number | null;
};

/**
 * The model requests a handoff with a `request_browser` card. Pressing the
 * card starts the browser and continues the task there. Studio also presses
 * it by itself (owner decision, Oct 19: Octo opens Instafy's browser on its
 * own), but only:
 * - in the tab whose prompt started the run that sent the card, by the person
 *   who sent it ({@link findPromptSentFromThisPageForRun}): never for history,
 *   another viewer, another device, a reload, an automation or a worker;
 * - for the newest card, sent after the conversation was opened and within ten
 *   minutes, with no message after it and no continuation for it;
 * - never for a card a browser turn sent, so a pause or a denial cannot loop,
 *   nor for one a hand-back turn sent (useBrowserHandBack: one hop only);
 * - for an address the person could have seen ({@link browserAutoStartAddressesSeen}),
 *   and never for a page Octo's own reader couldn't read in that turn
 *   (`waitsForThePerson`), whoever gave its address;
 * - once that run is finished, and once the tab is visible, apart from the
 *   person's own message the routing step sent straight to the browser,
 *   which goes on with the tab hidden too (not a site's Ask Octo, nor a
 *   resend of one), taking the chat's tab only from the browser's tabs as
 *   read after it began;
 * - once per card on this page, at most one start that opens the browser per
 *   conversation in ten minutes (a card that continues in Instafy's browser
 *   while it is open on the conversation's machine opens nothing, so the
 *   window does not hold it), and never after the person closed, paused or
 *   stopped the browser there;
 * - only where browserAutoStartPlan allows it: the browser in the desktop app
 *   for a person on their own AI, or Instafy's browser on the conversation's
 *   own machine in a space the controller covers, when nobody else has it,
 *   controls it, runs in it or is starting it. A separate browser session
 *   and every other case leave the card a button, with the reason;
 * - except for a message Octo sent straight to Instafy's browser right after
 *   the person's own turn there, while that browser is still open in this
 *   chat on that turn's machine ({@link BrowserFollowUp}): it opens nothing,
 *   so it goes on there, in that turn's tab, as the chat's own message did
 *   before the routing step decided where a message goes, whatever the
 *   space's browser, the ten-minute window or a close, pause or stop earlier
 *   in the conversation. On the conversation's own machine it goes as any
 *   card there; an address the person has not seen, someone else holding the
 *   browser and a draft still hold it;
 * - and, checked again once the browser is ready, only while nobody wrote
 *   after the card, the conversation is idle and no one else holds the
 *   browser. For Instafy's browser, Studio also waits for a fresh reading
 *   that says it is ready (and for its roster to connect, while the Browser
 *   view is on screen), and it stays on the machine it opened; only a known
 *   conflict refuses, and the two-minute bound ends every wait.
 * A start opens with the person's own approval settings, exactly as a press
 * does, and leaves the person in Chat: only a press switches to the Browser
 * view. A failed start leaves the button and says why.
 *
 * A guided press may wait on the person's choice at this space's machine
 * limit. Otherwise the card reports an error as soon as the browser view
 * shows one, or after two minutes of the browser saying it is not running.
 * On the conversation's machine it also reads that browser (at once when
 * it was open already,
 * otherwise after three seconds, then every three seconds): a poisoned one,
 * or one that failed again in a new start after the press asked it to
 * attach again, ends the press with the reason. A browser that was open
 * already but shows no page, or whose machine's browser went idle, stopped
 * or failed, is asked once to attach again, never while another run or
 * person holds it.
 *
 * A draft holds a card that would open by itself, and the card says so only
 * while the hold lasts.
 */
export function useChatBrowserRequest(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const generation = useRef(0);
  const previousIdentity = useRef(options.identity);
  const openedAt = useRef(Date.now());
  if (previousIdentity.current !== options.identity) {
    previousIdentity.current = options.identity;
    generation.current += 1;
    openedAt.current = Date.now();
  }
  const pending = useRef<PendingRequest | null>(null);
  // Only a live press can arm a walkthrough. Never reconstruct consent from history.
  const [personalGuide, setPersonalGuide] = useState<{
    epoch: number; jobId: string; url: string; agent?: string;
  } | null>(null);
  useEffect(() => {
    if (!options.open || options.transport !== "personal" || !options.canWrite) setPersonalGuide(null);
  }, [options.open, options.transport, options.canWrite]);
  const cancelPendingGuide = useCallback((jobId?: string) => {
    const active = pending.current;
    if (active?.guideKey && (jobId === undefined || active.guideKey === `job:${jobId}`)) active.choice = "cancel";
  }, []);
  const onSameSpaceLimit = useCallback((choice: BrowserLimitChoice) => {
    const active = pending.current;
    if (!active?.guideKey || active.choice === "cancel") return;
    // A notice left over from an earlier open cannot answer a new press.
    if ((choice === "retry" || choice === "dismiss") && active.choice !== "waiting") return;
    active.choice = choice === "dismiss" ? "cancel" : choice;
    if (choice === "retry") active.tabsReadSince = Date.now();
  }, []);
  // A card Studio has not claimed yet because it waits on a reading of
  // Instafy's browser, or because that browser is someone else's for now.
  const [autoWaiting, setAutoWaiting] = useState(false);
  const [cardStates, setCardStates] = useState<ReadonlyMap<string, BrowserRequestCardState>>(() => new Map());
  // Kept out of cardStates, so the draft's reason goes away with the hold:
  // once the draft is sent or cleared, or a newer card arrives.
  const [draftHold, setDraftHold] = useState<DraftHold | null>(null);
  // A routed card Studio is about to open by itself (CardDecision.opensSoon).
  // Kept out of cardStates too: if it stops applying (someone wrote after the
  // card), the card shows what it would have shown.
  const [opensSoon, setOpensSoon] = useState<string | null>(null);
  const visible = useAppForeground();

  const setCardState = useCallback((key: string, state: BrowserRequestCardState) => {
    setCardStates((current) => sameCardState(current.get(key), state) ? current : new Map(current).set(key, state));
  }, []);

  const start = useCallback(async (
    key: string,
    request: BrowserRequest,
    plan: BrowserAutoStartPlan | null,
    extraMetadata: Record<string, unknown> | null = null,
    // Studio starts it by itself because it goes on from the person's own
    // browser turn (BrowserFollowUp): it is sent only while it still does.
    goesOn = false,
  ) => {
    const captured = latest.current;
    const epoch = generation.current;
    if (pending.current) throw new Error("A browser task is already opening.");
    if (!captured.canWrite || !captured.ready) throw new Error("Wait for this conversation and browser selection to be ready.");
    const host = hostOf(captured);
    const unavailable = browserRequestUnavailableReason(request, host);
    if (unavailable) throw new Error(unavailable);
    const transport = browserRequestTransport(request, captured.transport, host);
    const autoStarted = plan !== null;
    // Studio starts by itself only the browser on this device, Instafy's
    // browser on the conversation's own machine (see browserAutoStartPlan),
    // or a turn that goes on in the browser open in this chat (`continue`).
    if (autoStarted &&
        !(plan.kind === "personal" && transport === "personal") &&
        !(plan.kind === "attach" && transport === "shared") &&
        !(plan.kind === "continue" && transport === "shared")) {
      throw new BrowserRequestDropped();
    }
    const attachRuntimeId = plan?.kind === "attach" ? plan.runtimeId : null;
    const continueRuntimeId = plan?.kind === "continue" ? plan.runtimeId : null;
    const routedJobId = request.routed && key.startsWith("job:") ? key.slice("job:".length) : null;
    // A press for Instafy's browser reads it while it waits, and may ask the
    // browser view to attach again; an automatic start never does either.
    const pressed = !autoStarted && transport === "shared";
    const wasOpen = captured.open && captured.transport === "shared";
    const startedAtMs = Date.now();
    // Started by itself while this tab is hidden, it takes the chat's tab only
    // from the browser's tabs as read after it began: nothing read them while
    // the tab was hidden, and a blank tab no chat used then may show someone's
    // page by now. They are read now, and every 2.5 s while the card opens.
    const tabsReadSince = autoStarted && transport === "shared" && !isAppForeground() ? startedAtMs : null;
    // Keep the original press, never a saved task to replay on a later open.
    // Retry of an already dispatched prompt has its own continuation rules.
    const guideKey = !autoStarted && request.credentialSetup && !extraMetadata ? key : null;
    const privateOnly = transport === "personal" && needsPrivateBrowser(request);
    const setupUrl = guideKey && transport === "personal" && key.startsWith("job:") &&
      window.instafyDesktop?.personalBrowserSetPrivateEntry ? request.setupUrl : undefined;
    const active: PendingRequest = { guideKey, tabsReadSince };
    const original = guideKey ? unansweredCard(captured.messages, key) : null;
    const originalAgent = original ? messageAgentHandle(original) : "";
    if (guideKey && (!original || (originalAgent && originalAgent !== captured.agentHandle) ||
        browserRequestDestinations(request.task).length !== 1)) throw new BrowserRequestDropped();
    let checkedMessages = captured.messages;
    const assertGuideCurrent: BrowserGuideGuard = () => {
      const current = latest.current;
      if (active.choice === "cancel" || generation.current !== epoch || !current.canWrite || !current.ready ||
          !current.open || current.transport !== transport ||
          current.agentHandle !== captured.agentHandle || current.auto?.chatClientSessionId !== captured.auto?.chatClientSessionId ||
          (transport === "shared" && (current.sharedUnavailable || current.auto?.heldByOther ||
            current.sharedHost?.heldByOther || current.auto?.presence?.remoteController))) {
        throw new BrowserRequestDropped();
      }
      // Personal Browser can still be enabling control after continueTask starts.
      if (privateOnly) {
        const reason = browserRequestUnavailableReason(request, hostOf(current));
        if (reason) throw new Error(reason);
      }
      if (!guideKey || current.messages === checkedMessages) return;
      const card = unansweredCard(current.messages, key);
      if (!original || !card || card.id !== original.id || card.authorId !== original.authorId ||
          messageAgentHandle(card) !== originalAgent ||
          JSON.stringify(browserRequestFromMessage(card)) !== JSON.stringify(request)) throw new BrowserRequestDropped();
      checkedMessages = current.messages;
    };
    pending.current = active;
    try {
      captured.activate(transport, plan);
      if (tabsReadSince !== null) void captured.refreshSharedTabs?.();
      // Only a press for Instafy's browser may first start the space's
      // machine; the browser on this device keeps the shorter bound.
      const deadline = Date.now() +
        (!autoStarted && transport === "shared" ? BROWSER_REQUEST_PRESS_DEADLINE_MS : BROWSER_REQUEST_HANDOFF_DEADLINE_MS);
      let activated = false;
      let activatedAtMs = 0;
      // Instafy's browser on the space's machine: whether the browser has
      // shown that machine yet, and the last forced reading of it.
      let attachBound = false;
      let hostReading: Awaited<ReturnType<SharedBrowserHostRefresh>> = null;
      let hostCheckedAtMs = Number.NEGATIVE_INFINITY;
      // A press: when it asked the browser view to attach again (once at
      // most), the generation of the browser's run it read then (null while
      // idle; undefined when no reading said), and when it last read the
      // browser.
      let reattachedAtMs: number | null = null;
      let reattachedFromGeneration: string | null | undefined;
      let pressCheckedAtMs = Number.NEGATIVE_INFINITY;
      const reattach = (generation?: string | null) => {
        const sharedHost = latest.current.sharedHost;
        // Never while another run or person holds the browser.
        if (reattachedAtMs !== null || !sharedHost?.reattach || sharedHost.heldByOther) return;
        reattachedAtMs = Date.now();
        reattachedFromGeneration = generation;
        sharedHost.reattach();
      };
      // Let React commit the chosen surface before considering a cached
      // ready runtime. Identity, closure and explicit location changes cancel
      // the handoff instead of sending it to a different browser.
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      for (;;) {
        const current = latest.current;
        if (active.choice === "cancel") throw new BrowserRequestDropped();
        if (generation.current !== epoch || !current.canWrite) throw new Error(BROWSER_CHANGED_MESSAGE);
        const blocked = transport === "personal" && macWindowBlockReason(current.macComputerUse);
        if (blocked) throw new Error(blocked);
        // A turn that goes on in the browser open in this chat opens
        // nothing: it goes only while that browser stays open on its machine.
        if (continueRuntimeId && (!current.open || current.transport !== transport ||
            (current.sharedRuntimeId ?? null) !== continueRuntimeId)) {
          throw new BrowserRequestDropped();
        }
        if (activated && (!current.open || current.transport !== transport)) throw new Error(BROWSER_CHANGED_MESSAGE);
        if (!activated && current.open && current.transport === transport) {
          activated = true;
          activatedAtMs = Date.now();
        }
        if (attachRuntimeId && activated) {
          const sameRuntime = (current.sharedRuntimeId ?? null) === attachRuntimeId;
          // Once the browser showed that machine, it never moves elsewhere.
          if (attachBound && !sameRuntime) throw new Error(BROWSER_CHANGED_MESSAGE);
          attachBound ||= sameRuntime;
        }
        // An open page cannot answer the machine-limit notice. Only its retry
        // is allowed to carry the press on, within the original deadline.
        const waitingForChoice = active.choice === "waiting";
        if (guideKey && activated) assertGuideCurrent();
        const viewError = current.sharedError && current.sharedError.atMs >= (active.tabsReadSince ?? startedAtMs)
          ? current.sharedError : null;
        if (activated && !current.busy && !waitingForChoice && !(guideKey && viewError) &&
            (transport === "personal" ? current.personalReady : current.sharedReady) &&
            (active.tabsReadSince === null || (current.sharedTabsReadAtMs ?? Number.NEGATIVE_INFINITY) >= active.tabsReadSince) &&
            (!attachRuntimeId || attachBound)) {
          if (autoStarted) {
            // Nobody wrote or started anything while the browser opened.
            if (!autoStartStillApplies(current, key)) throw new BrowserRequestDropped();
          }
          if (attachRuntimeId) {
            const auto = current.auto!;
            // The roster has not connected yet: wait for it rather than
            // guess who else is there. It connects only while the Browser
            // view is on screen; with the person in Chat, the fresh reading
            // of the browser below says who else is there.
            let wait = auto.presence != null && auto.presence.status !== "known";
            if (!wait) {
              const now = Date.now();
              if (now - hostCheckedAtMs >= BROWSER_AUTO_START_HOST_CHECK_MS) {
                hostCheckedAtMs = now;
                // A reading that does not answer before the deadline counts
                // as none, so the deadline still ends the wait.
                hostReading = await settledBefore(auto.refreshHost?.({ force: true }) ?? null, deadline);
              }
              // A reading from before the browser opened, or one that is not
              // ready yet, is waited out.
              wait = !hostReading?.snapshot || hostReading.fetchedAtMs < activatedAtMs ||
                hostReading.snapshot.state !== "ready";
            }
            if (wait) {
              if (Date.now() >= deadline) {
                // The roster could not connect: say so rather than that the
                // browser did not start.
                throw new Error(latest.current.auto?.presence?.status === "unavailable"
                  ? BROWSER_AUTO_START_COPY.presenceUnavailable
                  : BROWSER_AUTO_START_COPY.timedOut);
              }
              await new Promise((resolve) => window.setTimeout(resolve, 100));
              continue;
            }
            // Re-read after the await: the conversation may have moved on.
            const settled = latest.current;
            if (generation.current !== epoch || !settled.open || settled.transport !== transport ||
                (settled.sharedRuntimeId ?? null) !== attachRuntimeId) {
              throw new Error(BROWSER_CHANGED_MESSAGE);
            }
            if (!autoStartStillApplies(settled, key)) throw new BrowserRequestDropped();
            // Only a known conflict refuses.
            if (settled.auto?.heldByOther || settled.auto?.presence?.remoteController === true ||
                sharedBrowserHostHeldByOther(hostReading!.snapshot!)) {
              throw new Error(BROWSER_AUTO_START_COPY.inUse);
            }
          } else if (autoStarted && current.auto?.heldByOther) {
            // Never a browser in use.
            throw new Error(BROWSER_AUTO_START_COPY.inUse);
          }
          const sending = latest.current;
          // The audience or tab sharing may have changed while the browser was opening.
          const reason = browserRequestUnavailableReason(request, { ...hostOf(sending), transport });
          if (reason) throw new Error(reason);
          const destinations = browserRequestDestinations(request.task);
          // A message Octo sent straight to the browser goes on from the
          // person's own browser turn right before it, in that turn's tab.
          const followUp = browserFollowUpOf(sending, request, transport, routedJobId);
          if (goesOn && !followUp) throw new BrowserRequestDropped();
          const sent = await sending.continueTask(transport, browserRequestContinuation(request), {
            ...(guideKey || privateOnly ? { assertGuideCurrent } : {}),
            ...(setupUrl ? { guide: { guidedSetupUrl: setupUrl } } : {}),
            // The chat keeps the continuation as this one line; what it sends
            // is the task. A message Octo sent straight to the browser has the
            // person's own words as its task: shown as those words, the
            // continuation waiting to be stored was taken for the person's own
            // message, whose bubble left the chat for a moment. Routing and a
            // new building thread read those words once, from the person's
            // message (the runtime's conversation_context.rs). Opened by
            // Studio, its line does not show either: the person's message is
            // right above, and the turn reads as one (routedBrowserFold.ts).
            display: browserRequestNotice(sending.agentName ?? "Octo", request.task, { automatic: autoStarted }),
            metadata: {
              ...(extraMetadata ?? {}),
              [BROWSER_REQUEST_OF_METADATA_KEY]: key,
              ...(privateOnly ? { [BROWSER_PERSONAL_ONLY_METADATA_KEY]: true } : {}),
              // The person pressed a card that names its site: that press is
              // their OK for the site. A card Studio opened by itself is not.
              ...(autoStarted ? { [BROWSER_AUTO_STARTED_METADATA_KEY]: true } : {}),
              ...(transport === "shared" && !autoStarted && destinations.length > 0 ? { [BROWSER_CARD_SITES_METADATA_KEY]: destinations } : {}),
              ...(request.continueBuilding ? { [BROWSER_HANDS_BACK_METADATA_KEY]: true } : {}),
              // So the runtime can carry that turn's approvals over.
              ...(followUp ? { [BROWSER_CONTINUES_RUN_METADATA_KEY]: followUp.runId } : {}),
            },
            knownHosts: destinations,
            ...(followUp ? { tab: followUp.tab } : {}),
          });
          if (!sent) throw new Error("The browser task was not sent. You can retry from its message.");
          if (setupUrl && generation.current === epoch) {
            setPersonalGuide({ epoch, jobId: key.slice(4), url: setupUrl, agent: captured.agentHandle });
          }
          return;
        }
        if (transport === "shared" && activated && !waitingForChoice) {
          if (viewError) throw new Error(browserViewFailure(viewError.message));
          // Instafy's browser kept answering that it is not running.
          const notReadySince = current.sharedNotReadySinceMs ?? null;
          if (notReadySince !== null &&
              Date.now() - Math.max(notReadySince, active.tabsReadSince ?? startedAtMs) >= SHARED_BROWSER_HOST_WAIT_TIMEOUT_MS) {
            throw new Error(SHARED_BROWSER_HOST_COPY.didNotOpen);
          }
        }
        if (pressed && activated && !active.choice) {
          const sharedHost = current.sharedHost;
          const readable = Boolean(sharedHost?.refresh && sharedHost.runtimeId) &&
            (current.sharedRuntimeId ?? null) === sharedHost?.runtimeId;
          // A browser that was open already and still shows no page. One that
          // shows its page and only waits for the conversation is left alone.
          const openWithoutPage = wasOpen && !current.sharedReady;
          if (!readable) {
            // Not Instafy's browser on the conversation's machine.
            if (openWithoutPage) reattach();
          } else {
            const now = Date.now();
            if ((wasOpen || now - activatedAtMs >= BROWSER_PRESS_HOST_CHECK_MS) &&
                now - pressCheckedAtMs >= BROWSER_PRESS_HOST_CHECK_MS) {
              pressCheckedAtMs = now;
              const reading = await settledBefore(sharedHost!.refresh!({ force: true }), deadline);
              const snapshot = reading && reading.fetchedAtMs >= startedAtMs ? reading.snapshot : null;
              if (snapshot) {
                if (snapshot.state === "poisoned") throw new Error(SHARED_BROWSER_HOST_COPY.poisoned);
                // It failed again in a start after the browser view was asked
                // to attach again: a newer generation than the one read then.
                // The run that had failed before is not this press's answer;
                // without a reading then, the view's own error says it.
                if (snapshot.state === "failed" && reattachedFromGeneration !== undefined &&
                    snapshot.generation !== null && snapshot.generation !== reattachedFromGeneration) {
                  throw new Error(SHARED_BROWSER_HOST_COPY.didNotOpen);
                }
                // Attach again when the browser was open already and shows no
                // page, or when its browser went idle, is stopping or failed
                // after the view had its chance to start it; never while
                // another person's run works in it.
                const otherRun = snapshot.agentRunActive && !snapshot.agentRunStartedByYou;
                const stalled = snapshot.state === "idle" || snapshot.state === "stopping" || snapshot.state === "failed";
                if (!otherRun && (openWithoutPage || (stalled && Date.now() - activatedAtMs >= BROWSER_PRESS_REATTACH_AFTER_MS))) {
                  reattach(snapshot.generation);
                }
              } else if (openWithoutPage) {
                // No reading: attach again anyway; the view says why it cannot.
                reattach();
              }
              continue;
            }
          }
        }
        if (Date.now() >= deadline) {
          throw new Error(autoStarted
            ? BROWSER_AUTO_START_COPY.timedOut
            : "The browser is not ready yet. Finish opening it, then retry from the message.");
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
    } finally {
      pending.current = null;
    }
  }, []);

  /**
   * Runs a press, or a retry, of a card: the card leaves the chat once the
   * task went out, and keeps its button with the error when it did not.
   */
  const startByHand = useCallback(async (
    key: string,
    request: BrowserRequest,
    extraMetadata: Record<string, unknown> | null,
  ) => {
    const epoch = generation.current;
    // A pressed card is never also started by itself, and no draft holds it
    // any more: the card shows how the press goes.
    claimBrowserAutoStart(key);
    setDraftHold((current) => current?.key === key ? null : current);
    try {
      await start(key, request, null, extraMetadata);
      setCardState(key, { kind: "opened" });
    } catch (error: unknown) {
      if (error instanceof BrowserRequestDropped) throw error;
      const message = error instanceof Error && error.message ? error.message : "Unable to continue in the browser.";
      if (generation.current === epoch) {
        setCardState(key, { kind: "button", reason: message });
        latest.current.onError(message);
      }
      throw error;
    }
  }, [setCardState, start]);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ messageId?: string; completion?: Promise<unknown> }>).detail;
      const captured = latest.current;
      const message = captured.messages.find((entry) => entry.id === detail?.messageId);
      const request = message && browserRequestFromMessage(message);
      if (!message || !request || !detail) return;
      const key = browserRequestKey(message);
      if (pending.current?.guideKey === key) return;
      detail.completion = startByHand(key, request, null);
    };
    window.addEventListener("instafy:request-browser", handler);
    return () => {
      generation.current += 1;
      window.removeEventListener("instafy:request-browser", handler);
    };
  }, [startByHand]);

  /**
   * Try again for a failed browser run: sends the card's task again, as the
   * same notice naming the card, with the retry's metadata. Never the notice
   * text in its place. Resolves to whether it went out.
   */
  const retryContinuation = useCallback(async (
    promptMessage: ChatMessage,
    retryMetadata: Record<string, unknown>,
  ): Promise<boolean> => {
    const key = readBrowserRequestOf(promptMessage);
    if (!key) return false;
    const card = latest.current.messages.find((message) =>
      browserRequestKey(message) === key && browserRequestFromMessage(message) !== null);
    const request = (card ? browserRequestFromMessage(card) : null) ?? browserRequestFromContinuationPrompt(promptMessage);
    if (!request) {
      latest.current.onError("Couldn't find the browser task to send again.");
      return false;
    }
    try {
      await startByHand(key, request, retryMetadata);
      return true;
    } catch {
      return false;
    }
  }, [startByHand]);

  // The newest card, found once per change of the transcript.
  const newestCardIndex = useMemo(() => {
    let index = options.messages.length - 1;
    while (index >= 0 && !browserRequestFromMessage(options.messages[index]!)) index -= 1;
    return index;
  }, [options.messages]);
  const guide = useMemo(() => {
    if (!personalGuide || newestCardIndex < 0 || !options.canWrite || personalGuide.agent !== options.agentHandle) return null;
    const card = options.messages[newestCardIndex]!;
    if (browserRequestJobId(card) !== personalGuide.jobId || browserRequestFromMessage(card)?.setupUrl !== personalGuide.url) return null;
    // A different user turn ends the walkthrough. The one continuation after
    // sign-in belongs to this task, but cannot arm another automatic step.
    const later = options.messages.slice(newestCardIndex + 1);
    // A follow-up job can supersede the form without a new browser card.
    // Leave its new request in chat. The original press belongs to its own job.
    if (later.some(m => isCredentialRequest(m) && browserRequestJobId(m) !== personalGuide.jobId)) return null;
    const prompts = later.filter(m => m.role === "user");
    if (!options.auto?.currentUserId || !prompts[0] || readBrowserRequestOf(prompts[0]) !== browserRequestKey(card) ||
        prompts.some(m => m.authorId !== options.auto?.currentUserId || isUnsentBrowserRequestNotice(m)) ||
        prompts.slice(1).some(m => !isLetOctoContinuePrompt(m))) return null;
    const requests = options.messages.filter(m => isCredentialRequest(m) && browserRequestJobId(m) === personalGuide.jobId);
    return requests.length ? { ...personalGuide, requests, firstStep: prompts.length === 1 } : null;
  }, [newestCardIndex, options.agentHandle, options.auto?.currentUserId, options.canWrite, options.messages, personalGuide]);
  const autoEnabled = Boolean(options.auto);
  const autoRevision = options.auto?.revision ?? "";
  const activeRunIdsKey = options.auto ? [...options.auto.activeRunIds].sort().join(",") : "";

  /**
   * Decides the newest card once: starts it, leaves it a button, or waits.
   * Waiting means it is left unclaimed until a reading of Instafy's browser
   * says more (a `pending` plan, or the browser is in use for now). A draft
   * holds only a card that would otherwise open by itself now.
   */
  function decideNewestCard(): CardDecision {
    const current = latest.current;
    const auto = current.auto;
    if (!auto || !current.canWrite || !current.ready || pending.current) return DECIDED;
    const index = newestCardIndex;
    if (index < 0 || index >= current.messages.length) return DECIDED;
    const message = current.messages[index]!;
    const request = browserRequestFromMessage(message)!;
    const key = browserRequestKey(message);
    if (isBrowserAutoStartClaimed(key)) return DECIDED;
    // Answered already: someone wrote after it, or it was continued.
    if (current.messages.slice(index + 1).some((entry) => entry.role === "user")) return DECIDED;
    if (browserRequestContinuedKeys(current.messages).has(key)) return DECIDED;
    // History never starts a browser: only a card that arrived after this
    // conversation was opened, and within ten minutes.
    if (!isRunFailureRecentForAutoRetry(message) || message.timestamp < openedAt.current - 1_000) return DECIDED;
    // Only the tab whose own prompt started the run that sent the card, by
    // the person who sent it, and never for a card a browser turn sent.
    const jobId = browserRequestJobId(message);
    const sent = jobId ? findPromptSentFromThisPageForRun(jobId) : null;
    if (!jobId || !sent) return DECIDED;
    const sentMetadata = typeof sent.metadata === "object" && sent.metadata !== null && !Array.isArray(sent.metadata)
      ? sent.metadata as Record<string, unknown> : null;
    if (!isRunFailurePromptFromThisClient({
      promptMessage: { authorId: null, metadata: sentMetadata },
      currentUserId: auto.currentUserId,
      chatClientSessionId: auto.chatClientSessionId,
    })) return DECIDED;
    if (isBrowserTurnPromptMetadata(sent.metadata)) return DECIDED;
    // Nor for a card a hand-back turn sent: one automatic hop only, so the
    // card stays a button for the person to press.
    if (browserHandBackOfPromptMetadata(sent.metadata)) return DECIDED;
    // A card a building turn sent waits for the person to see this tab. The
    // person's own message that the routing step sent straight to the browser
    // goes on with the tab hidden too, as a direct turn does: they just sent
    // it from this tab. A site's Ask Octo still waits, and so does a resend
    // of one.
    if (!visible && !(request.routed && sentInPersonsOwnWords(sentMetadata, current.messages))) return DECIDED;
    // And for that run to finish. A message Octo sent straight to the browser
    // is decided now all the same, with nothing done yet: when Studio would
    // open it, it reads as the turn's line from the moment it lands, not as
    // a button for the moment the routing step's record takes to end. Any
    // other outcome waits for that run, and the button shows meanwhile.
    const runEnding = current.busy || auto.activeRunIds.has(jobId);
    if (runEnding && !request.routed) return DECIDED;
    const openingSoon: CardDecision = { waiting: false, draftHold: null, opensSoon: key };

    // Settled for good: the card is left to the person on this page.
    const leave = (reason: string | null) => {
      if (runEnding) return;
      claimBrowserAutoStart(key);
      setCardState(key, { kind: "button", reason });
    };
    const conversation = current.identity;
    const host = hostOf(current);
    const transport = browserRequestTransport(request, current.transport, host);
    // A message Octo sent straight to the browser right after the person's
    // own turn there, while that browser is still open in this chat, goes on
    // from that turn and opens nothing (BrowserFollowUp): as the person's
    // next turn, also after they closed, paused or stopped the browser
    // earlier in this chat, and within ten minutes of another start.
    const followUp = browserFollowUpOf(current, request, transport, jobId);
    if (!followUp && isBrowserAutoStartDeclined(conversation)) {
      leave(null);
      return DECIDED;
    }
    // A card that continues in Instafy's browser while it is open on the
    // conversation's machine starts nothing new, so the once-per-conversation
    // window does not hold it; every other check still does.
    const openHostId = openSharedBrowserHostId(current);
    if (!followUp && !openHostId && browserAutoStartedRecently(conversation)) {
      leave(null);
      return DECIDED;
    }
    // Older workers sent a separate browser card without the explicit
    // wait flag. A matching credential form still requires a choice.
    if (request.credentialSetup || current.messages.some(entry =>
      isCredentialRequest(entry) && browserRequestJobId(entry) === jobId)) {
      leave(null);
      return DECIDED;
    }
    // An address Octo found itself, such as on a page or in a search result,
    // is the person's to check first.
    if (!browserAutoStartAddressesSeen({
      task: request.task,
      messages: current.messages,
      cardIndex: index,
      currentUserId: auto.currentUserId,
    })) {
      leave(BROWSER_AUTO_START_COPY.unseenAddress);
      return DECIDED;
    }
    // A page Octo's own reader couldn't read is the person's to open, also
    // one they wrote: the turn's words above the card say what wasn't read.
    if (request.waitsForThePerson) {
      leave(null);
      return DECIDED;
    }
    // The card says itself why no browser opens here.
    if (browserRequestUnavailableReason(request, host)) return DECIDED;
    // Held for now: the button shows why, and the card is looked at again
    // once that changes.
    if (auto.heldByOther) {
      if (!runEnding) setCardState(key, { kind: "button", reason: BROWSER_AUTO_START_COPY.inUse });
      return DECIDED;
    }
    // On the conversation's own machine it goes as any card there: after a
    // fresh reading of that browser, which someone else holding it holds.
    // Anywhere else Studio sends it in the browser open in this chat as it
    // is, whatever opening a browser in this space would take.
    const plan: BrowserAutoStartPlan = followUp && followUp.runtimeId !== openHostId
      ? { kind: "continue", runtimeId: followUp.runtimeId }
      : auto.plan(request, transport);
    // Instafy's browser on the space's machine needs a fresh reading first:
    // the reading changes the revision, and the card is decided again. A
    // draft that holds this card keeps saying so meanwhile; a routed card
    // with no draft reads as opening.
    if (plan.kind === "pending") {
      if (runEnding) return auto.blocked ? DECIDED : openingSoon;
      void auto.refreshHost?.();
      const held = auto.blocked && draftHold?.key === key ? { key, reason: auto.blocked.reason } : null;
      return {
        waiting: true,
        draftHold: held,
        opensSoon: request.routed && !auto.blocked ? key : null,
      };
    }
    // Studio does not open this card by itself: the button says why, also
    // over a draft.
    if (plan.kind === "button") {
      if (runEnding) return DECIDED;
      setCardState(key, { kind: "button", reason: plan.reason });
      // In use for now: read the browser again until it is free.
      return plan.reason === BROWSER_AUTO_START_COPY.hostInUse ? WAITING : DECIDED;
    }
    // Only a continuation in that same open browser skips the window.
    if (!followUp && openHostId && (plan.kind !== "attach" || plan.runtimeId !== openHostId) &&
        browserAutoStartedRecently(conversation)) {
      leave(null);
      return DECIDED;
    }
    // It would open by itself now, but the person is writing: it waits, and
    // says why only while the draft holds it.
    if (auto.blocked) {
      if (runEnding) return DECIDED;
      setCardState(key, { kind: "button", reason: null });
      return { waiting: false, draftHold: { key, reason: auto.blocked.reason } };
    }
    // Studio opens it once the run that routed it has ended.
    if (runEnding) return openingSoon;
    if (!claimBrowserAutoStart(key)) return DECIDED;
    recordBrowserAutoStart(conversation);
    setCardState(key, { kind: "opening", note: null });
    const epoch = generation.current;
    void start(key, request, plan, null, followUp !== null).then(
      () => setCardState(key, { kind: "opened" }),
      (error: unknown) => {
        if (error instanceof BrowserRequestDropped) {
          setCardState(key, { kind: "button", reason: null });
          return;
        }
        const reason = error instanceof Error && error.message ? error.message : BROWSER_AUTO_START_COPY.timedOut;
        setCardState(key, { kind: "button", reason });
        if (generation.current === epoch) latest.current.onError(reason);
      },
    );
    return DECIDED;
  }

  useEffect(() => {
    const decision = decideNewestCard();
    // Whether the newest card waits on Instafy's browser (see autoWaiting).
    setAutoWaiting(decision.waiting);
    setDraftHold((current) => sameDraftHold(current, decision.draftHold) ? current : decision.draftHold);
    setOpensSoon(decision.opensSoon ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeRunIdsKey,
    autoEnabled,
    autoRevision,
    newestCardIndex,
    options.macComputerUse,
    options.browserPrivacy,
    options.busy,
    options.canWrite,
    options.identity,
    options.messages,
    options.open,
    options.ready,
    options.sharedRuntimeId,
    setCardState,
    start,
    visible,
  ]);

  // The draft's reason shows on the card it holds, over what the card said
  // before the hold. A routed card Studio is about to open reads as opening
  // until Studio has decided it.
  const shownCardStates = useMemo(() => {
    let shown = cardStates;
    if (opensSoon && !cardStates.has(opensSoon)) {
      shown = new Map(shown).set(opensSoon, { kind: "opening", note: null });
    }
    if (!draftHold) return shown;
    const held: BrowserRequestCardState = { kind: "button", reason: draftHold.reason };
    return sameCardState(shown.get(draftHold.key), held) ? shown : new Map(shown).set(draftHold.key, held);
  }, [cardStates, draftHold, opensSoon]);

  return {
    cardStates: shownCardStates, retryContinuation, autoWaiting, onSameSpaceLimit, cancelPendingGuide,
    personalGuide: guide && generation.current === guide.epoch ? guide : null,
  };
}
