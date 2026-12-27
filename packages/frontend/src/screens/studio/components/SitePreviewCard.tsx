import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WebWindow } from "iconoir-react";
import { Text } from "../../../components/Text";
import { useOptionalRuntimeState } from "../../../runtime/RuntimeStateProvider";
import type { RunRecord } from "../../../types";
import { ControllerApiError } from "../../../services/runtimeController/core";
import {
  SITE_PREVIEW_THUMBNAIL_EVENT,
  getSitePreview,
  getSitePreviewThumbnail,
  sitePreviewFacts,
  sitePreviewProblem,
  sitePreviewShownState,
  wakeSitePreview,
  type ControllerSitePreview,
  type SitePreviewThumbnailEventDetail,
} from "../../../services/runtimeController/previews";
import { useConversationPreviewOpener } from "../../../workspace/ConversationPreviewContext";
import { sitePreviewCardTitle, type SitePreviewRequest } from "./sitePreviewRequest";
import { onWorkspaceReconnect } from "./workspaceReconnect";
import { refreshFollowPresence, requestFollow, useFollowAccount, useFollowEntry } from "./previewHost/followStore";
import { PreviewWakeError, START_FAILED_TEXT, START_NEEDS_BUILDER_TEXT, wakeUntilLive } from "./sitePreviewWake";
import { useSitePreviewWake, type SitePreviewKey } from "./useSitePreviewWake";
import { isAppForeground, subscribeForeground } from "../../../mobile/appForeground";
import { PreviewSessionCardControls } from "./PreviewSessionInvitations";
import { SitePreviewCardView, type SitePreviewCardAction, type SitePreviewCardStatus, type SitePreviewCardViewProps } from "./SitePreviewCardView";
import { useAuthorizedImage, useNearViewport } from "./useAuthorizedImage";

export type SitePreviewState = "checking" | "live" | "not_responding" | "unavailable" | "stopped";

/**
 * How often a card whose pane is on screen, or whose site has no settled
 * state, asks again. Only the newest card for a preview asks; every card for
 * it reads the answer.
 */
const SITE_PREVIEW_FOLLOW_MS = 15_000;
/** How often a card follows a wake someone else started, so it says Live as soon as the site answers. */
const SITE_PREVIEW_WAKE_FOLLOW_MS = 3_000;
/**
 * How many times a card whose pane is not on screen follows a site with no
 * settled state (Checking, Not responding, Status unavailable) before it stops
 * asking. A press, or a tunnel or runtime event, asks again.
 */
const MAX_UNSEEN_FOLLOWS = 8;
/**
 * Pauses before asking again after a check failed, one per retry. After the
 * last one the card stops asking until a press or a tunnel or runtime event.
 */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
/** A card says "Checking the site…" only once a check has taken this long; most answer before. */
export const SITE_PREVIEW_CHECKING_QUIET_MS = 3_000;
/**
 * How long a card that started its site says "Starting…" after the site
 * answered, while the pane it opened has not shown the page.
 */
export const SITE_PREVIEW_PAGE_WAIT_MS = 60_000;
const ENDED_GRANT_STATUSES: ReadonlySet<string> = new Set(["revoked", "expired", "closed", "failed"]);
const ENDED_RUNTIME_STATUSES: ReadonlySet<string> = new Set(["stopped", "stopping", "terminated", "released", "failed"]);
/** A turn in one of these has ended: whatever it did to a site is done. */
const ENDED_RUN_STATUSES: ReadonlySet<string> = new Set(["success", "failed", "canceled", "merged"]);

/**
 * What a card says about its site. Only the controller's record (grant and
 * probe) and the store's tunnel and runtime events decide it, never the
 * message's text, and Live needs a probe that saw the site answer, so an old
 * card never claims Live. The record reads as it does in the pane.
 */
export function sitePreviewState(input: {
  preview: Pick<ControllerSitePreview, "status" | "health"> | null;
  gone: boolean;
  /** The last check failed, so the card cannot say anything about the site. */
  unavailable: boolean;
  grantStatus: string | null;
  runtimeStatus: string | null;
}): SitePreviewState {
  if (input.gone) return "stopped";
  if (input.grantStatus && ENDED_GRANT_STATUSES.has(input.grantStatus)) return "stopped";
  if (input.runtimeStatus && ENDED_RUNTIME_STATUSES.has(input.runtimeStatus)) return "stopped";
  if (input.unavailable) return "unavailable";
  if (!input.preview) return "checking";
  return sitePreviewShownState(input.preview);
}

