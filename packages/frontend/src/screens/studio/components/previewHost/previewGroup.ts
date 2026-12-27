import { onWorkspaceReconnect } from "../workspaceReconnect";
import { isAppForeground } from "../../../../mobile/appForeground";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import { sitePreviewProblem } from "../../../../services/runtimeController/previews";
import {
  PREVIEW_SESSION_EVENT, getPreviewSession, updatePreviewSession,
  type PreviewSession, type PreviewSessionAction, type PreviewSessionEventDetail,
  type PreviewSessionPeer, type PreviewSessionSnapshot,
} from "../../../../services/runtimeController/previewSessions";
import { HOST_MESSAGE_SOURCE, HOST_MESSAGE_VERSION, siteParticipantName } from "./hostMessages";
import type { HostLocationMessage, LocationBroker } from "./locationBroker";

export type GroupState = {
  session: PreviewSession | null;
  checked: boolean;
  pending: boolean;
  watching: boolean;
  reconnecting: boolean;
  disconnected: boolean;
  viewing: boolean;
  unavailable: boolean;
  error: string | null;
};

export const EMPTY_GROUP: GroupState = {
  session: null, checked: false, pending: false, watching: false, reconnecting: false, disconnected: false,
  viewing: false, unavailable: false, error: null,
};

type Options = {
  projectId: string;
  conversationId: string;
  previewId: string;
  previewGeneration: string;
  userId: string;
  broker: Pick<LocationBroker, "watchSession">;
  onState: (state: GroupState) => void;
  onEnded: () => void;
  onInterrupted?: () => void;
  deliver: (message: unknown) => void;
  activity: () => string;
};

const EXPIRES_MS = 8000;
const MAX_UPLOAD_AGE_MS = 2800;
const POLL_MS = 1000;
const IDLE_POLL_MS = 15_000;
const WRITE_JITTER_MS = 100;
const REQUEST_TIMEOUT_MS = 6500;
const BROKER_COOLDOWN_MS = 5000;
const SKIP_FIX = new Error("Position no longer eligible for upload");
const CONNECTION_LOST = { disconnected: true, error: "Group connection lost. This device isn’t sharing with the group." };

type Fix = Extract<PreviewSessionAction, { op: "fix" }>;
type Pause = Extract<PreviewSessionAction, { op: "pause" }>;

function fixFields({ latitude, longitude, accuracy, heading, activity }: PreviewSessionPeer) {
  return { latitude, longitude, accuracy, heading, activity };
}

export type GroupAction = Exclude<PreviewSessionAction, Fix | { op: "pause" | "invite" }>
  | { op: "invite"; inviteeUserIds: string[] };

/** One signed-in user and one visible document. The frame gets display data only.
 * Never send controller identities, capability IDs, the member list or session controls. */
