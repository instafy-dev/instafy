import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchMessageContext, MessageContextUnavailableError, type MessageContextPage } from "../services/runtimeController/messageContext";
import { extractAgentJobId } from "../screens/studio/components/chatMessagePresentation";
import { isFinalAgentOutcomeMessage } from "../screens/studio/components/threadPreviewHelpers";
import type { ChatMessage } from "../screens/studio/types";
import type { BeforePrepend } from "./useConversationHistoryState";
import { mapControllerMessageToChat, mergeAndSortMessages } from "./conversationMessageUtils";

export type MessageContextTarget = {
  userId: string;
  projectId: string;
  conversationId: string;
  messageId: string;
  visitKey: string;
};
type WindowState = {
  key: string;
  page: MessageContextPage | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
  accessDenied?: boolean;
  loadingDirection?: "older" | "newer";
  errorDirection?: "older" | "newer";
};

/** What one request reads on for the end of a turn, and how many such requests one load makes. */
const TURN_END_PAGE_SIZE = 50;
const TURN_END_MAX_PAGES = 10;
const NO_MESSAGES: readonly ChatMessage[] = [];

function joinPage(page: MessageContextPage, next: MessageContextPage, direction: "older" | "newer"): MessageContextPage {
  // Server order is authoritative (timestamps may differ below millisecond precision).
  const joined = direction === "older" ? [...page.messages, ...next.messages] : [...next.messages, ...page.messages];
  const seen = new Set<string>();
  return {
    ...page, messages: joined.filter((message) => !seen.has(message.id) && Boolean(seen.add(message.id))),
    ...(direction === "older" ? { olderCursor: next.olderCursor, hasOlder: next.hasOlder } : { newerCursor: next.newerCursor, hasNewer: next.hasNewer }),
  };
}

/**
 * How many of the window's messages, from its oldest, it takes to show each
 * turn among the first `count` as far as it is loaded, and whether one of
 * those turns goes on after the window. One without an end that the last
 * `read` messages say nothing of is over: it ended without a last word.
 */
function countThroughTurns(page: MessageContextPage, count: number, read: number): { count: number; goesOn: boolean } {
  const messages = [...page.messages].reverse();
  const jobIds = messages.map(extractAgentJobId);
  const ended = new Set(jobIds.filter((_, index) => isFinalAgentOutcomeMessage(messages[index]!)));
  let goesOn = false;
  for (let index = 0; index < count; index += 1) {
    const jobId = jobIds[index];
    if (!jobId) continue;
    const last = jobIds.lastIndexOf(jobId);
    count = Math.max(count, last + 1);
    goesOn ||= page.hasNewer && !ended.has(jobId) && last >= messages.length - read;
  }
  return { count, goesOn };
}

/**
 * The window up to the end of the last turn it shows. A turn is one row that
 * says how it is going: cut off, one that ended long ago read "Status
 * unavailable", without its answer. `read` is how many of its messages were
 * read last.
 */
async function readThroughTurns(
  page: MessageContextPage, read: number, readNewer: (cursor: string) => Promise<MessageContextPage>,
): Promise<MessageContextPage> {
  const wanted = page.messages.length;
  let { count, goesOn } = countThroughTurns(page, wanted, read);
  for (let pages = 0; goesOn && page.newerCursor && pages < TURN_END_MAX_PAGES; pages += 1) {
    const loaded = page.messages.length;
    page = joinPage(page, await readNewer(page.newerCursor), "newer");
    ({ count, goesOn } = countThroughTurns(page, wanted, page.messages.length - loaded));
  }
  if (count === page.messages.length) return page;
  const messages = page.messages.slice(-count);
  return { ...page, messages, newerCursor: messages[0]!.id, hasNewer: true };
}

/** What a window that reaches the chat's newest message shows as the chat goes on: with that message among `latest`, there is no gap. */
function followLatest(messages: ChatMessage[], latest: readonly ChatMessage[]): ChatMessage[] {
  const known = new Set(messages.map((message) => message.id));
  const joint = latest.findIndex((message) => known.has(message.id));
  return joint < 0 ? messages : mergeAndSortMessages([...messages, ...latest.slice(joint)]);
}