/** A settled answer about a preview, which every card for it reads. */
type SharedAnswer =
  | { preview: ControllerSitePreview }
  | { gone: true }
  | { failure: "passing" | "final" }
  | { wakeError: PreviewWakeError }
  | { opening: ControllerSitePreview | null };
type CardPosition = "earlier" | "latest" | "copy";
type CardMember = {
  read: (answer: SharedAnswer) => void;
  setLeads: (leads: boolean) => void;
  setPosition: (position: CardPosition) => void;
  /** Whether this card would follow its site now, if it were the one to. */
  wants: boolean;
  /** When its message was posted, and which message it is (a message drawn twice is one card). */
  postedAt: number;
  messageKey: string;
};
type PreviewCards = {
  members: Set<CardMember>;
  unseenFollows: number;
  /** A health check belongs to all cards asking in the same project. Never cache an answer. */
  check?: AbortController;
};

/**
 * The cards on the page for each preview. Octo may post several for one site
 * (each run that opens it again posts its own). Only the latest posted card is
 * drawn in full; an earlier one shrinks to a line that points to it, so a
 * conversation shows one card per site. Only the latest card that would
 * follow the site does, every card reads each answer, and follow-ups made
 * while the pane is not on screen are counted once per preview, so N cards
 * never ask N times.
 */
const cardsByPreview = new Map<SitePreviewKey, PreviewCards>();

function electFollower(cards: PreviewCards) {
  let latest: CardMember | null = null;
  for (const member of cards.members) {
    if (!latest || member.postedAt > latest.postedAt || (member.postedAt === latest.postedAt && member.messageKey > latest.messageKey)) {
      latest = member;
    }
  }
  // The same message can be open in chat and in a run thread. Both draw in
  // full, but only one needs to fetch the presenter for the shared store.
  let follower: CardMember | null = null;
  for (const member of cards.members) {
    const current = member.messageKey === latest?.messageKey;
    member.setPosition(member === latest ? "latest" : current ? "copy" : "earlier");
    if (member.wants && (current || follower?.messageKey !== latest?.messageKey)) follower = member;
  }
  for (const member of cards.members) member.setLeads(member === follower);
}

function joinPreviewCards(key: SitePreviewKey, member: CardMember): () => void {
  const cards: PreviewCards = cardsByPreview.get(key) ?? { members: new Set(), unseenFollows: 0 };
  cardsByPreview.set(key, cards);
  cards.members.add(member);
  electFollower(cards);
  return () => {
    cards.members.delete(member);
    if (cards.members.size) electFollower(cards);
    else {
      cards.check?.abort();
      cardsByPreview.delete(key);
    }
  };
}

function setWantsToFollow(key: SitePreviewKey, member: CardMember, wants: boolean) {
  member.wants = wants;
  const cards = cardsByPreview.get(key);
  if (cards?.members.has(member)) electFollower(cards);
}

/** A newer answer from the pane or wake supersedes a pending card check. */
export function shareSitePreviewRecord(key: SitePreviewKey, answer: SharedAnswer) {
  const cards = cardsByPreview.get(key);
  if (!cards) return;
  cards.check?.abort();
  cards.check = undefined;
  for (const member of cards.members) member.read(answer);
}

/** The cards that started a site and wait for its page to show in the pane, per preview. */
const pageWaiters = new Map<SitePreviewKey, Set<() => void>>();
/** How many panes hold each preview's loaded page now. */
const pagesShown = new Map<SitePreviewKey, number>();

/**
 * The pane showed the site's page (its frame loaded), or closed before it
 * did: a card that started the site says "Starting…" until then, since a
 * site that answers its first check can take many seconds more to show its
 * page, and no page shows in a pane that closed.
 */
export function shareSitePreviewPageShown(key: SitePreviewKey) {
  for (const shown of [...(pageWaiters.get(key) ?? [])]) shown();
}