export function connectPreviewGroup(options: Options) {
  const { projectId, previewId, previewGeneration, conversationId, userId, onState, broker, deliver } = options;
  let active = true;
  let state = EMPTY_GROUP;
  let sharing: { shareId: string; sessionId: string } | null = null;
  let supportsSampleAge = false;
  let pendingPause: { action: Pause; retry: boolean } | null = null;
  let cancelWatch: (() => void) | null = null;
  let latest: { point: PreviewSessionPeer; at: number; receivedAt: number; unsent: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout>;
  let inviteCooldown: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let freshSince = -Infinity;
  let retryMs = POLL_MS;
  let quickRetryUntil = 0;
  let brokerRetryAt = 0;
  let frameGrace: ReturnType<typeof setTimeout> | undefined;
  let frameState: "positions" | "gap" | "empty" = "empty";
  let lastWrite = -Infinity;
  let writeTarget = -Infinity;
  let alignToWatch = false;
  let refreshNeeded = false;
  let rejectedFixFor: string | null = null;
  const aliases = new Map<string, string>();
  const displayed = new Set<string>();
  const invalidation = { projectId, previewId, conversationId };

  function show(next: Partial<GroupState>) {
    state = { ...state, ...next };
    if (active) onState(state);
  }
  function alias(id: string) {
    if (!aliases.has(id)) aliases.set(id, "person-" + (aliases.size + 1));
    return aliases.get(id)!;
  }
  function endGrace() {
    clearTimeout(frameGrace);
    frameGrace = undefined;
  }
  function publish(positions: { id: string }[], reconnecting: boolean, lastSeenIds: string[] = []) {
    // An empty snapshot during a gap still clears every position. The
    // optional hint lets the site distinguish that from an explicit stop.
    const next = positions.length || lastSeenIds.length ? "positions" : reconnecting ? "gap" : "empty";
    if (frameState === next && next !== "positions") return;
    frameState = next;
    // A marked gap clears every position, but the next partial roster can
    // still confirm an expired peer by alias. A real roster replaces it.
    if (next !== "gap") displayed.clear();
    for (const point of positions) displayed.add(point.id);
    for (const id of lastSeenIds) displayed.add(id);
    const selfId = alias(userId);
    // Even an empty list lets the frame distinguish expiry from a
    // withdrawal when its local timer fires between two live reads.
    const hasPeers = lastSeenIds.length > 0 || positions.some(point => point.id !== selfId);
    deliver({ source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "shared-location",
      payload: { selfId, positions, ...(hasPeers && { lastSeenIds }),
        ...(reconnecting && { reconnecting: true }) } });
  }
  function clear(reconnecting = false) {
    endGrace();
    if (frameState !== "empty") publish([], reconnecting);
  }
  function sendPositions(session: PreviewSession, peers: PreviewSessionPeer[], expiredPeerIds?: string[]) {
    const age = latest ? Date.now() - latest.at : Infinity;
    // A read confirms membership, but another device may now own the grant.
    // Wait for the first accepted upload before showing our position again.
    const points = !state.reconnecting && latest && age >= 0 && age < EXPIRES_MS
      ? [...peers, { ...latest.point, ageMs: age }] : peers;
    const expired = new Set(expiredPeerIds);
    const positions = points.flatMap(point => {
      const member = session.members.find(m => m.userId === point.userId && m.status === "joined");
      if (!member) return [];
      // Transit time can expire a valid reading before the next poll.
      if (point.ageMs >= EXPIRES_MS) {
        expired.add(point.userId);
        return [];
      }
      const { latitude, longitude, accuracy, heading, activity, ageMs } = point;
      const name = siteParticipantName(member.name, member.userId);
      return [{ id: alias(point.userId), name, latitude, longitude, accuracy, activity, ageMs,
        ...(heading === null ? {} : { heading }) }];
    });
    const lastSeenIds = session.members.flatMap(member => {
      if (member.status !== "joined" || member.userId === userId || !expired.has(member.userId)) return [];
      const id = aliases.get(member.userId);
      return id && displayed.has(id) && !positions.some(p => p.id === id) ? [id] : [];
    });
    if (state.reconnecting) {
      // Keep the camera through a missed upload, but honor a verified
      // withdrawal immediately. Forget its alias even during an empty gap.
      let withdrawn = false;
      for (const id of displayed) {
        if (id === aliases.get(userId) || positions.some(p => p.id === id) || lastSeenIds.includes(id)) continue;
        displayed.delete(id);
        withdrawn = true;
      }
      if (frameGrace !== undefined && !withdrawn) return;
    }
    endGrace();
    // A lone expiry must never reopen the group after a gap.
    const hasRoster = frameState !== "gap" || positions.some(p => p.id !== aliases.get(userId));
    publish(positions, state.reconnecting, hasRoster ? lastSeenIds : []);
  }
  function stop() {
    const previous = sharing;
    sharing = null;
    supportsSampleAge = false;
    pendingPause = null;
    clearTimeout(expiry);
    freshSince = -Infinity;
    latest = null;
    lastWrite = -Infinity;
    writeTarget = -Infinity;
    alignToWatch = false;
    cancelWatch?.();
    cancelWatch = null;
    clear();
    if (state.watching) show({ watching: false, reconnecting: false });
    return previous;
  }
  function sendPause(pause: Pause) {
    void updatePreviewSession(projectId, previewId, pause, { keepalive: true }).then(() => {
      if (pendingPause?.action === pause) pendingPause = null;
    }).catch(() => {
      if (pendingPause?.action === pause) pendingPause.retry = true;
    });
  }
  function revoke(explicit = false) {
    const previous = stop();
    if (!previous) return;
    const pause = { op: "pause" as const, ...previous };
    if (explicit) pendingPause = { action: pause, retry: false };
    sendPause(pause);
  }

  function receive(message: HostLocationMessage) {
    if (!active || !sharing || !isAppForeground()) return;
    if (message.type !== "location") {
      const reason = message.type === "location-error" ? message.payload.code : "hidden";
      // Cancel any in-flight fix too, including a request still waiting
      // for authentication. We can continue polling as a private viewer.
      suspend();
      if (navigator.onLine || state.viewing) timer = setTimeout(refresh, POLL_MS);
      show({ error: reason === "denied" ? "Location access is off. You can stay in the group."
        : reason === "hidden" || reason === "stopped" ? null : "No position available. Try sharing again." });
      return;
    }
    // A broker stop or denial above always wins, even while offline.
    // Drop every reading until the same group has been verified again.
    if (!navigator.onLine && !state.disconnected) disconnect();
    if (state.disconnected) return;
    const { timestamp, coords: { latitude, longitude, accuracy, heading } } = message.payload;
    const now = Date.now();
    const age = now - timestamp;
    if (![age, latitude, longitude, accuracy].every(Number.isFinite)
      || timestamp < freshSince || age < -1000 || age > 2500 || accuracy > 100 || accuracy < 0 || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;
    // A cached or out-of-order callback must not replace a newer reading or
    // give a stationary person another eight seconds on someone else's map.
    freshSince = Math.floor(timestamp) + 1;
    latest = { at: Math.min(now, Math.floor(timestamp)), receivedAt: now, unsent: true, point: {
      userId, latitude, longitude, accuracy, ageMs: 0, activity: options.activity(),
      heading: heading !== undefined && heading >= 0 && heading < 360 ? heading : null,
    } };
    // The pending request can still consume this reading before fetch.
    // Otherwise its finally block schedules the upload. Neither needs a GET.
    if (request) return;
    const wait = writeDue() - now;
    if (wait <= 0) refresh();
    else {
      clearTimeout(timer);
      timer = setTimeout(refresh, wait);
    }
  }

  function apply(snapshot: PreviewSessionSnapshot, action?: PreviewSessionAction) {
    const { session, peers, shareId } = snapshot;
    const rejectedFix = !action && rejectedFixFor === session?.sessionId;
    rejectedFixFor = null;
    const me = session?.members.find(m => m.userId === userId);
    const mismatch = !!session && (session.conversationId !== conversationId || session.previewGeneration !== previewGeneration);
    if (!session || mismatch || !me || Date.parse(session.expiresAt) <= Date.now()) {
      const expired = (!session || Date.parse(session.expiresAt) <= Date.now()) && !!state.session && action?.op !== "end";
      stop();
      aliases.clear();
      show({ session: null, checked: true, viewing: false, unavailable: mismatch });
      if (expired) options.onEnded();
      return;
    }
    if (state.session?.sessionId !== session.sessionId) {
      stop();
      aliases.clear();
      show({ error: null, viewing: false });
    }
    const together = me.status === "joined" && session.members.filter(m => m.status === "joined").length > 1;
    const interrupted = rejectedFix || (!together && !!sharing);
    if (!together) stop();
    const viewing = me.status === "joined" && (state.viewing || action?.op === "join" || action?.op === "invite" || action?.op === "share");
    show({ session, checked: true, viewing });
    if (interrupted && me.status === "joined") options.onInterrupted?.();
    if (!together) return;
    // A missed pause otherwise looks like a lost signal to the other members.
    // Retry just the revocation once after a verified read. The controller
    // rejects an old shareId if another device has taken over.
    if (!action && pendingPause?.retry && pendingPause.action.sessionId === session.sessionId && !sharing) {
      const pause = pendingPause.action;
      pendingPause = null;
      sendPause(pause);
    }
    if (action?.op === "share" && shareId) {
      pendingPause = null;
      const grant = { shareId, sessionId: session.sessionId };
      sharing = grant;
      // Older controllers reject unknown fields. Negotiate per grant and
      // never put this flag on the grant spread into Pause and Fix.
      supportsSampleAge = snapshot.snapshotElapsedMs !== undefined;
      // An existing personal GPS watch may deliver a reading from before Share.
      freshSince = Date.now();
      // The server also enforces this deadline. Release a group-only GPS
      // watch locally even if the device stays offline past the session.
      expiry = setTimeout(() => {
        if (sharing !== grant) return;
        suspend();
        aliases.clear();
        show({ session: null, viewing: false, disconnected: false, error: null });
        options.onEnded();
        refresh();
      }, Date.parse(session.expiresAt) - Date.now());
      show({ watching: true, error: null });
      const cancel = broker.watchSession(message => {
        if (sharing === grant) receive(message);
      });
      // The broker can reject the request synchronously.
      if (!sharing) { cancel(); return; }
      cancelWatch = cancel;
    }
    if (viewing) sendPositions(session, peers, snapshot.expiredPeerIds);
  }

  // Keep the one-second cadence after a slow response. Recover at most
  // 100 ms per upload and never replay missed samples in a burst.
  function writeDue() {
    return Math.max(writeTarget, lastWrite + POLL_MS - WRITE_JITTER_MS);
  }

  function refresh() {
    if (!active || !isAppForeground() || state.unavailable) return;
    if (!navigator.onLine) return disconnect();
    if (request) { refreshNeeded = true; return; }
    const now = Date.now();
    // A foreground or membership event can replace the retry timer.
    // Only automatic reads wait here. Pause can still revoke immediately.
    if (now < brokerRetryAt) {
      clearTimeout(timer);
      timer = setTimeout(refresh, brokerRetryAt - now);
      return;
    }
    brokerRetryAt = 0;
    if (latest && (now < latest.at || now - latest.at >= (latest.unsent ? MAX_UPLOAD_AGE_MS : EXPIRES_MS))) latest = null;
    if (!state.disconnected && sharing && latest?.unsent && now >= writeDue()) {
      latest.unsent = false;
      // The immediate fix can arrive between regular GPS callbacks. Align
      // once to the next callback so every fix doesn't wait that same offset.
      // Repeating this for faster watches would defeat the one-second cadence.
      if (!Number.isFinite(lastWrite)) {
        writeTarget = now + POLL_MS;
        alignToWatch = true;
      } else {
        const target = alignToWatch ? Math.min(writeTarget, latest.receivedAt) : writeTarget;
        writeTarget = Math.max(now, target + POLL_MS);
        alignToWatch = false;
      }
      lastWrite = now;
      void run({ op: "fix", ...sharing, ...fixFields(latest.point),
        ...(supportsSampleAge && { sampleAgeMs: now - latest.at }) });
    } else {
      void run();
    }
  }

  async function run(action?: PreviewSessionAction) {
    if (!active || !isAppForeground() || state.unavailable) return;
    const stopping = action && ["pause", "end", "leave"].includes(action.op);
    if (!navigator.onLine || (stopping && state.disconnected)) {
      if (stopping) revoke(action.op === "pause");
      return disconnect();
    }
    clearTimeout(timer);
    request?.abort();
    const owner = new AbortController();
    request = owner;
    const started = Date.now();
    let sentAt = started;
    let sample = action?.op === "fix" ? latest : null;
    function beforeSend() {
      sentAt = Date.now();
      if (action?.op !== "fix") return;
      if (owner.signal.aborted || !isAppForeground() || !navigator.onLine || !latest ||
        sharing?.shareId !== action.shareId || sharing.sessionId !== action.sessionId) throw SKIP_FIX;
      // Authentication may have spanned several samples. Send only the
      // newest and pace the next upload from actual dispatch.
      sample = latest;
      const age = sentAt - sample.at;
      if (age < 0 || age >= MAX_UPLOAD_AGE_MS) throw SKIP_FIX;
      Object.assign(action, fixFields(sample.point));
      if (action.sampleAgeMs !== undefined) action.sampleAgeMs = age;
      sample.unsent = false;
      lastWrite = sentAt;
      writeTarget = Math.max(writeTarget, sentAt);
    }
    function retryConnection(transient = false) {
      // During recovery, space reads from their start. A stalled read has
      // already consumed the backoff. Never shorten a broker cooldown.
      const waited = !action && state.reconnecting ? Math.max(0, Date.now() - started) : 0;
      disconnect(retryMs, transient, waited);
    }
    // Abort and detach on timeout, including requests still waiting for
    // authentication. A late reply cannot start a watch or undo a pause.
    const timeout = setTimeout(() => {
      if (request === owner) retryConnection();
    }, REQUEST_TIMEOUT_MS);
    const command = action && action.op !== "fix";
    if (command) {
      if (stopping) stop();
      if (action.op === "pause") pendingPause = { action, retry: true };
      show({ pending: true, error: null });
    }
    let retry = 0;
    try {
      const result = action
        ? await updatePreviewSession(projectId, previewId, action, { signal: owner.signal, beforeSend })
        : await getPreviewSession(projectId, previewId, owner.signal, beforeSend);
      if (!active || owner !== request || !isAppForeground()) return;
      if (action?.op === "pause") pendingPause = null;
      if (!navigator.onLine) return disconnect();
      retryMs = POLL_MS;
      if (state.disconnected) {
        // Only a read can get here. A fresh fix must still be accepted with
        // this device's original shareId. Never issue another Share command.
        freshSince = Date.now();
        show({ disconnected: false, error: null });
      }
      // Timing-aware controllers can return a successful snapshot while
      // discarding a fix that expired during the access checks.
      if (state.reconnecting && action?.op === "fix" &&
        (!supportsSampleAge || result.session?.members.some(m => m.userId === userId && m.sharing))) {
        show({ reconnecting: false });
      }
      // Peer ages already include the controller's checks before sampling.
      // Count all other transit conservatively, including a delayed reply.
      const elapsed = Math.max(0, Date.now() - sentAt);
      const measured = result.snapshotElapsedMs;
      const transit = measured !== undefined && measured <= elapsed ? elapsed - measured : elapsed;
      apply({ ...result, peers: result.peers.map(p => ({ ...p, ageMs: p.ageMs + transit })) }, action);
      if (command) window.dispatchEvent(new CustomEvent(PREVIEW_SESSION_EVENT, { detail: invalidation }));
    } catch (error) {
      if (!active || owner !== request) return;
      if (error === SKIP_FIX) {
        if (!isAppForeground()) return suspend();
        if (!navigator.onLine) return disconnect();
        if (latest === sample) latest = null;
        // A pending credential refresh outlasted this reading. Keep the
        // grant and use a newer callback, or poll without uploading.
        refreshNeeded = true;
        return;
      }
      const code = error instanceof ControllerApiError ? error.status : 0;
      const wasSharing = sharing !== null;
      const unavailable = sitePreviewProblem(error) === "unavailable";
      const checkAgain = unavailable && code === 503 && state.session !== null;
      if (checkAgain || (!unavailable && (error instanceof TypeError || [408, 502, 503, 504].includes(code)))) {
        // Always recheck membership before another upload, including when
        // only writes are failing. Only a grant-specific pause may be retried.
        if (checkAgain) {
          brokerRetryAt = Date.now() + BROKER_COOLDOWN_MS;
          disconnect(BROKER_COOLDOWN_MS);
        } else retryConnection(true);
        return;
      }
      revoke();
      if ([401, 403, 404, 405, 410].includes(code) || unavailable) {
        aliases.clear();
        show({ session: null, viewing: false, unavailable: true, error: null });
        return;
      }
      if (code === 409 && action?.op === "fix") {
        // The last guest leaving and another device taking over both invalidate
        // the grant. Read the current roster before explaining the stop.
        rejectedFixFor = action.sessionId;
        refreshNeeded = true;
        // Stopping GPS can remount the roster before its refresh returns.
        show({ checked: false, error: null });
        return;
      }
      if (code === 429 && action?.op === "invite") {
        // The controller uses the same status for capacity and rate limits,
        // without a separate error code. Show only local copy.
        const full = error instanceof ControllerApiError && error.message === "Too many active shared sessions";
        show({ error: full
          ? "Too many group sessions are open. Paused sessions still count. End a session you host or try again later."
          : "Invitations are temporarily limited. Try again in a minute." });
        // Keep the selection and disable resubmission without going offline.
        retry = 5000;
        inviteCooldown = setTimeout(() => {
          inviteCooldown = undefined;
          show({ pending: false });
        }, retry);
        return;
      }
      // A quick reconnect can clear the error before the person sees it.
      // Make the change in consent visible even after polling resumes.
      if (wasSharing) options.onInterrupted?.();
      show(code === 409 ? { error: "This group has changed. Check who’s here and try again." } : CONNECTION_LOST);
      retry = code === 429 ? 5000 : 2000;
    } finally {
      clearTimeout(timeout);
      if (active && request === owner) {
        request = null;
        if (command && inviteCooldown === undefined) show({ pending: false });
        const now = Date.now();
        let next = IDLE_POLL_MS;
        if (sharing && latest?.unsent) {
          next = Math.max(0, writeDue() - now);
        } else if (sharing) {
          // Also give the first fix after Share or reconnect a chance to
          // supply the snapshot before starting a potentially slow read.
          const expectFix = action?.op === "fix" || action?.op === "share" || state.reconnecting;
          next = expectFix ? POLL_MS + WRITE_JITTER_MS : POLL_MS;
        } else if (state.viewing || pendingPause) {
          // Include time on the wire in the viewing cadence. A slow read
          // leaves a short rest, never a backlog of requests.
          next = action ? POLL_MS : Math.max(100, POLL_MS - Math.max(0, now - started));
        }
        const delay = retry || (refreshNeeded ? 0 : next);
        refreshNeeded = false;
        if (!state.unavailable) timer = setTimeout(refresh, delay);
      }
    }
  }

  function changed(event: Event) {
    const detail = (event as CustomEvent<PreviewSessionEventDetail>).detail;
    if (detail !== invalidation && detail?.projectId === projectId && detail.previewId === previewId && detail.conversationId === conversationId) refresh();
  }
  function cancelRequest() {
    clearTimeout(timer);
    clearTimeout(inviteCooldown);
    inviteCooldown = undefined;
    refreshNeeded = false;
    request?.abort();
    request = null;
  }
  function suspend() {
    cancelRequest();
    // A lock can interrupt an explicit Pause or follow an offline Pause.
    // Retain only its revocation for the next verified read in this view.
    const pause = active && !sharing ? pendingPause : null;
    revoke();
    pendingPause = pause;
    show({ pending: false });
  }
  function disconnect(delay = retryMs, transient = false, waited = 0) {
    cancelRequest();
    latest = null;
    // One missed request should not reset a follow camera. The frame ages
    // its existing markers locally. Never extend the grace with each retry.
    if (transient && sharing && frameState === "positions" && navigator.onLine) {
      frameGrace ??= setTimeout(() => clear(true), 3500);
    } else {
      // Private viewers can follow a peer too. Their next verified read
      // ends the frame's gap without waiting for an upload.
      clear(!!sharing || state.viewing);
    }
    // Connectivity affects delivery, never consent. Keep just the in-memory
    // grant and foreground watch. Pause and pagehide still destroy both.
    // Reserve time for a verified read, a fresh GPS fix and its upload after
    // short signal losses. Long outages still back off to five seconds.
    const now = Date.now();
    if (!state.disconnected) quickRetryUntil = now + 15_000;
    const quickRetry = sharing && now < quickRetryUntil && delay < 5000;
    show({ pending: false, disconnected: true, reconnecting: !!sharing,
      error: sharing ? null : CONNECTION_LOST.error });
    retryMs = Math.min(delay * 2, quickRetry ? 2000 : 5000);
    // Private viewers and an unconfirmed Pause also need a verified read
    // if the online event never arrives. Offline checks use no network.
    if (active && isAppForeground() && (navigator.onLine || sharing || state.viewing)) timer = setTimeout(refresh, Math.max(0, delay - waited));
  }
  const offline = () => disconnect();
  // The same foreground transition can deliver all three notifications.
  // Membership invalidations still queue their own read through changed().
  const wake = () => { if (!request) refresh(); };
  // Returning offline also needs a wake to restart the missed-online check.
  const unsubscribe = onWorkspaceReconnect(projectId, wake, () => isAppForeground() ? wake() : suspend());
  window.addEventListener("offline", offline);
  window.addEventListener(PREVIEW_SESSION_EVENT, changed);
  refresh();
  return {
    view() {
      if (state.session?.members.some(m => m.userId === userId && m.status === "joined")) {
        show({ viewing: true });
        refresh();
      }
    },
    act: (action: GroupAction) => {
      if (state.pending || state.disconnected || (action.op === "share" && sharing)) return;
      if (action.op === "invite") return run({ ...action, conversationId, previewGeneration });
      if (action.sessionId === state.session?.sessionId) return run(action);
    },
    pause: () => { if (sharing) return run({ op: "pause", ...sharing }); },
    dispose() {
      active = false;
      suspend();
      window.removeEventListener("offline", offline);
      window.removeEventListener(PREVIEW_SESSION_EVENT, changed);
      unsubscribe();
    },
  };
}
