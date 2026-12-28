// A browser card stays in the chat only while it needs the person. Once
// Instafy's browser opened for it, by Studio itself or by the person's press,
// the card leaves the chat, also after a reload: the continuation's one line
// ("Octo opened Instafy's browser for …") and the browser turn's own line are
// the record. A card a newer card followed leaves too: the newer one carries
// the task on. A card that stays a button (Studio could not open it by
// itself, or opening failed) shows with its site and its reason.
//
// A message Octo sent straight to Instafy's browser reads as one turn: the
// person's message, then the browser turn's own line and any reply. Its job ran
// no model turn and posted only a routed card (`browserRequest.routed`),
// which Studio opens by itself where it can, sending the person's own words
// on as the browser turn's task. The chat leaves that continuation out (it
// sends the person's message again), and the card shows only the turn's one line,
// "Thinking…", until the browser turn shows something (its first step); then
// the card goes too. Nothing has opened a page yet, and the browser turn may
// open none. A routed card the person pressed leaves as any card does,
// and its continuation's one line stays. So does one whose browser turn failed
// or was stopped before it showed anything: nothing is on its way any more, and
// the person's message and that turn's own failure or Stopped line remain. A
// message that asked Octo to make something, which its browser turn handed
// back without opening a page (the runtime's build request note), reads as
// the building turn alone: the card's "Thinking…" stays through the hand-over
// and goes once the building turn shows something, and once the hand-back the
// controller sends for it is in the chat, the browser turn goes too, and the
// hand-back's prompt never shows. Until then, or when that hand-back was
// refused, the browser turn shows what it has (the controller leaves a
// refusal's reason as its reply). The card stops standing in once nothing
// more will come: the browser turn or a hand-back's run ended before its job
// showed anything, or, before any hand-back came, someone wrote after the
// browser turn (the controller then sends none) or nothing of the chat runs
// any more (the controller refuses some hand-backs without a word, as when
// the building lane is busy), as the typing row and Stop read it.
//
// A browser turn whose findings a hand-back took back to the building turn
// reads as one answer with it: one Octo row, with one line, one reply and the
// card. The hand-back's prompt shows nothing, and its turn's steps, reply and
// card join the browser turn's row (synthesizeAgentJobThreadMessages). Until
// that turn shows something the row stands for it, as a retry's failed turn
// stands for its resend. A hand-back whose dispatch failed sends nothing, and
// the browser turn stays the last word.

import { hasFailedRunMetadata } from "../../../conversations/runFailurePresentation";
import { wasRunStartedByPromptSentFromThisPage } from "../../../conversations/sentPromptRegistry";
import type { ChatMessage } from "../types";
import { BROWSER_BUILD_REQUEST_NOTE_KEY, isUnsentBrowserNoticePrompt, readBrowserHandBackOf } from "./browserHandBack";
import { extractMessageDetails, getMessageType } from "./chatMessageMetadata";
import { getControllerConversationNoticeKind, readChatRunStopNotice } from "./controllerConversationNotice";
import {
  browserRequestContinuedKeys,
  browserRequestFromMessage,
  browserRequestKey,
  isAutoStartedContinuation,
  isUnsentBrowserRequestNotice,
  readBrowserRequestOf,
} from "./browserRequest";
import { isRecord } from "../../../utils/isRecord";