/**
 * A pane holds this preview's loaded page until the returned call: a card
 * that starts waiting meanwhile has nothing to wait for (the pane showed the
 * page before the card started the site, and keeps it).
 */
export function holdSitePreviewPage(key: SitePreviewKey): () => void {
  pagesShown.set(key, (pagesShown.get(key) ?? 0) + 1);
  shareSitePreviewPageShown(key);
  return () => {
    const left = (pagesShown.get(key) ?? 1) - 1;
    if (left > 0) pagesShown.set(key, left);
    else pagesShown.delete(key);
  };
}

/** Calls `shown` when a pane shows this preview's page, at once when one does already. Returns the unregister. */
export function waitForSitePreviewPage(key: SitePreviewKey, shown: () => void): () => void {
  if (pagesShown.has(key)) {
    shown();
    return () => undefined;
  }
  const waiters = pageWaiters.get(key) ?? new Set<() => void>();
  pageWaiters.set(key, waiters);
  waiters.add(shown);
  return () => {
    waiters.delete(shown);
    if (!waiters.size) pageWaiters.delete(key);
  };
}

/** The pane on screen for each preview, as its own "check the site now". */
type PaneStart = { wake: () => void; failed: (error: PreviewWakeError) => void };
const paneChecks = new Map<SitePreviewKey, { check: () => void; start?: PaneStart }>();

/**
 * While a preview's pane is on screen, its cards ask the pane to check the site instead of asking themselves, so the
 * pane and the cards read the same answer. Returns the unregister.
 */
export function registerSitePreviewPaneCheck(key: SitePreviewKey, check: () => void, start?: PaneStart): () => void {
  const pane = { check, start };
  paneChecks.set(key, pane);
  return () => {
    if (paneChecks.get(key) === pane) paneChecks.delete(key);
  };
}

/**
 * What a failed check means for the card: `gone` (the preview does not exist,
 * this viewer may not see it, or it stopped) reads Stopped; `final` (this
 * server offers no previews, or the session is gone) reads Status unavailable
 * and is not asked again by itself; `passing` is retried.
 */
function checkFailure(error: unknown): "gone" | "final" | "passing" {
  const problem = sitePreviewProblem(error);
  if (problem === "missing" || problem === "no_access" || problem === "stopped") return "gone";
  if (problem === "unavailable") return "final";
  if (error instanceof ControllerApiError && (error.status === 401 || error.status === 503)) return "final";
  return "passing";
}

/** Runs `run` now if the page is visible, or once it next becomes visible. Returns a cancel. */
function whenVisible(run: () => void): () => void {
  if (isAppForeground()) {
    run();
    return () => {};
  }
  const cancel = subscribeForeground(() => {
    if (!isAppForeground()) return;
    cancel();
    run();
  });
  return cancel;
}

/**
 * What the card says under its title in each state that is not the normal live one. A site that stopped answering
 * reads as stopped: to the person it is, whether its server was stopped or its machine was.
 */
export const SITE_PREVIEW_STATUS_TEXT = {
  checking: "Checking the site…",
  starting: "Starting…",
  unavailable: "Status unavailable",
  // Not known yet whether a press can start it: nothing more than what is true.
  stopped: "Stopped",
  // Nothing here can start it, so the line says who can: the pane says the same.
  stoppedAskOcto: "Stopped · ask Octo to start it again",
  stoppedRestarts: "Stopped · opening restarts it",
  stoppedNeedsBuilder: "Stopped · only people who can edit this space can start it",
  couldNotStart: "Couldn't start",
} as const;