/** A contiguous window around a target; never splice disjoint recent history into it. `latest` is what the chat itself shows. */
export function useMessageContext(target: MessageContextTarget | null, latest: readonly ChatMessage[] = NO_MESSAGES) {
  const key = target ? JSON.stringify([target.userId, target.projectId, target.conversationId, target.messageId, target.visitKey]) : null;
  const [state, setState] = useState<WindowState | null>(null);
  const [revision, setRevision] = useState(0);
  const requestRef = useRef<{ key: string; controller: AbortController; busy: boolean } | null>(null);
  const latestRef = useRef({ key, target, state });
  latestRef.current = { key, target, state };

  useEffect(() => {
    if (!key) { setState(null); return; }
    const selected = latestRef.current.target;
    if (!selected) return;
    const request = { key, controller: new AbortController(), busy: true };
    requestRef.current = request;
    const signal = request.controller.signal;
    const isCurrent = () => !signal.aborted && latestRef.current.key === key;
    setState({ key, page: null, loading: true, error: null, unavailable: false });
    let page: MessageContextPage | null = null;
    void (async () => {
      try {
        page = await fetchMessageContext({ ...selected, signal });
        const read = page.messages.length;
        if (isCurrent() && countThroughTurns(page, read, read).goesOn) {
          // The message itself does not wait for the rest of the turn.
          setState({ key, page, loading: true, loadingDirection: "newer", error: null, unavailable: false });
          page = await readThroughTurns(page, read, (cursor) =>
            fetchMessageContext({ ...selected, messageId: cursor, before: 0, after: TURN_END_PAGE_SIZE, signal }));
        }
        if (isCurrent()) setState({ key, page, loading: false, error: null, unavailable: false });
      } catch (error) {
        if (!isCurrent()) return;
        const unavailable = error instanceof MessageContextUnavailableError;
        setState({ key, page: unavailable ? null : page, loading: false, error: error instanceof Error ? error.message : "Unable to load this message.", unavailable,
          errorDirection: page ? "newer" : undefined, accessDenied: unavailable && error.accessDenied });
      } finally { request.busy = false; }
    })();
    return () => { request.controller.abort(); if (requestRef.current === request) requestRef.current = null; };
  }, [key, revision]);

  const load = useCallback(async (direction: "older" | "newer", beforePrepend?: BeforePrepend) => {
    const { key: currentKey, target: selected, state: current } = latestRef.current;
    const request = requestRef.current;
    if (!selected || !currentKey || current?.key !== currentKey || !current.page || current.unavailable ||
      !request || request.key !== currentKey || request.busy || request.controller.signal.aborted) return;
    let page = current.page;
    const cursor = direction === "older" ? page.olderCursor : page.newerCursor;
    if (!cursor || !(direction === "older" ? page.hasOlder : page.hasNewer)) return;
    request.busy = true;
    setState({ ...current, loading: true, error: null, loadingDirection: direction, errorDirection: undefined });
    try {
      const next = await fetchMessageContext({ ...selected, messageId: cursor,
        before: direction === "older" ? 40 : 0, after: direction === "newer" ? 40 : 0,
        signal: request.controller.signal });
      if (beforePrepend && next.messages.length) await beforePrepend();
      if (request.controller.signal.aborted || latestRef.current.key !== currentKey) return;
      const loaded = page.messages.length;
      page = joinPage(page, next, direction);
      if (direction === "newer") {
        page = await readThroughTurns(page, page.messages.length - loaded, (newest) => fetchMessageContext({
          ...selected, messageId: newest, before: 0, after: TURN_END_PAGE_SIZE, signal: request.controller.signal }));
        if (request.controller.signal.aborted || latestRef.current.key !== currentKey) return;
      }
      setState({ key: currentKey, loading: false, error: null, unavailable: false, page });
    } catch (error) {
      if (request.controller.signal.aborted || latestRef.current.key !== currentKey) return;
      const unavailable = error instanceof MessageContextUnavailableError;
      setState({ ...current, page: unavailable ? null : page, loading: false, loadingDirection: undefined, errorDirection: direction, unavailable,
        accessDenied: error instanceof MessageContextUnavailableError && error.accessDenied,
        error: error instanceof Error ? error.message : "Unable to load messages." });
    } finally { request.busy = false; }
  }, []);

  const current = state?.key === key ? state : null;
  const loaded = useMemo(() => [...(current?.page?.messages ?? [])].reverse().map(mapControllerMessageToChat), [current?.page]);
  const reachesLatest = current?.page?.hasNewer === false;
  const messages = useMemo(() => (reachesLatest ? followLatest(loaded, latest) : loaded), [loaded, reachesLatest, latest]);
  return {
    messages,
    loading: Boolean(key && (!current || current.loading)),
    loadingNewer: Boolean(current?.loading && current.loadingDirection === "newer"),
    error: current?.error ?? null,
    newerError: current?.errorDirection === "newer" && !current.unavailable ? current.error : null,
    unavailable: current?.unavailable ?? false,
    accessDenied: current?.accessDenied ?? false,
    hasOlder: current?.page?.hasOlder ?? false,
    hasNewer: current?.page?.hasNewer ?? false,
    loadOlder: useCallback((beforePrepend?: BeforePrepend) => load("older", beforePrepend), [load]),
    loadNewer: useCallback(() => load("newer"), [load]),
    retry: useCallback(() => setRevision((value) => value + 1), []),
  };
}