function stringField(message: ChatMessage, keys: readonly string[]): string {
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  for (const key of keys) {
    const value = metadata?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export type RoutedBrowserFold = {
  /** Continuations Studio sent by itself for routed cards. */
  hiddenPromptIds: ReadonlySet<string>;
  /** The browser turn's job, to the routed card it carries on. */
  cardIdByBrowserJobId: ReadonlyMap<string, string>;
  /**
   * Routed cards, by {@link browserRequestKey}, whose continuation Studio
   * sent by itself and whose browser turn has not ended before it showed
   * anything: the card reads "Thinking…" until that turn shows something,
   * or, when that turn handed the message to the building turn, until the
   * building turn does ({@link buildingJobIdsByBrowserJobId}).
   */
  waitingCardKeys: ReadonlySet<string>;
  /**
   * Those of {@link waitingCardKeys} that stand for the building turn their
   * browser turn handed the message to: the message is passing to its next
   * part, and the card's line reads "Working…" until that turn shows something.
   */
  handedOverCardKeys: ReadonlySet<string>;
  /**
   * Browser turns of routed cards that handed the person's message to the
   * building turn: their card stands for the building turn, and nothing of
   * theirs shows once the hand-back is in the chat.
   */
  buildRequestJobIds: ReadonlySet<string>;
  /**
   * The building turns those of {@link buildRequestJobIds} handed the
   * message to, by the browser turn's job: each hand-back's job, once that
   * job has written something. The card goes once one of them shows something.
   */
  buildingJobIdsByBrowserJobId: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Those of {@link buildRequestJobIds} whose hand-back is in the chat: the
   * browser turn and the hand-back's prompt show nothing either.
   */
  handedBackBuildRequestJobIds: ReadonlySet<string>;
  /**
   * Browser cards of any turn, by message id, that have left the chat:
   * Instafy's browser opened for them (a continuation names them), or a newer
   * card followed. A routed card still standing in for its turn
   * ({@link waitingCardKeys}) is not among them: its line shows until that
   * turn shows something.
   */
  settledCardIds: ReadonlySet<string>;
  /**
   * The hand-backs that took a browser turn's findings back to the building
   * turn, by that browser turn's job, oldest first: each one's run, and its
   * job once that job has written something. A try again of a hand-back is
   * one more of them. Their prompts are in {@link hiddenPromptIds}.
   */
  handBacksByBrowserJobId: ReadonlyMap<string, readonly BrowserHandBackTurn[]>;
  /**
   * Runs of those hand-backs that ended before any job ran them (a failure
   * posted for the run alone, or the controller's notice that it stopped or
   * could not start).
   */
  handBackRunsEndedWithoutAJob: ReadonlySet<string>;
};

/** A hand-back's turn: its run, and its job once that job wrote something. */
export type BrowserHandBackTurn = { promptId: string; runId: string | null; jobId: string | null };

/**
 * A run that ended before its job showed anything: a failure posted for it
 * without a job (no job ran it), or the controller's notice that it stopped
 * or could not start.
 */
function endsARunWithoutItsJob(message: ChatMessage): boolean {
  return message.role === "assistant" &&
    !stringField(message, ["jobId", "job_id"]) &&
    ((getMessageType(message) ?? "").trim().toLowerCase() === "error" ||
      hasFailedRunMetadata(message.metadata) ||
      getControllerConversationNoticeKind(message) !== null);
}

/**
 * The browser cards that have left the chat ({@link RoutedBrowserFold.settledCardIds}):
 * every card a continuation names, and every card but the newest. The
 * continuations are read as the card reads them (browserRequestContinuedKeys),
 * so one whose dispatch failed continues no card, and that card keeps its
 * button.
 */
function settledBrowserCardIds(
  messages: readonly ChatMessage[],
  cards: readonly ChatMessage[],
  waitingCardKeys: ReadonlySet<string>,
): Set<string> {
  const settled = new Set<string>();
  const newest = cards.at(-1);
  if (!newest) return settled;
  // A manual save continues setup as a regular reply. Do not ask again
  // on reopening a chat that has already moved past the offer.
  if (browserRequestFromMessage(newest)?.credentialSetup &&
      messages.slice(messages.lastIndexOf(newest) + 1).some(row => row.role === "user" && !isUnsentBrowserRequestNotice(row))) {
    settled.add(newest.id);
  }
  const newestKey = browserRequestKey(newest);
  const continued = browserRequestContinuedKeys(messages);
  for (const card of cards) {
    const key = browserRequestKey(card);
    if (waitingCardKeys.has(key)) continue;
    if (continued.has(key) || key !== newestKey) settled.add(card.id);
  }
  return settled;
}

/**
 * Links each routed card Studio opened by itself to the browser turn that
 * carries it on: the continuation names the card (`browserRequestOf`), and
 * its stored row names the run that turn's job reports under. Also lists the
 * cards of any turn that have left the chat.
 *
 * `turnOnItsWay`: whether a turn of this chat is on its way, as the typing
 * row and Stop read it (ChatPanel's `isAssistantTyping`). A card whose
 * browser turn handed the message over, with no hand-back in the chat yet,
 * stands in only while one is: without it, nothing more will come.
 */
export function resolveRoutedBrowserFold(messages: readonly ChatMessage[], turnOnItsWay = false): RoutedBrowserFold {
  const cards: ChatMessage[] = [];
  const routedCards = new Map<string, ChatMessage>();
  const jobByRunId = new Map<string, string>();
  const runsEndedWithoutAJob = new Set<string>();
  const jobsThatRequestedABuild = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const request = browserRequestFromMessage(message);
    if (request) cards.push(message);
    if (request?.routed) routedCards.set(browserRequestKey(message), message);
    const jobId = stringField(message, ["jobId", "job_id"]);
    const runId = stringField(message, ["runId", "run_id"]);
    if (jobId && runId && !jobByRunId.has(runId)) jobByRunId.set(runId, jobId);
    if (endsARunWithoutItsJob(message)) {
      // A Stop of several turns names each of their runs, and only one as its own.
      for (const ended of [runId, ...readChatRunStopNotice(message).runIds]) if (ended) runsEndedWithoutAJob.add(ended);
    }
    if (jobId && isRecord(extractMessageDetails(message.metadata)?.[BROWSER_BUILD_REQUEST_NOTE_KEY])) {
      jobsThatRequestedABuild.add(jobId);
    }
  }
  const hiddenPromptIds = new Set<string>();
  const cardIdByBrowserJobId = new Map<string, string>();
  const waitingCardKeys = new Set<string>();
  const buildRequestJobIds = new Set<string>();
  const handedBackBuildRequestJobIds = new Set<string>();
  // The cards whose browser turn handed the message to the building turn,
  // by that turn's job: whether they still stand in is known once the
  // hand-backs are read.
  const handingOver = new Map<string, { key: string; continuationIndex: number }>();
  messages.forEach((message, index) => {
    const key = readBrowserRequestOf(message);
    const card = key ? routedCards.get(key) : undefined;
    if (!key || !card || !isAutoStartedContinuation(message) || isUnsentBrowserRequestNotice(message)) return;
    hiddenPromptIds.add(message.id);
    const runId = stringField(message, ["runId", "run_id"]);
    const browserJobId = jobByRunId.get(runId);
    if (browserJobId) cardIdByBrowserJobId.set(browserJobId, card.id);
    if (browserJobId && jobsThatRequestedABuild.has(browserJobId)) {
      buildRequestJobIds.add(browserJobId);
      if (!runsEndedWithoutAJob.has(runId)) handingOver.set(browserJobId, { key, continuationIndex: index });
    } else if (!runsEndedWithoutAJob.has(runId)) {
      waitingCardKeys.add(key);
    }
  });
  // The hand-back that took such a message to the building turn; any other
  // took what a browser turn found back to the building turn, and joins
  // that browser turn's row.
  const handBacksByBrowserJobId = new Map<string, BrowserHandBackTurn[]>();
  const handBackRunsEndedWithoutAJob = new Set<string>();
  const buildRequestHandBacks = new Map<string, Array<string | null>>();
  for (const message of messages) {
    const handedBack = readBrowserHandBackOf(message);
    if (!handedBack) continue;
    hiddenPromptIds.add(message.id);
    // Its dispatch failed: no turn went on, and the browser turn stays the last word.
    if (!buildRequestJobIds.has(handedBack) && isUnsentBrowserNoticePrompt(message)) continue;
    // The stored prompt names its run; the copy this page sent knows the
    // runs its dispatch started.
    const runId = stringField(message, ["runId", "run_id"]) ||
      [...jobByRunId].find(([run, job]) => wasRunStartedByPromptSentFromThisPage(message, [run, job]))?.[0] ||
      null;
    if (buildRequestJobIds.has(handedBack)) {
      handedBackBuildRequestJobIds.add(handedBack);
      buildRequestHandBacks.set(handedBack, [...(buildRequestHandBacks.get(handedBack) ?? []), runId]);
      continue;
    }
    const turns = handBacksByBrowserJobId.get(handedBack) ?? [];
    turns.push({ promptId: message.id, runId, jobId: runId ? jobByRunId.get(runId) ?? null : null });
    handBacksByBrowserJobId.set(handedBack, turns);
    if (runId && runsEndedWithoutAJob.has(runId)) handBackRunsEndedWithoutAJob.add(runId);
  }
  // A card whose browser turn handed the message to the building turn
  // stands for that turn too, until it shows something (the transcript
  // takes the card out then). Not once nothing more will come: a hand-back's
  // run ended before its job showed anything, or, before any hand-back came,
  // someone wrote after the browser turn, when the controller sends none, or
  // nothing of the chat runs any more, when the controller refused the
  // hand-back without a word. Nor for a hand-back whose run this chat cannot
  // tell: that turn could not be told from any other.
  const buildingJobIdsByBrowserJobId = new Map<string, Set<string>>();
  const handedOverCardKeys = new Set<string>();
  for (const [browserJobId, { key, continuationIndex }] of handingOver) {
    const handBackRuns = buildRequestHandBacks.get(browserJobId);
    if (handBackRuns === undefined) {
      if (!turnOnItsWay || messages.slice(continuationIndex + 1).some((message) => message.role === "user")) continue;
    } else if (handBackRuns.some((runId) => runId === null || runsEndedWithoutAJob.has(runId))) {
      continue;
    }
    waitingCardKeys.add(key);
    handedOverCardKeys.add(key);
    const buildingJobs = new Set<string>();
    for (const runId of handBackRuns ?? []) {
      const jobId = runId ? jobByRunId.get(runId) : undefined;
      if (jobId) buildingJobs.add(jobId);
    }
    buildingJobIdsByBrowserJobId.set(browserJobId, buildingJobs);
  }
  return {
    hiddenPromptIds,
    cardIdByBrowserJobId,
    waitingCardKeys,
    handedOverCardKeys,
    buildRequestJobIds,
    buildingJobIdsByBrowserJobId,
    handedBackBuildRequestJobIds,
    settledCardIds: settledBrowserCardIds(messages, cards, waitingCardKeys),
    handBacksByBrowserJobId,
    handBackRunsEndedWithoutAJob,
  };
}

/**
 * Routed cards still standing in for their turn ({@link RoutedBrowserFold.waitingCardKeys}),
 * with `turnOnItsWay` as {@link resolveRoutedBrowserFold} reads it.
 */
export function routedBrowserWaitingKeys(messages: readonly ChatMessage[], turnOnItsWay = false): ReadonlySet<string> {
  return resolveRoutedBrowserFold(messages, turnOnItsWay).waitingCardKeys;
}