/** A failed wake as one short line: "Couldn't start · {why}". */
export function couldNotStartText(error: string): string {
  const why = error.replace(/^Couldn't start(?: it)?[:.]?\s*/i, "").replace(/\.$/, "").trim();
  return why ? `${SITE_PREVIEW_STATUS_TEXT.couldNotStart} · ${why}` : SITE_PREVIEW_STATUS_TEXT.couldNotStart;
}

/** What the runtime store already knows: `tunnel.*` and runtime events land there at once. */
function useStoreSignals(previewId: string, runtimeId: string | null) {
  const runtime = useOptionalRuntimeState();
  const tunnelGrants = runtime?.tunnelGrants;
  const runtimeStatuses = runtime?.runtimeStatuses;
  const grant = useMemo(
    () => Object.values(tunnelGrants ?? {}).find((entry) => entry.id === previewId || entry.tunnelId === previewId) ?? null,
    [previewId, tunnelGrants],
  );
  const runtimeEntry = runtimeId ? runtimeStatuses?.find((entry) => entry.runtimeId === runtimeId) ?? null : null;
  return {
    grantStatus: grant?.status ? grant.status.toLowerCase() : null,
    runtimeStatus: runtimeEntry?.status ? runtimeEntry.status.toLowerCase() : null,
    runs: runtime?.runs ?? null,
  };
}

/**
 * Calls `onEnded` when a turn in the space ends that this card saw running. Octo stops a site's server with a command,
 * which sends no event, so the end of the turn is the first moment anything can tell.
 */
function useTurnEnded(runs: Record<string, RunRecord> | null, onEnded: () => void) {
  const ended = useRef(onEnded);
  ended.current = onEnded;
  const running = useRef(new Map<string, boolean>());
  useEffect(() => {
    let news = false;
    for (const run of Object.values(runs ?? {})) {
      const done = ENDED_RUN_STATUSES.has(run.status);
      if (done && running.current.get(run.id) === true) news = true;
      running.current.set(run.id, !done);
    }
    if (news) ended.current();
  }, [runs]);
}

/**
 * Octo's preview card for a site running in the space, drawn as a link
 * preview (SitePreviewCardView). It names the site, says when it is not
 * simply live, and opens it in the conversation's side pane on a press,
 * through ConversationPreviewContext as a chat link opens a file. It never
 * opens by itself, not even when it is new, and holds no URL.
 */
export function SitePreviewCard({
  preview,
  projectId,
  postedAt = 0,
  messageKey = "",
}: {
  preview: SitePreviewRequest;
  projectId: string | null;
  /** When the card's message was posted: of several cards for one site, the latest is drawn in full. */
  postedAt?: number;
  /** The card's message id. */
  messageKey?: string;
}) {
  const opener = useConversationPreviewOpener();
  const { key: previewKey, waking, begin, finish } = useSitePreviewWake(projectId, preview.previewId);
  const [server, setServer] = useState<ControllerSitePreview | null>(null);
  const [gone, setGone] = useState(false);
  // Failed checks in a row, and whether the controller said it will not answer.
  const [failures, setFailures] = useState(0);
  const [cannotCheck, setCannotCheck] = useState(false);
  // Whether the follow-up checks made while the pane was not on screen (counted
  // per preview, in cardsByPreview) ran out.
  const [followsSpent, setFollowsSpent] = useState(false);
  const signals = useStoreSignals(preview.previewId, server?.runtimeId ?? null);
  // Whether this is the card that follows its preview for every card of it.
  const [leads, setLeads] = useState(false);
  // Whether this is the latest card posted for its preview on the page (drawn in full).
  const [position, setPosition] = useState<CardPosition>("latest");
  const latest = position !== "earlier";
  // Keep Starting until the pane shows the page or the bounded wait ends.
  const [awaitingPage, setAwaitingPage] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const member = useMemo<CardMember>(() => ({
    read: (answer) => {
      if ("failure" in answer) {
        const final = answer.failure === "final";
        setCannotCheck(final);
        setFailures(count => final ? 0 : count + 1);
        return;
      }
      if ("opening" in answer) {
        setWakeError(null);
        setAwaitingPage(true);
        if (!answer.opening) return;
        answer = { preview: answer.opening };
      }
      if ("wakeError" in answer) {
        if (answer.wakeError.gone) setGone(true);
        setWakeError(answer.wakeError.message);
        return;
      }
      setFailures(0);
      setCannotCheck(false);
      if ("gone" in answer) {
        setGone(true);
        return;
      }
      if (answer.preview.canStart === true) {
        setWakeError(current => current === START_NEEDS_BUILDER_TEXT ? null : current);
      }
      setServer(answer.preview);
      setGone(false);
    },
    setLeads,
    setPosition,
    wants: false,
    postedAt: Number.isFinite(postedAt) ? postedAt : 0,
    messageKey,
    // A card's message keeps its time and id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);
  useEffect(() => joinPreviewCards(previewKey, member), [member, previewKey]);

  // Cards mounting together share a request, including its failures. A later
  // press or event supersedes it, and an ended turn needs a fresh probe.
  const refresh = useCallback(async (reason?: "mount" | "fresh") => {
    const cards = cardsByPreview.get(previewKey);
    if (!projectId || !cards?.members.has(member)) return;
    if (cards.check && reason === "mount") return;
    cards.check?.abort();
    const controller = new AbortController();
    cards.check = controller;
    let answer: SharedAnswer;
    try {
      const next = reason === "fresh"
        ? await getSitePreview(projectId, preview.previewId, controller.signal, { fresh: true })
        : await getSitePreview(projectId, preview.previewId, controller.signal);
      answer = { preview: next };
    } catch (error) {
      const failure = checkFailure(error);
      answer = failure === "gone" ? { gone: true } : { failure };
    }
    if (controller.signal.aborted) return;
    cards.check = undefined;
    for (const card of cards.members) card.read(answer);
  }, [member, preview.previewId, previewKey, projectId]);

  // Something new happened (a press, a tunnel or runtime event, a turn that
  // ended): every automatic check the card gave up on may answer now, so ask again.
  const renew = useCallback((reason?: "mount" | "fresh") => {
    setFailures(0);
    setCannotCheck(false);
    const cards = cardsByPreview.get(previewKey);
    if (cards) cards.unseenFollows = 0;
    setFollowsSpent(false);
    void refresh(reason);
  }, [previewKey, refresh]);

  // Wake (a model-free restart): `instafy preview open` recorded how to start
  // this site, so Open on a stopped one starts it again without an Octo turn,
  // then opens it. Nothing here knows what the site is.
  // Choosing another view while the start is in flight (a site, a file, the
  // Browser, Chat) takes precedence over the original request to select this
  // site when it answers.
  const selectAfterWake = useRef(false);
  useEffect(() => { selectAfterWake.current = false; }, [opener?.visiblePreviewId, opener?.recentViews]);
  const wake = useCallback(async (then: () => void) => {
    if (!projectId) return;
    // The pane is already selected. Let it own the start so closing it
    // cancels the follow-up instead of selecting the same tab again later.
    const start = paneChecks.get(previewKey)?.start;
    if (start) {
      start.wake();
      return;
    }
    const controller = begin();
    if (!controller) return;
    setWakeError(null);
    selectAfterWake.current = true;
    try {
      const live = await wakeUntilLive({
        signal: controller.signal,
        wake: (signal) => wakeSitePreview(projectId, preview.previewId, signal),
        get: (signal) => getSitePreview(projectId, preview.previewId, signal, { fresh: true }),
        onPreview: (next) => { if (!controller.signal.aborted) member.read({ preview: next }); },
      });
      if (controller.signal.aborted) return;
      const pane = paneChecks.get(previewKey);
      if (!pane && !selectAfterWake.current) {
        if (live) shareSitePreviewRecord(previewKey, { preview: live });
        else renew();
        return;
      }
      shareSitePreviewRecord(previewKey, { opening: live });
      // A pane opened during the start skipped its initial health check.
      // Let it check now, after releasing the in-flight request.
      if (pane) {
        finish(controller);
        pane.check();
      } else {
        if (!live) renew();
        then();
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = cause instanceof PreviewWakeError ? cause : new PreviewWakeError("Couldn't start it.");
      shareSitePreviewRecord(previewKey, { wakeError: error });
      paneChecks.get(previewKey)?.start?.failed(error);
    } finally {
      finish(controller);
    }
  }, [begin, finish, member, preview.previewId, previewKey, projectId, renew]);

  // Until the pane it opened shows the page (or the wait runs out).
  useEffect(() => {
    if (!awaitingPage) return;
    const done = () => setAwaitingPage(false);
    const stopWaiting = waitForSitePreviewPage(previewKey, done);
    const timer = window.setTimeout(done, SITE_PREVIEW_PAGE_WAIT_MS);
    return () => {
      stopWaiting();
      window.clearTimeout(timer);
    };
  }, [awaitingPage, previewKey]);

  // A failed check is no answer: ask again a few times, more slowly each
  // time and only while the page is visible, then stop.
  useEffect(() => {
    if (position !== "latest" || !failures || failures > RETRY_DELAYS_MS.length) return;
    let cancelVisible = () => {};
    const timer = window.setTimeout(() => {
      cancelVisible = whenVisible(() => void refresh());
    }, RETRY_DELAYS_MS[failures - 1]);
    return () => {
      window.clearTimeout(timer);
      cancelVisible();
    };
  }, [failures, position, refresh]);

  useEffect(() => { renew("mount"); }, [renew]);

  // A tunnel or runtime event for this preview (its grant was revoked, its
  // runtime came back) asks again at once. What the store already showed when
  // the card first checked, or what the controller just said, is no news.
  const serverStatus = server?.status ?? null;
  const seenSignals = useRef({ grantStatus: signals.grantStatus, runtimeStatus: signals.runtimeStatus });
  useEffect(() => {
    const seen = seenSignals.current;
    seenSignals.current = { grantStatus: signals.grantStatus, runtimeStatus: signals.runtimeStatus };
    const grantNews = signals.grantStatus !== seen.grantStatus && signals.grantStatus !== serverStatus;
    const runtimeNews = seen.runtimeStatus !== null && signals.runtimeStatus !== seen.runtimeStatus;
    if (position === "latest" && (grantNews || runtimeNews)) renew();
  }, [position, renew, serverStatus, signals.grantStatus, signals.runtimeStatus]);

  const unavailable = cannotCheck || failures > 0;
  // A preview is keyed by its machine and port, so a later site on the same
  // port takes over its record: a card whose title the record no longer has
  // is about a site that is not there any more, whatever the record says.
  const replaced = server !== null && sitePreviewCardTitle(server.title) !== preview.title;
  const state = sitePreviewState({
    preview: server,
    gone: gone || replaced,
    unavailable,
    grantStatus: signals.grantStatus,
    runtimeStatus: signals.runtimeStatus,
  });
  const showing = state !== "stopped" && opener?.visiblePreviewId === preview.previewId;
  // Stopped, or nothing answers (Octo stopped its server): to the person, either way the site is stopped.
  const down = state === "stopped" || state === "not_responding";
  // Only a record that says how to start the site can be woken; a preview that is gone cannot.
  const wakeable = server?.restartable === true && !gone && !replaced;
  // Starting its stopped machine takes someone who may change the space: others see why before they press Open.
  const startBlocked = wakeable && down && server?.canStart === false;
  // Someone else (another member, another tab) is waking it: follow along.
  const wakingElsewhere = !waking && !wakeError && !replaced && server?.wake?.state === "waking";
  const starting = waking || wakingElsewhere || awaitingPage;
  // The site came back some other way (Octo restarted it, someone else woke it): the failure is old news.
  useEffect(() => {
    if (state === "live" && wakeError && !waking && server?.wake?.state !== "waking") setWakeError(null);
  }, [state, wakeError, waking, server]);

  // While its pane is on screen, the card reads the pane's own checks of the
  // site (shareSitePreviewRecord), so it never reads Live beside a site that
  // stopped answering and asks nothing itself. A card whose site has no
  // settled state keeps asking for a while, so it sees the site come up, and
  // one follows a wake someone else started. Only the newest card for the
  // preview asks; the others read its answers. Nothing follows while a failed
  // check is being retried or after the controller said it will not answer.
  const settled = state === "live" || state === "stopped";
  // A confirmed start failure can still recover on a later health check.
  // A refused request must not restart polling from an older waking record.
  const wantsToFollow = !waking && (!wakeError || wakeError === START_FAILED_TEXT) && !failures && !cannotCheck && !gone &&
    (wakingElsewhere || (!showing && !settled && !followsSpent));
  useEffect(() => setWantsToFollow(previewKey, member, wantsToFollow), [member, previewKey, wantsToFollow]);
  const following = leads && wantsToFollow;
  useEffect(() => {
    if (!following) return;
    const timer = window.setInterval(() => {
      if (!isAppForeground()) return;
      if (!showing) {
        const cards = cardsByPreview.get(previewKey);
        if (!cards || cards.unseenFollows >= MAX_UNSEEN_FOLLOWS) {
          window.clearInterval(timer);
          setFollowsSpent(true);
          return;
        }
        cards.unseenFollows += 1;
      }
      void refresh();
    }, wakingElsewhere ? SITE_PREVIEW_WAKE_FOLLOW_MS : SITE_PREVIEW_FOLLOW_MS);
    return () => window.clearInterval(timer);
  }, [following, previewKey, refresh, showing, wakingElsewhere]);

  // The pane supersedes its own outstanding probe. A competing card check
  // could otherwise lose a newer thumbnail or a stopped site to that probe.
  const recheck = useCallback((reason?: "fresh") => {
    const pane = paneChecks.get(previewKey);
    if (pane) pane.check();
    else renew(reason);
  }, [previewKey, renew]);

  // A stopped server sends no event. Probe when the turn ends.
  useTurnEnded(signals.runs, () => {
    if (position === "latest") recheck("fresh");
  });

  // The controller stream has no replay. Only one live card checks who
  // presents, on first display and when it may have missed a change.
  const follow = useFollowEntry(preview.previewId);
  const selfId = useFollowAccount();
  useEffect(() => {
    if (!projectId || state !== "live" || position !== "latest") return;
    let pending: AbortController | undefined;
    const refreshPresence = () => {
      pending?.abort();
      pending = new AbortController();
      void refreshFollowPresence(projectId, preview.previewId, pending.signal).catch(() => undefined);
    };
    refreshPresence();
    const unsubscribe = onWorkspaceReconnect(projectId, refreshPresence);
    return () => { unsubscribe(); pending?.abort(); };
  }, [position, preview.previewId, projectId, selfId, state]);
  // A stopped site has nothing to follow.
  const followPresence = state === "live" ? follow.presence : null;
  // My own presentation from another screen: never "Follow" myself.
  const mine = Boolean(selfId && followPresence?.presenter.id === selfId);
  const followable = Boolean(followPresence) && !mine && follow.role !== "presenting" && follow.role !== "following";
  const watching = followPresence?.followers ? ` · ${followPresence.followers} watching` : "";
  const followLine = !followPresence ? null
    : follow.role === "presenting" ? `You're presenting${watching}`
      : mine ? `You're presenting on another screen${watching}`
        : `${followPresence.presenter.name} ${followPresence.state === "away" ? "is away" : "is presenting"}${watching}`;

  // The preview comes from the stored card, parsed once: nothing a press
  // carries is trusted. Opening only selects the conversation's view; the
  // pane mints its own viewer session.
  const openNow = useCallback(() => {
    opener?.openPreview({ previewId: preview.previewId, title: preview.title });
  }, [opener, preview.previewId, preview.title]);
  const open = () => {
    // A stopped site that can be started: start it, then open it.
    if (down && wakeable) { if (!startBlocked) void wake(openNow); return; }
    renew();
    openNow();
  };

  // A check that has not answered for a while says so; most answer before anyone notices.
  const [checkingLong, setCheckingLong] = useState(false);
  useEffect(() => {
    if (state !== "checking") {
      setCheckingLong(false);
      return;
    }
    const timer = window.setTimeout(() => setCheckingLong(true), SITE_PREVIEW_CHECKING_QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [state]);

  // A new picture of the site (`instafy preview open` or `check` took one): the latest card asks again, and every
  // card for the preview reads the answer.
  const thumbnailVersion = server?.thumbnail?.version ?? null;
  useEffect(() => {
    if (position !== "latest" || typeof window === "undefined") return;
    const onPicture = (event: Event) => {
      const detail = (event as CustomEvent<SitePreviewThumbnailEventDetail | null>).detail;
      if (detail?.previewId === preview.previewId && detail.version !== thumbnailVersion) recheck();
    };
    window.addEventListener(SITE_PREVIEW_THUMBNAIL_EVENT, onPicture);
    return () => window.removeEventListener(SITE_PREVIEW_THUMBNAIL_EVENT, onPicture);
  }, [position, preview.previewId, recheck, thumbnailVersion]);

  // What the record says about the site (picture, facts) belongs to this card only while the record is still this
  // site's: a preview that is gone has none, and a later site on the same port must not lend this card its picture.
  const record = gone || replaced ? null : server;
  // The picture, with this person's own session, once the card is near the screen. Never a signed URL or a frame.
  const thumbnail = record?.thumbnail ?? null;
  const [pictureRef, near] = useNearViewport();
  const pictureKey = `preview-picture:${previewKey}:${thumbnail?.version ?? "none"}`;
  const { state: picture } = useAuthorizedImage(
    pictureKey,
    () => projectId && thumbnail
      ? getSitePreviewThumbnail(projectId, preview.previewId, thumbnail.version)
      : Promise.resolve({ ok: false, reason: "refused" } as const),
    Boolean(projectId && thumbnail && near && latest),
  );
  const pictureGone = picture.status === "unavailable" || picture.status === "failed";

  // Only an answer (a record, or the preview being gone) says a press cannot
  // start it; before one, "ask Octo" could send someone to spend a turn on a
  // site a press would have started.
  const stoppedText = !wakeable
    ? server || gone ? SITE_PREVIEW_STATUS_TEXT.stoppedAskOcto : SITE_PREVIEW_STATUS_TEXT.stopped
    : startBlocked
      ? SITE_PREVIEW_STATUS_TEXT.stoppedNeedsBuilder
      : SITE_PREVIEW_STATUS_TEXT.stoppedRestarts;
  let status: SitePreviewCardStatus | null = null;
  let pictureTone: SitePreviewCardViewProps["pictureTone"] = "normal";
  if (starting) {
    status = { text: SITE_PREVIEW_STATUS_TEXT.starting, busy: true };
    pictureTone = "dim";
  } else if (wakeError === START_NEEDS_BUILDER_TEXT) {
    status = { text: SITE_PREVIEW_STATUS_TEXT.stoppedNeedsBuilder };
    pictureTone = "gray";
  } else if (wakeError) {
    status = { text: couldNotStartText(wakeError) };
    pictureTone = "gray";
  } else if (down) {
    status = { text: stoppedText };
    pictureTone = "gray";
  } else if (state === "unavailable") {
    status = { text: SITE_PREVIEW_STATUS_TEXT.unavailable };
  } else if (state === "checking" && checkingLong) {
    status = { text: SITE_PREVIEW_STATUS_TEXT.checking };
  }
  // A card that can do nothing on a press does not look pressable.
  const pressable = Boolean(opener) && !starting && !(down && (!wakeable || startBlocked)) &&
    !(wakeError === START_NEEDS_BUILDER_TEXT);

  const actions: SitePreviewCardAction[] = [];
  if (opener && followable && followPresence) {
    // The pane follows as soon as it is open and knows the presentation.
    actions.push({
      id: "follow-preview", label: `Follow ${followPresence.presenter.name}`, testId: "preview-ready-follow",
      onPress: () => { requestFollow(preview.previewId); open(); },
    });
  }

  // An earlier card for a site Octo opened again: the latest one, further down, is the one to use.
  if (!latest) {
    return (
      <Text
        as="div"
        variant="caption"
        tone="muted"
        className="inline-flex items-center gap-1.5"
        data-testid="preview-ready-earlier"
      >
        <WebWindow className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {`${preview.title} · opened again further down`}
      </Text>
    );
  }

  return (
    <SitePreviewCardView
      title={preview.title}
      facts={sitePreviewFacts(record)}
      picture={thumbnail && !pictureGone ? { url: picture.status === "ready" ? picture.url : null } : null}
      pictureTone={pictureTone}
      visibility={server?.visibility === "private" ? "private" : null}
      status={status}
      state={state}
      wake={starting ? "waking" : wakeError ? "failed" : undefined}
      pressable={pressable}
      busy={starting}
      onOpen={open}
      followLine={followLine}
      sessionControls={state === "live" && !showing && !followPresence && pressable && projectId && record
        ? <PreviewSessionCardControls projectId={projectId} preview={record} />
        : null}
      actions={actions}
      pictureRef={pictureRef}
    />
  );
}
